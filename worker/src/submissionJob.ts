import type { Job } from 'bullmq';
import { Submission } from './models/Submission.js';
import { Problem } from './models/Problem.js';
import { judge } from './judge.js';
import { redisClient } from './redis.js';
import { scoreContestSubmission } from './scoring.js';
import { recordVerdict, recordJudgeLatency } from './metrics.js';
import { logger } from './logger.js';
import { recordSteps, timeStep } from './timings.js';

export interface SubmissionJobData {
  submissionId: string;
}

// Must be safe to run more than once for the same submission: BullMQ retries it when it throws
// (attempts: 3, api/src/queue.ts), re-delivers it when a worker dies mid-job, and the recovery
// script can enqueue a duplicate.
export function processSubmissionJob(
  job: Pick<Job<SubmissionJobData>, 'data' | 'timestamp'>,
): Promise<{ verdict: string }> {
  const queueWaitMs = Date.now() - job.timestamp; // on a retry, includes the earlier attempts
  return recordSteps(
    () => judgeSubmission(job),
    (timings) => logger.info({ submissionId: job.data.submissionId, queueWaitMs, ...timings }, 'submission timings'),
  );
}

async function judgeSubmission(job: Pick<Job<SubmissionJobData>, 'data' | 'timestamp'>): Promise<{ verdict: string }> {
  // Bound once per job — every log line below carries submissionId, the correlation id
  // threaded across api/worker/socket logs for this submission (ARCHITECTURE.md §13).
  const log = logger.child({ submissionId: job.data.submissionId });

  const submission = await timeStep('mongo', async () => Submission.findById(job.data.submissionId));
  if (!submission) {
    throw new Error(`submission ${job.data.submissionId} not found`);
  }

  // An earlier attempt can fail after saving its verdict (e.g. on the publish below). Judging
  // again could flip a borderline verdict that has already been shown or scored, so a saved
  // verdict is final and only the steps after it are repeated.
  if (submission.status === 'queued' || submission.status === 'running') {
    submission.status = 'running';
    await timeStep('mongo', () => submission.save());

    const problem = await timeStep('mongo', async () => Problem.findById(submission.problemId));
    if (!problem) {
      throw new Error(`problem ${submission.problemId} not found`);
    }

    const result = await judge(submission.code, problem);

    submission.status = result.verdict;
    submission.failedTestIndex = result.failedTestIndex;
    submission.execTimeMs = result.execTimeMs;
    submission.output = result.output;
    submission.compileError = result.compileError;
    await timeStep('mongo', () => submission.save());
  }
  const verdict = submission.status;

  await timeStep('redis', () =>
    redisClient.publish(
      'ch:verdicts',
      JSON.stringify({
        submissionId: job.data.submissionId,
        userId: submission.userId.toString(),
        verdict,
      }),
    ),
  );

  log.info({ verdict, execTimeMs: submission.execTimeMs }, 'verdict recorded');

  // Metrics must never fail the judge job — same posture as contest scoring below.
  try {
    await timeStep('redis', async () => {
      await recordVerdict(verdict);
      await recordJudgeLatency(job.timestamp);
    });
  } catch (err) {
    log.error({ err }, 'metrics recording failed');
  }

  // Contest scoring must never fail the judge job — a scoring bug shouldn't cause BullMQ to
  // retry something that already has a verdict. Scoring claims each submission at most once
  // (contestScored, scoring.ts), so a repeat of this job can't score it twice. Any missed
  // increment self-heals at the next leaderboard rebuild/finalization.
  try {
    await timeStep('scoring', () => scoreContestSubmission(submission));
  } catch (err) {
    log.error({ err }, 'contest scoring failed');
  }

  return { verdict };
}

/**
 * For the worker's 'failed' event, which fires for every failed attempt. Once BullMQ has given
 * up on the job, puts the submission back to 'queued' so recover-stalled-submissions.ts can
 * find it; before that, leaves it 'running' so the script can't enqueue a duplicate of a job
 * that is only waiting out its backoff.
 */
export async function requeueAfterFinalFailure(
  job: Pick<Job<SubmissionJobData>, 'data' | 'finishedOn'> | undefined,
): Promise<void> {
  // BullMQ sets finishedOn only when a job won't be retried. Unlike comparing attemptsMade with
  // attempts, this also covers a job failed for stalling too often.
  if (!job?.finishedOn) return;
  const { submissionId } = job.data;
  try {
    // Conditional so a verdict that was saved before the failure is never discarded.
    const { modifiedCount } = await Submission.updateOne(
      { _id: submissionId, status: 'running' },
      { $set: { status: 'queued' } },
    );
    if (modifiedCount > 0) {
      logger.warn({ submissionId }, 'judging gave up, submission set back to queued for recovery');
    }
  } catch (err) {
    logger.error({ submissionId, err }, 'could not set submission back to queued, it stays running');
  }
}

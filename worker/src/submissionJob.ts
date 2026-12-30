import type { Job } from 'bullmq';
import { Submission } from './models/Submission.js';
import { Problem } from './models/Problem.js';
import { judge } from './judge.js';
import { redisClient } from './redis.js';
import { scoreContestSubmission } from './scoring.js';
import { recordVerdict, recordJudgeLatency } from './metrics.js';
import { logger } from './logger.js';
import { recordSteps, timeStep } from './timings.js';
import { readLimits } from './env.js';

// Every write of a status or verdict requires one of these, so nothing ever replaces a saved verdict.
const UNJUDGED = { $in: ['queued', 'running'] };

export interface SubmissionJobData {
  submissionId: string;
}

// Must be safe to run more than once for the same submission: BullMQ retries it when it throws
// (attempts: 3, api/src/queue.ts) and re-delivers it when a worker dies mid-job, and the reconciler
// (api/src/reconciler.ts) queues it again after its last attempt failed.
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

  const _id = job.data.submissionId;
  const load = async () => {
    const found = await Submission.findById(_id);
    if (!found) throw new Error(`submission ${_id} not found`);
    return found;
  };

  // An earlier attempt can fail after saving its verdict (e.g. on the publish below). Judging
  // again could flip a borderline verdict that has already been shown or scored, so a saved
  // verdict is final and only the steps after it are repeated.
  let submission = await timeStep('mongo', async () =>
    (await Submission.findOneAndUpdate({ _id, status: UNJUDGED }, { $set: { status: 'running' } }, { new: true })) ?? (await load()));
  if (submission.status === 'running') {
    const { code, problemId } = submission;
    const problem = await timeStep('mongo', async () => Problem.findById(problemId));
    if (!problem) {
      throw new Error(`problem ${problemId} not found`);
    }

    const { verdict: status, ...details } = await judge(code, problem);

    const result = Object.fromEntries(Object.entries({ status, ...details }).filter(([, value]) => value !== undefined));
    submission = await timeStep('mongo', async () =>
      (await Submission.findOneAndUpdate({ _id, status: UNJUDGED }, { $set: result }, { new: true })) ?? (await load()));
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
  // retry something that already has a verdict. It recalculates the user's whole score, so a
  // repeat of this job can't score it twice, and after an error the next read of the leaderboard
  // rebuilds it from MongoDB.
  try {
    await timeStep('scoring', () => scoreContestSubmission(submission));
  } catch (err) {
    log.error({ err }, 'contest scoring failed');
  }

  return { verdict };
}

// A round is one job with all its attempts. Rounds are at least a minute apart (api/src/reconciler.ts).
const MAX_FAILED_ROUNDS = 3;
// An outage of Docker or storage can use up the rounds of every waiting submission within minutes. So
// JE also needs the submission to be this old, unless the submission itself seems to be the cause.
const JUDGE_ERROR_MIN_AGE_MS = readLimits().judgeErrorMinAgeMs;

/**
 * For the worker's 'failed' event, which fires for every failed attempt. Once BullMQ has given up on
 * the job, counts the round and sets the submission back to 'queued', for the reconciler to queue it
 * again. A submission that keeps failing gets JE in the end, so that it can't go on forever: after
 * MAX_FAILED_ROUNDS if this job crashed its workers, otherwise also not before JUDGE_ERROR_MIN_AGE_MS.
 *
 * The reconciler may already have queued it again by then, since the job is gone before this runs.
 * That is harmless: the count is right either way, and a verdict of that new job is kept.
 */
export async function requeueAfterFinalFailure(
  job: Pick<Job<SubmissionJobData>, 'data' | 'finishedOn' | 'deferredFailure'> | undefined,
): Promise<void> {
  // BullMQ sets finishedOn only when a job won't be retried. Unlike comparing attemptsMade with
  // attempts, this also covers a job failed for stalling too often: one that crashes its worker.
  if (!job?.finishedOn) return;
  const { submissionId } = job.data;
  // How BullMQ marks a job that stalled too often. It then fails it without running it again.
  const crashedWorker = Boolean(job.deferredFailure);
  try {
    const failedRounds = { $add: [{ $ifNull: ['$failedRounds', 0] }, 1] };
    const oldEnough = crashedWorker || { $gte: [{ $subtract: ['$$NOW', '$createdAt'] }, JUDGE_ERROR_MIN_AGE_MS] };
    const giveUp = { $and: [{ $gte: [failedRounds, MAX_FAILED_ROUNDS] }, oldEnough] };
    // One atomic update, so that no round is lost or counted twice.
    const submission = await Submission.findOneAndUpdate(
      { _id: submissionId, status: UNJUDGED },
      [{ $set: { failedRounds, status: { $cond: [giveUp, 'JE', 'queued'] }, updatedAt: '$$NOW' } }],
      { new: true },
    );
    if (!submission) return;
    if (submission.status !== 'JE') {
      logger.warn({ submissionId, failedRounds: submission.failedRounds }, 'judging gave up, submission set back to queued');
      return;
    }
    logger.error({ submissionId, failedRounds: submission.failedRounds, crashedWorker }, 'judging gave up for good, submission set to JE');
    await redisClient.publish('ch:verdicts', JSON.stringify({ submissionId, userId: submission.userId.toString(), verdict: 'JE' }));
    await recordVerdict('JE');
  } catch (err) {
    logger.error({ submissionId, err }, 'could not finish handling a failed judge job');
  }
}

import type { HydratedDocument } from 'mongoose';
import { Submission, SubmissionDoc } from './models/Submission.js';
import { Contest } from './models/Contest.js';
import { redisClient } from './redis.js';
import {
  invalidateBoard,
  lockRetryPause,
  scoreUser,
  setBoardScore,
  tryLockBoard,
  unlockBoard,
  type SetScoreResult,
} from './leaderboard.js';

const SCORED_STATUSES = ['AC', 'WA', 'TLE', 'MLE', 'RE'];

// A score update holds the lock for a few milliseconds and a rebuild for up to a few seconds. When
// waiting takes longer than this, the board is left to the next read instead of holding up judging.
const LOCK_WAIT_MS = 5_000;

/**
 * Called after every judged submission, once its verdict is saved. Recalculates the user's whole
 * score from MongoDB and writes the result, rather than adding this submission's part to it. So
 * verdicts may arrive in any order, at the same time, or twice: the last calculation always covers
 * them all.
 *
 * Throws if the board couldn't be updated, after making sure that the next read rebuilds it.
 */
export async function scoreContestSubmission(submission: HydratedDocument<SubmissionDoc>): Promise<void> {
  if (!submission.contestId || !SCORED_STATUSES.includes(submission.status)) return;
  const contestId = submission.contestId.toString();

  let failure: unknown;
  try {
    const result = await updateScore(contestId, submission);
    if (result === 'ignored' || result === 'unchanged') return;
    if (result === 'lock-lost') throw new Error('leaderboard lock expired during a score update');
  } catch (err) {
    failure = err;
    await invalidateWithRetry(contestId);
  }
  // Also when the board isn't ready: the viewers' refetch is what rebuilds it.
  await redisClient.publish('ch:leaderboard', JSON.stringify({ contestId }));
  if (failure) throw failure;
}

async function updateScore(
  contestId: string,
  submission: HydratedDocument<SubmissionDoc>,
): Promise<SetScoreResult | 'ignored'> {
  const token = await lockBoard(contestId);
  try {
    // Read while holding the lock, as finalization does: once a contest is finalized, a late
    // verdict must not change its board.
    const contest = await Contest.findById(contestId).select('startAt endAt isFinalized').lean();
    if (!contest || contest.isFinalized || submission.createdAt > contest.endAt) return 'ignored';

    const submissions = await Submission.find({
      contestId: submission.contestId,
      userId: submission.userId,
      createdAt: { $lte: contest.endAt },
    })
      .select('problemId status createdAt')
      .lean();
    const standing = scoreUser(submissions, contest.startAt);
    if (!standing) return 'ignored';
    return await setBoardScore(redisClient, contestId, token, submission.userId.toString(), standing);
  } finally {
    await unlockBoard(redisClient, contestId, token);
  }
}

async function lockBoard(contestId: string): Promise<string> {
  for (const deadline = Date.now() + LOCK_WAIT_MS; ; await lockRetryPause()) {
    const token = await tryLockBoard(redisClient, contestId);
    if (token) return token;
    if (Date.now() > deadline) throw new Error(`leaderboard still locked after ${LOCK_WAIT_MS}ms`);
  }
}

// Retried because a command that is in flight when the connection drops fails at once, while the
// next one waits for the connection to return.
async function invalidateWithRetry(contestId: string, attempts = 3): Promise<void> {
  try {
    await invalidateBoard(redisClient, contestId);
  } catch (err) {
    if (attempts <= 1) throw err;
    await lockRetryPause();
    await invalidateWithRetry(contestId, attempts - 1);
  }
}

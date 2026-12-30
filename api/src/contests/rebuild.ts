import { Contest } from '../models/Contest.js';
import { Submission } from '../models/Submission.js';
import { Problem } from '../models/Problem.js';
import { User } from '../models/User.js';
import { redisClient } from '../redis/client.js';
import { AppError } from '../middleware/errors.js';
import {
  LOCK_TTL_MS,
  isBoardReady,
  lockRetryPause,
  readInvalidations,
  replaceBoard,
  scoreUser,
  tryLockBoard,
  unlockBoard,
  type StandingsCell,
  type UserStanding,
} from './leaderboard.js';
import { shareLoad } from './shareLoad.js';
import { integrityQueue } from '../queue.js';
import { env } from '../config/env.js';
import { logger } from '../logger.js';

export interface StandingsRow extends UserStanding {
  userId: string;
}

export interface FinalStandingRow {
  userId: string;
  handle: string;
  solvedCount: number;
  penaltyMinutes: number;
  rank: number;
  cells: StandingsCell[];
}

// Redis ZREVRANGE breaks equal-score ties by DESCENDING lexicographic (byte-wise)
// member order — not locale order. This tiebreak must match that exactly, or a tied
// pair can rank differently live (Redis-served) vs. finalized (this function). Plain
// `>`/`<` on the ObjectId hex string is byte-wise (ObjectId hex is plain ASCII), so it
// agrees with Redis; `localeCompare` would NOT be safe to use here in general.
function compareUserIdDescending(a: string, b: string): number {
  return a > b ? -1 : a < b ? 1 : 0;
}

// Deliberately not a Mongo aggregation pipeline, to stay simple/explainable. The scoring itself is
// scoreUser(), which the worker uses for its live updates too. Untouched problems are simply absent
// from a user's `cells` — callers reconcile against the contest's known problem list to render
// empty cells.
export async function computeStandings(contestId: string, endAt: Date): Promise<StandingsRow[]> {
  const contest = await Contest.findById(contestId).select('startAt').lean();
  if (!contest) return [];

  const subs = await Submission.find({ contestId, createdAt: { $lte: endAt } })
    .sort({ userId: 1, problemId: 1, createdAt: 1 }) // the index's order, so users arrive together
    .select('userId problemId status createdAt')
    .lean();

  const byUser = new Map<string, typeof subs>();
  for (const sub of subs) {
    const userId = sub.userId.toString();
    const group = byUser.get(userId);
    if (group) group.push(sub);
    else byUser.set(userId, [sub]);
  }

  const rows: StandingsRow[] = [];
  for (const [userId, group] of byUser) {
    const standing = scoreUser(group, contest.startAt);
    if (standing) rows.push({ userId, ...standing });
  }
  return rows.sort(
    (a, b) =>
      b.solvedCount - a.solvedCount ||
      a.penaltyMinutes - b.penaltyMinutes ||
      compareUserIdDescending(a.userId, b.userId),
  );
}

// Live-contest, single-user per-problem breakdown — the on-demand path a leaderboard
// row expansion hits (never called for finalized contests, whose rows already embed
// `cells`). Uses the {contestId, userId, ...} index prefix, so it is a bounded query,
// not a scan over the whole contest on every row-click.
export async function computeUserStandingsCells(
  contestId: string,
  userId: string,
  endAt: Date,
): Promise<StandingsCell[]> {
  const contest = await Contest.findById(contestId).select('startAt').lean();
  if (!contest) return [];
  const subs = await Submission.find({ contestId, userId, createdAt: { $lte: endAt } })
    .sort({ problemId: 1, createdAt: 1 })
    .select('problemId status createdAt')
    .lean();
  return scoreUser(subs, contest.startAt)?.cells ?? [];
}

// Longer than LOCK_TTL_MS, so that a process that died holding the lock doesn't fail any read.
const BOARD_WAIT_MS = LOCK_TTL_MS + 5_000;

/**
 * Makes sure the live board is complete before it is read, rebuilding it from MongoDB if its ready
 * marker is missing (after a Redis flush, an invalidation, or simply before the first read).
 * Returns 'finalized' if the contest was finalized in the meantime: its board is never rebuilt, and
 * the standings to show are contest.finalStandings.
 */
export async function ensureBoardReady(contestId: string): Promise<'ready' | 'finalized'> {
  if (await isBoardReady(redisClient, contestId)) return 'ready';
  // Every viewer refetches at once, so requests in this process share one rebuild.
  return shareLoad(`rebuild:${contestId}`, () => rebuildBoard(contestId));
}

async function rebuildBoard(contestId: string): Promise<'ready' | 'finalized'> {
  const deadline = Date.now() + BOARD_WAIT_MS;
  while (Date.now() < deadline) {
    const token = await tryLockBoard(redisClient, contestId);
    if (!token) {
      await lockRetryPause();
      if (await isBoardReady(redisClient, contestId)) return 'ready';
      continue;
    }
    try {
      if (await isBoardReady(redisClient, contestId)) return 'ready';
      // Before any MongoDB read: see invalidateBoard().
      const invalidations = await readInvalidations(redisClient, contestId);
      const contest = await Contest.findById(contestId).select('endAt isFinalized').lean();
      if (!contest || contest.isFinalized) return 'finalized';
      const rows = await computeStandings(contestId, contest.endAt);
      if (await replaceBoard(redisClient, contestId, token, invalidations, rows)) return 'ready';
      logger.warn({ contestId }, 'leaderboard changed during its rebuild, reading MongoDB again');
    } finally {
      await unlockBoard(redisClient, contestId, token);
    }
  }
  throw new AppError(503, 'LEADERBOARD_UNAVAILABLE', 'the leaderboard is being rebuilt, try again shortly');
}

// Shared by tryFinalizeContest and backfillFinalStandingsCells so both produce
// shape-identical rows (same rank math, same handle-resolution query) rather than
// two copies that can drift.
async function buildFinalStandingRows(rows: StandingsRow[]): Promise<FinalStandingRow[]> {
  const users = await User.find({ _id: { $in: rows.map((r) => r.userId) } }).select('handle').lean();
  const handleById = new Map(users.map((u) => [u._id.toString(), u.handle]));
  return rows.map((r, i) => ({
    userId: r.userId,
    handle: handleById.get(r.userId) ?? 'unknown',
    solvedCount: r.solvedCount,
    penaltyMinutes: r.penaltyMinutes,
    rank: i + 1,
    cells: r.cells,
  }));
}

// A submission created before endAt whose job was permanently lost (e.g. a Redis
// flush ate the queue before the recovery scan re-enqueued it, or it re-enqueued to a
// since-decommissioned worker) must not block finalization forever. Past this grace
// window, finalize using whatever's on disk — a still-queued/running submission just
// doesn't contribute (see scoreGroup above).
const FINALIZE_GRACE_MS = 10 * 60 * 1000; // 10 minutes past endAt

const FINAL_BOARD_TTL_SECONDS = 86_400; // kept briefly for continuity, not authoritative

/** Every viewer refetches when a contest ends, so requests in this process share one attempt. */
export const tryFinalizeContest = (contestId: string): Promise<boolean> =>
  shareLoad(`finalize:${contestId}`, () => finalizeContest(contestId));

async function finalizeContest(contestId: string): Promise<boolean> {
  // Without the lock first, so that readers waiting for the last verdicts don't compete for it.
  const outcome = await checkFinalizable(contestId);
  if (typeof outcome === 'boolean') return outcome;

  for (const deadline = Date.now() + BOARD_WAIT_MS; Date.now() < deadline; await lockRetryPause()) {
    const token = await tryLockBoard(redisClient, contestId);
    if (!token) continue;
    try {
      return await finalizeLocked(contestId, token);
    } finally {
      await unlockBoard(redisClient, contestId, token);
    }
  }
  return false; // retry on next read
}

/** The contest if it can be finalized now, otherwise whether it already is. */
async function checkFinalizable(contestId: string) {
  const contest = await Contest.findById(contestId).select('endAt isFinalized problemIds').lean();
  if (!contest || contest.isFinalized) return true;

  const msPastEnd = Date.now() - contest.endAt.getTime();
  if (msPastEnd <= 0) return false;

  if (msPastEnd < FINALIZE_GRACE_MS) {
    const pending = await Submission.exists({
      contestId,
      createdAt: { $lte: contest.endAt },
      status: { $in: ['queued', 'running'] },
    });
    if (pending) return false; // still judging in-window submissions — retry on next read
  }
  // else: past the grace window — finalize regardless of any still-pending job.
  return contest;
}

// Under the board's lock, like every score update: a verdict is either in this snapshot, or its
// worker finds the contest finalized and leaves the board alone.
async function finalizeLocked(contestId: string, token: string): Promise<boolean> {
  const contest = await checkFinalizable(contestId); // again: things may have changed before the lock
  if (typeof contest === 'boolean') return contest;

  const rows = await computeStandings(contestId, contest.endAt);
  const finalStandings = await buildFinalStandingRows(rows);

  // Atomic guard: if this process's lock expired, another one may have finalized the contest.
  const won = await Contest.findOneAndUpdate(
    { _id: contestId, isFinalized: false },
    { $set: { finalStandings, isFinalized: true } },
  );
  if (!won) return true; // someone else already finalized it

  // Phase 6 (Nakalchi integration): fire-and-forget, gated behind
  // env.integrityAnalysisEnabled. This runs inline inside the leaderboard GET
  // request that triggered finalization (see routes/contests.ts) — it must
  // never throw upward or block, same posture as contest scoring's own
  // "must never fail the job" comment in worker/src/index.ts. Only reachable
  // on the single request that actually won the atomic guard above, so this
  // fires at most once per contest, not once per concurrent racer.
  if (env.integrityAnalysisEnabled) {
    try {
      await integrityQueue.add('analyze', { contestId }, { jobId: contestId });
    } catch (err) {
      logger.error({ contestId, err }, 'failed to enqueue integrity:analyze');
    }
  }

  await Problem.updateMany({ _id: { $in: contest.problemIds } }, { $set: { isPublished: true } });
  // The live board gets exactly the final standings: a verdict that is in them may have been saved
  // while its worker was still waiting for the lock, and will now not be added by it.
  const invalidations = await readInvalidations(redisClient, contestId);
  await replaceBoard(redisClient, contestId, token, invalidations, rows, FINAL_BOARD_TTL_SECONDS);
  await redisClient.publish('ch:leaderboard', JSON.stringify({ contestId, finalized: true }));
  return true;
}

// Contests finalized before per-problem cells shipped have finalStandings rows where
// `cells` is absent (not just empty) — Mongoose's array default only applies to
// documents created after the schema changed, not to already-persisted embedded rows.
// Recomputes from each submission's CURRENT status, so a rejudge applied after the
// original finalization is reflected in the backfilled cells too — a finalized
// contest's numbers were never immutable against rejudges, and this keeps `cells`
// consistent with solvedCount/penaltyMinutes/rank instead of leaving it as the one
// field frozen at the old snapshot. Runs once per legacy contest, on first read after
// deploy; deliberately does not reuse tryFinalizeContest's grace-window/
// already-finalized guard, since that logic answers "should we finalize now?", a
// different question from "does this already-finalized doc need its cells backfilled?".
export async function backfillFinalStandingsCells(contestId: string): Promise<FinalStandingRow[]> {
  const contest = await Contest.findById(contestId).select('endAt').lean();
  if (!contest) return [];
  const rows = await computeStandings(contestId, contest.endAt);
  const finalStandings = await buildFinalStandingRows(rows);
  await Contest.updateOne({ _id: contestId, isFinalized: true }, { $set: { finalStandings } });
  return finalStandings;
}

// Contest scoring rules and the live board in Redis.
//
// This file exists twice, byte for byte: api/src/contests/leaderboard.ts and
// worker/src/leaderboard.ts (this repo has no shared package). The worker updates one user's score
// with it and the API rebuilds and finalizes whole boards, so any difference would make live and
// final standings disagree. leaderboard.test.ts in the API fails if the copies differ.
import { randomUUID } from 'node:crypto';

// --- Rules -------------------------------------------------------------------------------------

// score = solvedCount * MULTIPLIER - penaltyMinutes, so a higher score ranks first. Assumes total
// penalties stay under MULTIPLIER minutes.
export const MULTIPLIER = 1e7;

// ICPC convention. CE is deliberately not a wrong attempt, and JE is the judge's failure, not the user's.
const SCORED_WRONG_STATUSES = new Set(['WA', 'TLE', 'MLE', 'RE']);
const WRONG_ATTEMPT_PENALTY_MINUTES = 20;

export interface ScoredSubmission {
  _id: { toString(): string };
  problemId: { toString(): string };
  status: string;
  createdAt: Date;
}

export interface StandingsCell {
  problemId: string;
  solved: boolean;
  solvedAtMinutes?: number;
  wrongAttempts: number;
}

export interface UserStanding {
  solvedCount: number;
  penaltyMinutes: number;
  cells: StandingsCell[];
}

export function packScore(solvedCount: number, penaltyMinutes: number): number {
  return solvedCount * MULTIPLIER - penaltyMinutes;
}

export function unpackScore(score: number): { solvedCount: number; penaltyMinutes: number } {
  // score/MULTIPLIER lies in (solvedCount-1, solvedCount], so ceil recovers solvedCount exactly.
  // floor would not: 1 solve with 20 penalty is 9999980, which floors to 0 solves.
  const solvedCount = Math.ceil(score / MULTIPLIER);
  const penaltyMinutes = solvedCount * MULTIPLIER - score;
  return { solvedCount, penaltyMinutes };
}

/**
 * One user's attempts at one problem, oldest first: finds the first AC and counts the wrong
 * attempts before it. Anything without a verdict yet counts for nothing.
 */
export function scoreGroup(
  entries: { status: string; createdAt: Date }[],
  startAt: Date,
): { solved: boolean; solveMinutes?: number; wrongAttempts: number } {
  let wrongCount = 0;
  for (const entry of entries) {
    if (entry.status === 'AC') {
      const minutes = Math.floor((entry.createdAt.getTime() - startAt.getTime()) / 60000);
      return { solved: true, solveMinutes: minutes, wrongAttempts: wrongCount };
    }
    if (SCORED_WRONG_STATUSES.has(entry.status)) wrongCount += 1;
  }
  return { solved: false, wrongAttempts: wrongCount };
}

/**
 * One user's result from all their submissions in the contest, given in any order. Null if none of
 * them counts yet (only CE or JE, or not judged): such a user isn't on the board at all, live or final.
 * Problems without a counting attempt have no cell.
 */
export function scoreUser(submissions: ScoredSubmission[], startAt: Date): UserStanding | null {
  const byProblem = new Map<string, ScoredSubmission[]>();
  for (const submission of submissions) {
    const problemId = submission.problemId.toString();
    const group = byProblem.get(problemId);
    if (group) group.push(submission);
    else byProblem.set(problemId, [submission]);
  }
  const standing: UserStanding = { solvedCount: 0, penaltyMinutes: 0, cells: [] };
  for (const [problemId, group] of byProblem) {
    // _id settles equal timestamps, so that every calculation agrees on the order.
    group.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a._id.toString() < b._id.toString() ? -1 : 1));
    const { solved, solveMinutes, wrongAttempts } = scoreGroup(group, startAt);
    if (!solved && wrongAttempts === 0) continue;
    if (solved) {
      standing.solvedCount += 1;
      standing.penaltyMinutes += solveMinutes! + WRONG_ATTEMPT_PENALTY_MINUTES * wrongAttempts;
    }
    standing.cells.push({ problemId, solved, solvedAtMinutes: solved ? solveMinutes : undefined, wrongAttempts });
  }
  return standing.cells.length > 0 ? standing : null;
}

// --- The live board ----------------------------------------------------------------------------
//
//   lb:{id}                the board, a sorted set of userId by packed score
//   lb:{id}:ready          exists only while the board is complete. After a Redis flush it is gone,
//                          so a single new verdict can't create a one-user board that looks whole;
//                          and an empty board has it, so it isn't rebuilt on every read
//   lb:{id}:lock           holder's token; serialises score updates, rebuilds and finalization
//   lb:{id}:invalidations  counts verdicts that could not be written to the board
//   lb:{id}:version        a new random value with every change of the board; cached pages are stored
//                          under it (livePage.ts in the API). Not a counter: that would restart after
//                          a Redis flush and could match a page from before it
//
// MongoDB is always read after taking the lock, so a later holder sees every verdict an earlier
// one saw. Each write checks the token in the same script: a process that paused until its lock
// expired can't overwrite newer scores.

/** The few node-redis methods used here. */
export interface BoardRedis {
  set(key: string, value: string, options: { NX: true; PX: number }): Promise<string | null>;
  get(key: string): Promise<string | null>;
  exists(keys: string[]): Promise<number>;
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

// Far longer than any calculation should take, yet a crashed holder blocks a contest only briefly.
export const LOCK_TTL_MS = 15_000;

export const boardKey = (contestId: string) => `lb:${contestId}`;
const readyKey = (contestId: string) => `lb:${contestId}:ready`;
const lockKey = (contestId: string) => `lb:${contestId}:lock`;
const invalidationsKey = (contestId: string) => `lb:${contestId}:invalidations`;
const versionKey = (contestId: string) => `lb:${contestId}:version`;

const RELEASE = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;

/** Returns the token, or null if someone else holds the lock. */
export async function tryLockBoard(redis: BoardRedis, contestId: string): Promise<string | null> {
  const token = randomUUID();
  return (await redis.set(lockKey(contestId), token, { NX: true, PX: LOCK_TTL_MS })) === null ? null : token;
}

/** Never throws: a lock that can't be released expires. */
export async function unlockBoard(redis: BoardRedis, contestId: string, token: string): Promise<void> {
  await redis.eval(RELEASE, { keys: [lockKey(contestId)], arguments: [token] }).catch(() => {});
}

/** The pause between two attempts at the lock; random, so that waiting processes spread out. */
export const lockRetryPause = () => new Promise<void>((resolve) => setTimeout(resolve, 20 + Math.random() * 40));

export async function isBoardReady(redis: BoardRedis, contestId: string): Promise<boolean> {
  return (await redis.exists([readyKey(contestId), versionKey(contestId)])) === 2;
}

/** Read this before reading the board, so that an old page is never stored under a newer version. */
export async function boardVersion(redis: BoardRedis, contestId: string): Promise<string | null> {
  return redis.get(versionKey(contestId));
}

const SET_SCORE = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 'lock-lost' end
if redis.call('EXISTS', KEYS[2]) == 0 then return 'not-ready' end
if redis.call('ZADD', KEYS[3], 'CH', ARGV[2], ARGV[3]) == 0 then return 'unchanged' end
redis.call('SET', KEYS[4], ARGV[4])
return 'changed'`;

export type SetScoreResult = 'changed' | 'unchanged' | 'not-ready' | 'lock-lost';

export async function setBoardScore(
  redis: BoardRedis,
  contestId: string,
  token: string,
  userId: string,
  standing: UserStanding,
): Promise<SetScoreResult> {
  return (await redis.eval(SET_SCORE, {
    keys: [lockKey(contestId), readyKey(contestId), boardKey(contestId), versionKey(contestId)],
    arguments: [token, String(packScore(standing.solvedCount, standing.penaltyMinutes)), userId, randomUUID()],
  })) as SetScoreResult;
}

const INVALIDATE = `redis.call('INCR', KEYS[1]) redis.call('DEL', KEYS[2]) return 1`;

/**
 * Makes the next read rebuild the board. For when a change couldn't be written to it; needs no
 * lock. Clearing the marker alone isn't enough: a rebuild that read MongoDB before the change could
 * finish later and set it again. The counter tells that rebuild that its data is out of date.
 */
export async function invalidateBoard(redis: BoardRedis, contestId: string): Promise<void> {
  await redis.eval(INVALIDATE, { keys: [invalidationsKey(contestId), readyKey(contestId)], arguments: [] });
}

/** Read this before reading MongoDB, and pass it to replaceBoard(). */
export async function readInvalidations(redis: BoardRedis, contestId: string): Promise<string> {
  return (await redis.get(invalidationsKey(contestId))) ?? '0';
}

const REPLACE = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if (redis.call('GET', KEYS[2]) or '0') ~= ARGV[2] then return 0 end
redis.call('DEL', KEYS[4])
for i = 5, #ARGV, 2 do redis.call('ZADD', KEYS[4], ARGV[i], ARGV[i + 1]) end
redis.call('SET', KEYS[3], '1')
redis.call('SET', KEYS[5], ARGV[4])
if ARGV[3] ~= '0' then
  for i = 2, 4 do redis.call('EXPIRE', KEYS[i], ARGV[3]) end
  redis.call('DEL', KEYS[5])
end
return 1`;

/**
 * Writes the whole board and marks it ready. Returns false, having changed nothing, if the lock was
 * lost or the board was invalidated since readInvalidations(): read MongoDB again in that case.
 * ttlSeconds is for the board of a finalized contest, which has no version: its pages aren't cached.
 */
export async function replaceBoard(
  redis: BoardRedis,
  contestId: string,
  token: string,
  invalidations: string,
  rows: { userId: string; solvedCount: number; penaltyMinutes: number }[],
  ttlSeconds = 0,
): Promise<boolean> {
  const members = rows.flatMap((row) => [String(packScore(row.solvedCount, row.penaltyMinutes)), row.userId]);
  const replaced = await redis.eval(REPLACE, {
    keys: [lockKey(contestId), invalidationsKey(contestId), readyKey(contestId), boardKey(contestId), versionKey(contestId)],
    arguments: [token, invalidations, String(ttlSeconds), randomUUID(), ...members],
  });
  return replaced === 1;
}

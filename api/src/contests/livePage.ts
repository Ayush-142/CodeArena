// One page of a running contest's leaderboard, cached in Redis. Every viewer refetches after each
// update, so without the cache one accepted solution costs MongoDB two queries per viewer.
import { Contest } from '../models/Contest.js';
import { User } from '../models/User.js';
import { redisClient } from '../redis/client.js';
import { boardKey, boardVersion, unpackScore } from './leaderboard.js';
import { ensureBoardReady } from './rebuild.js';
import { shareLoad } from './shareLoad.js';

const PAGE_TTL_SECONDS = 10;

export const DEFAULT_PAGE_LIMIT = 50;

/** Everything about the page that is the same for every viewer. Never the viewer's own row or the time. */
export interface LivePage {
  /** The contest's times, in ms. The caller compares them with the clock: a page doesn't expire at endAt. */
  startAt: number;
  endAt: number;
  problems: { problemId: string; label: string }[];
  total: number;
  rows: { rank: number; userId: string; handle: string; solvedCount: number; penaltyMinutes: number }[];
}

// A-Z by contest.problemIds order; falls back to a numeric label past 26 problems
// (not expected in practice, but avoids an undefined label rather than guarding against it).
export function buildProblemColumns(problemIds: { toString(): string }[]): LivePage['problems'] {
  return problemIds.map((id, i) => ({
    problemId: id.toString(),
    label: i < 26 ? String.fromCharCode(65 + i) : `P${i + 1}`,
  }));
}

/**
 * Null if the contest has no live board: nobody has read it yet, or it is finalized. The board is
 * checked, and rebuilt if needed, before a cached page is used. So a board that was invalidated,
 * because a score couldn't be written or an admin changed the contest, is never served from here.
 */
export async function readLivePage(contestId: string, offset: number, limit: number): Promise<LivePage | null> {
  // First, so that a request for an unknown or unstarted contest doesn't create a board. If Redis is
  // down, final standings must still load: the caller reads those from MongoDB.
  if (!(await boardVersion(redisClient, contestId).catch(() => null))) return null;
  if ((await ensureBoardReady(contestId)) !== 'ready') return null;
  const [version, total] = await Promise.all([boardVersion(redisClient, contestId), redisClient.zCard(boardKey(contestId))]);
  if (!version) return null;

  // Only the pages the site itself asks for. Otherwise anyone could fill Redis, which also holds the
  // queue, by asking for every combination of offset and limit.
  const cacheable = limit === DEFAULT_PAGE_LIMIT && offset % limit === 0 && offset < total;
  const key = `${boardKey(contestId)}:page:${version}:${offset}:${limit}`;
  return shareLoad(key, async () => {
    if (!cacheable) return loadPage(contestId, offset, limit);
    const cached = await redisClient.get(key);
    if (cached) return JSON.parse(cached) as LivePage;
    const page = await loadPage(contestId, offset, limit);
    if (page) await redisClient.set(key, JSON.stringify(page), { EX: PAGE_TTL_SECONDS });
    return page;
  });
}

async function loadPage(contestId: string, offset: number, limit: number): Promise<LivePage | null> {
  const contest = await Contest.findById(contestId).select('startAt endAt isFinalized problemIds').lean();
  if (!contest || contest.isFinalized) return null;
  const board = boardKey(contestId);
  const [total, entries] = await Promise.all([
    redisClient.zCard(board),
    redisClient.zRangeWithScores(board, offset, offset + limit - 1, { REV: true }),
  ]);
  const users = await User.find({ _id: { $in: entries.map((entry) => entry.value) } }).select('handle').lean();
  const handleById = new Map(users.map((user) => [user._id.toString(), user.handle]));
  // No `cells`: a live row's per-problem breakdown is fetched when it is clicked, for that user only.
  const rows = entries.map((entry, i) => ({
    rank: offset + i + 1,
    userId: entry.value,
    handle: handleById.get(entry.value) ?? 'unknown',
    ...unpackScore(entry.score),
  }));
  return {
    startAt: contest.startAt.getTime(),
    endAt: contest.endAt.getTime(),
    problems: buildProblemColumns(contest.problemIds),
    total,
    rows,
  };
}

import { Router } from 'express';
import mongoose from 'mongoose';
import { Contest } from '../models/Contest.js';
import { Problem } from '../models/Problem.js';
import { requireAuth } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errors.js';
import { redisClient } from '../redis/client.js';
import {
  ensureBoardReady,
  tryFinalizeContest,
  backfillFinalStandingsCells,
  computeUserStandingsCells,
} from '../contests/rebuild.js';
import { boardKey, unpackScore } from '../contests/leaderboard.js';
import { buildProblemColumns, DEFAULT_PAGE_LIMIT, readLivePage, type LivePage } from '../contests/livePage.js';
import { shareLoad } from '../contests/shareLoad.js';
import { wholeNumberQuery } from '../validation.js';

export const contestsRouter = Router();

export type Phase = 'upcoming' | 'running' | 'ended';

export function computePhase(startAt: Date, endAt: Date, now: number): Phase {
  if (now < startAt.getTime()) return 'upcoming';
  if (now <= endAt.getTime()) return 'running';
  return 'ended';
}

const PROBLEM_DETAIL_FIELDS = 'slug title statementMd difficulty tags timeLimitMs memoryLimitMb samples';

contestsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const userId = req.user?.userId;
    // The user's contests are found inside MongoDB, instead of loading everyone's registrations here.
    const [contests, registered] = await Promise.all([
      Contest.find({}).sort({ startAt: 1 }).select('title slug startAt endAt problemIds').lean(),
      userId ? Contest.find({ registeredUserIds: userId }).select('_id').lean() : [],
    ]);
    const registeredIds = new Set(registered.map((c) => c._id.toString()));

    res.json({
      serverTime: Date.now(),
      contests: contests.map((c) => ({
        _id: c._id.toString(),
        slug: c.slug,
        title: c.title,
        startAt: c.startAt,
        endAt: c.endAt,
        problemCount: c.problemIds.length,
        isRegistered: registeredIds.has(c._id.toString()),
      })),
    });
  }),
);

contestsRouter.post(
  '/:id/register',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'invalid id');
    }
    const contest = await Contest.findById(id).select('startAt').lean();
    if (!contest) {
      throw new AppError(404, 'NOT_FOUND', 'contest not found');
    }
    if (Date.now() >= contest.startAt.getTime()) {
      throw new AppError(409, 'CONTEST_ALREADY_STARTED', 'registration closes once the contest starts');
    }

    // $addToSet makes this idempotent under a double-click/retry, same philosophy as
    // submission idempotency keys elsewhere in this codebase.
    await Contest.updateOne(
      { _id: id, registeredUserIds: { $ne: req.user!.userId } },
      { $addToSet: { registeredUserIds: req.user!.userId } },
    );
    res.json({ registered: true });
  }),
);

contestsRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'invalid id');
    }
    const contest = await Contest.findById(id).lean();
    if (!contest) {
      throw new AppError(404, 'NOT_FOUND', 'contest not found');
    }

    const now = Date.now();
    const phase = computePhase(contest.startAt, contest.endAt, now);
    const userId = req.user?.userId;
    const isRegistered = userId ? contest.registeredUserIds.some((rid) => rid.toString() === userId) : false;

    let problems: unknown[] = [];
    if (phase === 'running') {
      // Gating happens here, not on /api/problems/:slug — contest problems stay
      // isPublished:false until finalization, so the only path to their statements
      // during the contest is this denormalized embed, checked against registration.
      if (!req.user) {
        throw new AppError(401, 'UNAUTHENTICATED', 'authentication required to view a running contest');
      }
      if (!isRegistered) {
        throw new AppError(403, 'CONTEST_NOT_REGISTERED', 'you must register before the contest starts');
      }
      problems = await Problem.find({ _id: { $in: contest.problemIds } }).select(PROBLEM_DETAIL_FIELDS).lean();
    } else if (phase === 'ended') {
      // No registration check post-contest — problems are (or are becoming) public practice.
      problems = await Problem.find({ _id: { $in: contest.problemIds } }).select(PROBLEM_DETAIL_FIELDS).lean();
    }

    res.json({
      serverTime: now,
      contest: {
        _id: contest._id.toString(),
        slug: contest.slug,
        title: contest.title,
        startAt: contest.startAt,
        endAt: contest.endAt,
        isFinalized: contest.isFinalized,
      },
      phase,
      isRegistered,
      problems,
    });
  }),
);

const MAX_LEADERBOARD_LIMIT = 100;

// Concurrent requests share one read. `key` separates reads that started at different moments: a
// request that knows the contest is final must not join a read that may have begun before that.
const loadContest = (id: string, key: 'first' | 'final') =>
  shareLoad(`contest:${key}:${id}`, () => Contest.findById(id).select('-registeredUserIds').lean().exec());

contestsRouter.get(
  '/:id/leaderboard',
  asyncHandler(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'invalid id');
    }
    const id = String(req.params.id);
    const offset = wholeNumberQuery('offset', req.query.offset, 0);
    const limit = Math.min(MAX_LEADERBOARD_LIMIT, wholeNumberQuery('limit', req.query.limit, DEFAULT_PAGE_LIMIT) || DEFAULT_PAGE_LIMIT);

    const now = Date.now();
    const userId = req.user?.userId;

    const sendLivePage = async ({ problems, total, rows }: LivePage): Promise<void> => {
      const key = boardKey(id);
      let me = null;
      if (userId) {
        const [rank, score] = await Promise.all([redisClient.zRevRank(key, userId), redisClient.zScore(key, userId)]);
        if (rank !== null && score !== null) {
          me = { rank: rank + 1, ...unpackScore(score) };
        }
      }
      res.json({ serverTime: now, isFinalized: false, total, problems, rows, me });
    };

    // While the contest runs, usually without any MongoDB query. The page carries the contest's times,
    // which are compared with the clock here, so the end of the contest takes effect at once.
    const page = await readLivePage(id, offset, limit);
    if (page && now >= page.startAt && now <= page.endAt) {
      await sendLivePage(page);
      return;
    }

    let contest = await loadContest(id, 'first');
    if (!contest) {
      throw new AppError(404, 'NOT_FOUND', 'contest not found');
    }
    if (now < contest.startAt.getTime()) {
      throw new AppError(400, 'CONTEST_NOT_STARTED', 'this contest has not started yet');
    }

    // Lazily finalize on first read after endAt (decision #6) — may flip isFinalized
    // mid-request, so re-read the contest doc if it just happened.
    if (!contest.isFinalized && now > contest.endAt.getTime()) {
      const justFinalized = await tryFinalizeContest(id);
      if (justFinalized) {
        contest = await loadContest(id, 'final');
      }
    }

    // May rebuild the board first (after a Redis flush, or if a verdict couldn't be written to it).
    if (!contest!.isFinalized && (await ensureBoardReady(id)) === 'finalized') {
      contest = await loadContest(id, 'final');
      if (!contest) throw new AppError(404, 'NOT_FOUND', 'contest not found');
    }

    if (contest!.isFinalized) {
      let standings = contest!.finalStandings;
      // Legacy rows finalized before per-problem cells shipped lack `cells` entirely
      // (not just an empty array) — backfill once, on first read, then serve the
      // backfilled rows for this request too instead of a second DB round trip.
      if (standings.length > 0 && (standings[0] as { cells?: unknown }).cells === undefined) {
        standings = (await backfillFinalStandingsCells(id)) as unknown as typeof standings;
      }
      const rows = standings.slice(offset, offset + limit).map((s) => ({
        rank: s.rank,
        userId: s.userId.toString(),
        handle: s.handle,
        solvedCount: s.solvedCount,
        penaltyMinutes: s.penaltyMinutes,
        cells: (s.cells ?? []).map((c) => ({
          problemId: c.problemId.toString(),
          solved: c.solved,
          solvedAtMinutes: c.solvedAtMinutes,
          wrongAttempts: c.wrongAttempts,
        })),
      }));
      const mine = userId ? standings.find((s) => s.userId.toString() === userId) : undefined;
      res.json({
        serverTime: now,
        isFinalized: true,
        total: standings.length,
        problems: buildProblemColumns(contest!.problemIds),
        rows,
        me: mine
          ? { rank: mine.rank, solvedCount: mine.solvedCount, penaltyMinutes: mine.penaltyMinutes }
          : null,
      });
      return;
    }

    const livePage = await readLivePage(id, offset, limit);
    if (!livePage) throw new AppError(503, 'LEADERBOARD_UNAVAILABLE', 'the leaderboard is being rebuilt, try again shortly');
    await sendLivePage(livePage);
  }),
);

contestsRouter.get(
  '/:id/leaderboard/:userId',
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const userId = String(req.params.userId);
    if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(userId)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'invalid id');
    }

    const contest = await loadContest(id, 'first');
    if (!contest) {
      throw new AppError(404, 'NOT_FOUND', 'contest not found');
    }
    if (Date.now() < contest.startAt.getTime()) {
      throw new AppError(400, 'CONTEST_NOT_STARTED', 'this contest has not started yet');
    }

    // Finalized contests already embed cells inline in finalStandings (see the main
    // leaderboard route above) — this path is only meant for live-contest row
    // expansion, but answers defensively rather than assuming the caller checked.
    if (contest.isFinalized) {
      let standings = contest.finalStandings;
      if (standings.length > 0 && (standings[0] as { cells?: unknown }).cells === undefined) {
        standings = (await backfillFinalStandingsCells(id)) as unknown as typeof standings;
      }
      const mine = standings.find((s) => s.userId.toString() === userId);
      res.json({
        cells: (mine?.cells ?? []).map((c) => ({
          problemId: c.problemId.toString(),
          solved: c.solved,
          solvedAtMinutes: c.solvedAtMinutes,
          wrongAttempts: c.wrongAttempts,
        })),
      });
      return;
    }

    const cells = await computeUserStandingsCells(id, userId, contest.endAt);
    res.json({ cells });
  }),
);

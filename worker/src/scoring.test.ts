import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  contest: null as null | { startAt: Date; endAt: Date; isFinalized: boolean },
  submissions: [] as object[],
  find: vi.fn(),
  publish: vi.fn(),
  tryLockBoard: vi.fn(),
  setBoardScore: vi.fn(),
  invalidateBoard: vi.fn(),
  unlockBoard: vi.fn(),
}));

vi.mock('./models/Contest.js', () => ({
  Contest: { findById: () => ({ select: () => ({ lean: async () => mocks.contest }) }) },
}));
vi.mock('./models/Submission.js', () => ({ Submission: { find: mocks.find } }));
vi.mock('./redis.js', () => ({ redisClient: { publish: mocks.publish } }));
// The rules are the real ones; only the Redis operations are replaced.
vi.mock('./leaderboard.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./leaderboard.js')>()),
  tryLockBoard: mocks.tryLockBoard,
  setBoardScore: mocks.setBoardScore,
  invalidateBoard: mocks.invalidateBoard,
  unlockBoard: mocks.unlockBoard,
}));

import { scoreContestSubmission } from './scoring.js';

const at = (minute: number) => new Date(minute * 60_000);
const submission = (status: string, minute = 10) =>
  ({ _id: 's', contestId: 'c1', userId: 'u1', problemId: 'p1', status, createdAt: at(minute) }) as never;

beforeEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
  mocks.contest = { startAt: at(0), endAt: at(60), isFinalized: false };
  mocks.submissions = [
    { _id: '1', problemId: 'p1', status: 'WA', createdAt: at(5) },
    { _id: '2', problemId: 'p1', status: 'AC', createdAt: at(10) },
  ];
  mocks.find.mockImplementation(() => ({ select: () => ({ lean: async () => mocks.submissions }) }));
  mocks.tryLockBoard.mockResolvedValue('token');
  mocks.setBoardScore.mockResolvedValue('changed');
});

describe('scoreContestSubmission', () => {
  it.each(['AC', 'WA', 'TLE', 'MLE', 'RE'])('writes the recalculated total after %s', async (status) => {
    await scoreContestSubmission(submission(status));
    expect(mocks.setBoardScore).toHaveBeenCalledWith(
      expect.anything(), 'c1', 'token', 'u1', expect.objectContaining({ solvedCount: 1, penaltyMinutes: 30 }),
    );
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(mocks.unlockBoard).toHaveBeenCalledTimes(1);
  });

  it('does nothing for CE, JE or a practice submission', async () => {
    await scoreContestSubmission(submission('CE'));
    await scoreContestSubmission(submission('JE'));
    await scoreContestSubmission({ status: 'AC' } as never);
    expect(mocks.tryLockBoard).not.toHaveBeenCalled();
  });

  it('leaves a finalized contest alone, checking while it holds the lock', async () => {
    mocks.tryLockBoard.mockImplementation(async () => {
      mocks.contest!.isFinalized = true; // finalized just before this worker got the lock
      return 'token';
    });
    await scoreContestSubmission(submission('AC'));
    expect(mocks.setBoardScore).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.unlockBoard).toHaveBeenCalledTimes(1);
  });

  it('notifies viewers when the board needs a rebuild, but not when nothing changed', async () => {
    mocks.setBoardScore.mockResolvedValueOnce('unchanged');
    await scoreContestSubmission(submission('WA'));
    expect(mocks.publish).not.toHaveBeenCalled();
    mocks.setBoardScore.mockResolvedValueOnce('not-ready');
    await scoreContestSubmission(submission('AC'));
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateBoard).not.toHaveBeenCalled();
  });

  it.each([
    ['the lock expired', () => mocks.setBoardScore.mockResolvedValue('lock-lost'), 'expired'],
    ['MongoDB failed', () => mocks.find.mockImplementation(() => { throw new Error('mongo down'); }), 'mongo down'],
  ])('invalidates the board, then reports the error, when %s', async (_name, arrange, message) => {
    arrange();
    mocks.invalidateBoard.mockRejectedValueOnce(new Error('connection dropped')); // retried
    await expect(scoreContestSubmission(submission('AC'))).rejects.toThrow(message);
    expect(mocks.invalidateBoard).toHaveBeenCalledTimes(2);
    expect(mocks.publish).toHaveBeenCalledTimes(1);
  });

  it('invalidates the board when it cannot get the lock', async () => {
    vi.useFakeTimers();
    mocks.tryLockBoard.mockResolvedValue(null);
    const scoring = expect(scoreContestSubmission(submission('AC'))).rejects.toThrow('still locked');
    await vi.advanceTimersByTimeAsync(6_000);
    await scoring;
    expect(mocks.invalidateBoard).toHaveBeenCalledTimes(1);
    expect(mocks.setBoardScore).not.toHaveBeenCalled();
  });
});

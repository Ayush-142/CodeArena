import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  submission: {} as Record<string, unknown>,
  judge: vi.fn(),
  publish: vi.fn(),
  score: vi.fn(),
  recordVerdict: vi.fn(),
  update: vi.fn(),
}));

// One in-memory submission shared by every attempt, standing in for the Mongo document.
type Filter = { _id: string; status: { $in: string[] } };
vi.mock('./models/Submission.js', () => ({
  Submission: { findById: async () => ({ ...mocks.submission }), findOneAndUpdate: mocks.update },
}));
/** Like MongoDB, with the one update pipeline that is used worked out by hand. */
async function update(filter: Filter, change: object[] | { $set: object }) {
  const doc = mocks.submission;
  if (!filter.status.$in.includes(doc.status as string)) return null;
  if (Array.isArray(change)) {
    doc.failedRounds = ((doc.failedRounds as number) ?? 0) + 1;
    doc.status = (doc.failedRounds as number) >= 3 ? 'JE' : 'queued';
  } else {
    Object.assign(doc, change.$set);
  }
  return { ...doc };
}
vi.mock('./models/Problem.js', () => ({ Problem: { findById: async () => ({ slug: 'p' }) } }));
vi.mock('./redis.js', () => ({ redisClient: { publish: mocks.publish } }));
vi.mock('./scoring.js', () => ({ scoreContestSubmission: mocks.score }));
vi.mock('./metrics.js', () => ({ recordVerdict: mocks.recordVerdict, recordJudgeLatency: vi.fn() }));
vi.mock('./judge.js', () => ({ judge: mocks.judge }));
vi.mock('./logger.js', () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { logger: { ...log, child: () => log } };
});

import { processSubmissionJob, requeueAfterFinalFailure } from './submissionJob.js';

const job = { data: { submissionId: 's1' }, timestamp: 0 };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.submission = {
    _id: 's1',
    userId: 'u1',
    problemId: 'p1',
    contestId: 'c1',
    code: '',
    status: 'queued',
    createdAt: new Date(60_000),
  };
  mocks.judge.mockResolvedValue({ verdict: 'AC', execTimeMs: 1 });
  mocks.update.mockImplementation(update);
});

describe('processSubmissionJob', () => {
  it('scores only after the verdict is saved', async () => {
    mocks.score.mockImplementation(async () => expect(mocks.submission.status).toBe('AC'));
    await processSubmissionJob(job);
    expect(mocks.score).toHaveBeenCalledTimes(1);
  });

  it('never fails the job because of a scoring error', async () => {
    mocks.score.mockRejectedValueOnce(new Error('leaderboard still locked'));
    expect(await processSubmissionJob(job)).toEqual({ verdict: 'AC' });
  });

  it('retries judging after an infrastructure failure', async () => {
    mocks.judge.mockRejectedValueOnce(new Error('docker down'));
    await expect(processSubmissionJob(job)).rejects.toThrow('docker down');
    expect(mocks.submission.status).toBe('running');
    expect(mocks.score).not.toHaveBeenCalled();
    await processSubmissionJob(job);
    expect(mocks.submission.status).toBe('AC');
  });

  it('keeps a saved verdict and only repeats the later steps, scoring included', async () => {
    mocks.publish.mockRejectedValueOnce(new Error('redis down'));
    await expect(processSubmissionJob(job)).rejects.toThrow('redis down');
    expect(mocks.score).not.toHaveBeenCalled();
    mocks.judge.mockResolvedValue({ verdict: 'TLE' });
    expect(await processSubmissionJob(job)).toEqual({ verdict: 'AC' });
    expect(mocks.judge).toHaveBeenCalledTimes(1);
    expect(mocks.score).toHaveBeenCalledTimes(1);
  });
});

describe('a verdict that is already saved', () => {
  it('is kept when a second job for the submission finishes later', async () => {
    mocks.judge.mockImplementation(async () => {
      mocks.submission.status = 'JE'; // saved by requeueAfterFinalFailure meanwhile
      return { verdict: 'AC' };
    });
    expect(await processSubmissionJob(job)).toEqual({ verdict: 'JE' });
    expect(mocks.submission.status).toBe('JE');
  });

  it('is never judged again', async () => {
    mocks.submission.status = 'JE';
    await processSubmissionJob(job);
    expect(mocks.judge).not.toHaveBeenCalled();
    expect(mocks.submission.status).toBe('JE');
  });
});

describe('requeueAfterFinalFailure', () => {
  const failed = { data: job.data, finishedOn: 123 };

  it('does nothing while BullMQ will still retry', async () => {
    await requeueAfterFinalFailure({ data: job.data, finishedOn: undefined });
    await requeueAfterFinalFailure(undefined);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('sets the submission back to queued twice, then to JE, and tells the user', async () => {
    const seen = [];
    for (let round = 1; round <= 3; round++) {
      mocks.submission.status = 'running';
      expect(mocks.publish).not.toHaveBeenCalled();
      await requeueAfterFinalFailure(failed);
      seen.push([mocks.submission.status, mocks.submission.failedRounds]);
    }
    expect(seen).toEqual([['queued', 1], ['queued', 2], ['JE', 3]]);
    expect(mocks.publish).toHaveBeenCalledWith('ch:verdicts', JSON.stringify({ submissionId: 's1', userId: 'u1', verdict: 'JE' }));
    expect(mocks.recordVerdict).toHaveBeenCalledWith('JE');
  });

  it('counts a round that failed before the submission was set to running', async () => {
    await requeueAfterFinalFailure(failed);
    expect(mocks.submission).toMatchObject({ status: 'queued', failedRounds: 1 });
  });

  it('counts the round, and keeps the new verdict, when the reconciler queued it again first', async () => {
    mocks.submission.status = 'running';
    mocks.judge.mockImplementation(async () => {
      await requeueAfterFinalFailure(failed); // the old job's, while the new one is already judging
      return { verdict: 'AC' };
    });
    expect(await processSubmissionJob(job)).toEqual({ verdict: 'AC' });
    expect(mocks.submission).toMatchObject({ status: 'AC', failedRounds: 1 });
  });

  it('leaves a saved verdict alone', async () => {
    mocks.submission.status = 'AC';
    await requeueAfterFinalFailure(failed);
    expect(mocks.submission.status).toBe('AC');
    expect(mocks.submission.failedRounds).toBeUndefined();
  });

  it('never throws, since nothing awaits an event handler', async () => {
    mocks.update.mockRejectedValueOnce(new Error('mongo down'));
    await expect(requeueAfterFinalFailure(failed)).resolves.toBeUndefined();
  });
});

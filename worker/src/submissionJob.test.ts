import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  submission: {} as Record<string, unknown>,
  judge: vi.fn(),
  publish: vi.fn(),
  score: vi.fn(),
  updateOne: vi.fn(),
}));

// One in-memory submission shared by every attempt, standing in for the Mongo document.
vi.mock('./models/Submission.js', () => ({
  Submission: {
    findById: async () => ({ ...mocks.submission, save: saveDoc }),
    updateOne: mocks.updateOne,
  },
}));
async function saveDoc(this: Record<string, unknown>) {
  const { save: _save, ...fields } = this;
  Object.assign(mocks.submission, fields);
}
vi.mock('./models/Problem.js', () => ({ Problem: { findById: async () => ({ slug: 'p' }) } }));
vi.mock('./redis.js', () => ({ redisClient: { publish: mocks.publish } }));
vi.mock('./scoring.js', () => ({ scoreContestSubmission: mocks.score }));
vi.mock('./metrics.js', () => ({ recordVerdict: vi.fn(), recordJudgeLatency: vi.fn() }));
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
  mocks.updateOne.mockResolvedValue({ modifiedCount: 1 });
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

describe('requeueAfterFinalFailure', () => {
  it('does nothing while BullMQ will still retry', async () => {
    await requeueAfterFinalFailure({ data: job.data, finishedOn: undefined });
    await requeueAfterFinalFailure(undefined);
    expect(mocks.updateOne).not.toHaveBeenCalled();
  });

  it('sets only a still-running submission back to queued', async () => {
    await requeueAfterFinalFailure({ data: job.data, finishedOn: 123 });
    expect(mocks.updateOne).toHaveBeenCalledWith({ _id: 's1', status: 'running' }, { $set: { status: 'queued' } });
  });

  it('never throws, since nothing awaits an event handler', async () => {
    mocks.updateOne.mockRejectedValueOnce(new Error('mongo down'));
    await expect(requeueAfterFinalFailure({ data: job.data, finishedOn: 123 })).resolves.toBeUndefined();
  });
});

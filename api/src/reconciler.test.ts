import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  submissions: [] as { _id: string; status: string }[],
  jobs: new Set<string>(),
  filters: [] as Record<string, unknown>[],
  getJob: vi.fn(),
  enqueue: vi.fn(),
  set: vi.fn(),
  eval: vi.fn(),
}));
const unjudged = (s: { status: string }) => ['queued', 'running'].includes(s.status);

vi.mock('./config/env.js', () => ({ env: { reconcileIntervalMs: 60_000 } }));
vi.mock('./logger.js', () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('./redis/client.js', () => ({ redisClient: { set: mocks.set, eval: mocks.eval } }));
vi.mock('./queue.js', () => ({ enqueueSubmission: mocks.enqueue, submissionsQueue: { getJob: mocks.getJob } }));
vi.mock('./models/Submission.js', () => ({
  Submission: {
    find: (filter: { _id?: { $gt: string } }) => {
      mocks.filters.push(filter);
      const found = mocks.submissions.filter((s) => unjudged(s) && (!filter._id || s._id > filter._id.$gt));
      return { sort: () => ({ limit: (n: number) => ({ select: () => ({ lean: async () => found.slice(0, n) }) }) }) };
    },
    findOne: ({ _id }: { _id: string }) => ({
      select: () => ({ lean: async () => mocks.submissions.find((s) => s._id === _id && unjudged(s)) ?? null }),
    }),
  },
}));

import { reconcile, requeueLostSubmissions } from './reconciler.js';

const id = (n: number) => String(n).padStart(4, '0');

beforeEach(() => {
  vi.resetAllMocks();
  mocks.jobs.clear();
  mocks.filters.length = 0;
  mocks.submissions = [{ _id: id(1), status: 'queued' }];
  mocks.getJob.mockImplementation(async (jobId: string) => (mocks.jobs.has(jobId) ? {} : undefined));
  mocks.set.mockResolvedValue('OK');
  mocks.eval.mockResolvedValue(1);
});

describe('requeueLostSubmissions', () => {
  it('queues what has no job, and leaves alone what still has one', async () => {
    mocks.submissions = [{ _id: id(1), status: 'queued' }, { _id: id(2), status: 'running' }, { _id: id(3), status: 'queued' }];
    mocks.jobs.add(id(3));
    expect(await requeueLostSubmissions(0)).toEqual([
      { submissionId: id(1), status: 'queued' },
      { submissionId: id(2), status: 'running' },
    ]);
  });

  it('does not queue a submission that got its verdict, and lost its job, just after it was listed', async () => {
    mocks.getJob.mockImplementation(async () => {
      mocks.submissions[0].status = 'AC';
      return undefined;
    });
    expect(await requeueLostSubmissions(0)).toEqual([]);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it('gets past a full batch of old entries that still have a job', async () => {
    mocks.submissions = Array.from({ length: 250 }, (_, i) => ({ _id: id(i), status: 'queued' }));
    for (let i = 0; i < 249; i++) mocks.jobs.add(id(i));
    expect(await requeueLostSubmissions(0)).toEqual([{ submissionId: id(249), status: 'queued' }]);
    expect(mocks.filters).toHaveLength(3);
  });
});

describe('reconcile', () => {
  it('does nothing while another process holds the lock', async () => {
    mocks.set.mockResolvedValue(null);
    expect(await reconcile()).toBeNull();
    expect(mocks.filters).toHaveLength(0);
  });

  it('stops when it lost the lock', async () => {
    mocks.submissions = Array.from({ length: 250 }, (_, i) => ({ _id: id(i), status: 'queued' }));
    mocks.eval.mockResolvedValueOnce(1).mockResolvedValue(0);
    expect(await reconcile()).toHaveLength(100);
  });

  it('releases the lock when Redis or MongoDB fails', async () => {
    mocks.enqueue.mockRejectedValue(new Error('redis down'));
    await expect(reconcile()).rejects.toThrow('redis down');
    expect(mocks.eval).toHaveBeenCalledTimes(2); // renewed once, released once
  });
});

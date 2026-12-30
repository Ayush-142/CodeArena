// Finds submissions that have no verdict and no job, and queues them again. That happens when Redis
// was down when they were submitted, lost its data, or when a worker gave up on them (it then sets them
// back to 'queued', see worker/src/submissionJob.ts). MongoDB decides what must still be judged; a job
// is only the means, so losing one never loses a submission.
import { randomUUID } from 'node:crypto';
import { Submission } from './models/Submission.js';
import { enqueueSubmission, submissionsQueue } from './queue.js';
import { redisClient } from './redis/client.js';
import { env } from './config/env.js';
import { logger } from './logger.js';

const UNJUDGED = ['queued', 'running'];
const BATCH_SIZE = 100;

const LOCK_KEY = 'reconciler:lock';
// Renewed before every batch, so a pass may take longer, but a crashed process blocks the others
// only briefly.
const LOCK_TTL_MS = 30_000;
const RENEW = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end return 0`;
const RELEASE = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;

export interface Requeued {
  submissionId: string;
  /** Its status when it was queued again. */
  status: string;
}

/**
 * Goes once through everything unjudged that hasn't changed for minAgeMs, in batches ordered by _id, so
 * that old entries can't keep it from reaching later ones. Stops early if keepGoing() says no.
 */
export async function requeueLostSubmissions(
  minAgeMs: number,
  keepGoing: () => Promise<boolean> = async () => true,
): Promise<Requeued[]> {
  const cutoff = new Date(Date.now() - minAgeMs);
  const requeued: Requeued[] = [];
  for (let after: unknown = null; await keepGoing(); ) {
    const batch = await Submission.find({
      status: { $in: UNJUDGED },
      updatedAt: { $lte: cutoff },
      ...(after ? { _id: { $gt: after } } : {}),
    })
      .sort({ _id: 1 })
      .limit(BATCH_SIZE)
      .select('_id')
      .lean();
    await Promise.all(
      batch.map(async ({ _id }) => {
        const submissionId = _id.toString();
        // In this order. A job disappears only after its verdict is saved, so if it is gone, MongoDB is
        // read late enough to have the verdict.
        if (await submissionsQueue.getJob(submissionId)) return;
        const current = await Submission.findOne({ _id, status: { $in: UNJUDGED } }).select('status').lean();
        if (!current) return;
        // Does nothing if someone else added the job in the meantime: its ID is the submission's.
        await enqueueSubmission(submissionId);
        requeued.push({ submissionId, status: current.status });
      }),
    );
    if (batch.length < BATCH_SIZE) break;
    after = batch.at(-1)!._id;
  }
  return requeued;
}

/** One pass, unless another process is doing one: then null. Throws if Redis or MongoDB fails. */
export async function reconcile(minAgeMs = env.reconcileIntervalMs): Promise<Requeued[] | null> {
  const token = randomUUID();
  if ((await redisClient.set(LOCK_KEY, token, { NX: true, PX: LOCK_TTL_MS })) === null) return null;
  try {
    return await requeueLostSubmissions(minAgeMs, async () =>
      (await redisClient.eval(RENEW, { keys: [LOCK_KEY], arguments: [token, String(LOCK_TTL_MS)] })) === 1);
  } finally {
    await redisClient.eval(RELEASE, { keys: [LOCK_KEY], arguments: [token] }).catch(() => {});
  }
}

/** Runs in every API instance; the lock lets one work at a time. */
export function startReconciler(intervalMs = env.reconcileIntervalMs): NodeJS.Timeout {
  let running = false;
  return setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const requeued = await reconcile(intervalMs);
      if (requeued?.length) logger.warn({ count: requeued.length, requeued: requeued.slice(0, 20) }, 'queued lost submissions again');
    } catch (err) {
      logger.error({ err }, 'reconciler pass failed, trying again at the next interval');
    } finally {
      running = false;
    }
  }, intervalMs);
}

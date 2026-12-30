// Preloaded (--import) into the workers that verify-scaling.ts starts. Replaces worker/src/judge.ts,
// so that hundreds of verdicts can arrive in a chosen order without compiling anything. Everything
// else in the worker is the real code. The "source code" of a submission is JSON: the verdict, and
// either how long judging takes or a moment (ms since the epoch) at which it ends. Instead of a verdict,
// THROW makes judging fail, and CRASH ends the worker. Judging also fails while the file `outage` exists.
//
// Also lets the script hold back one score update just before it writes, while it has the lock: the
// next one in a contest for which the Redis key test:pause:{id} exists waits for test:resume:{id}.
import { registerHooks } from 'node:module';

const FAKE_JUDGE = `import { existsSync } from 'node:fs';
export async function judge(code) {
  const { verdict, delayMs = 0, at = 0, outage } = JSON.parse(code);
  if (verdict === 'CRASH') process.exit(1);
  await new Promise((resolve) => setTimeout(resolve, Math.max(delayMs, at - Date.now())));
  if (verdict === 'THROW' || (outage && existsSync(outage))) throw new Error('the judge failed');
  return { verdict, execTimeMs: 1 };
}`;

const pausableLeaderboard = (real) => `import { setBoardScore as write } from '${real}';
export * from '${real}';
export async function setBoardScore(redis, contestId, ...rest) {
  if (await redis.del('test:pause:' + contestId)) {
    await redis.set('test:paused:' + contestId, '1');
    while (!(await redis.exists('test:resume:' + contestId))) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return write(redis, contestId, ...rest);
}`;

const asModule = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, format: 'module', shortCircuit: true });

// BullMQ notices after 30 to 60 s that a worker has died. FAST_STALL makes that 1 to 3 s.
const fastStallBullmq = (real) => `import { Worker as Real } from '${real}';
export * from '${real}';
export class Worker extends Real {
  constructor(name, run, options) { super(name, run, { ...options, lockDuration: 2000, stalledInterval: 1000 }); }
}`;

// Widens the moment between BullMQ giving up on a job and the worker counting that, for SLOW_FAILURES.
const slowFailures = (real) => `import { requeueAfterFinalFailure as handle } from '${real}';
export * from '${real}';
export async function requeueAfterFinalFailure(job) {
  await new Promise((resolve) => setTimeout(resolve, Math.random() * 100));
  return handle(job);
}`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './judge.js' && context.parentURL?.includes('/worker/src/')) {
      return asModule(FAKE_JUDGE);
    }
    if (specifier === './leaderboard.js' && context.parentURL?.includes('/worker/src/scoring.')) {
      return asModule(pausableLeaderboard(nextResolve(specifier, context).url));
    }
    if (specifier === 'bullmq' && process.env.FAST_STALL && context.parentURL?.includes('/worker/src/index.')) {
      return asModule(fastStallBullmq(nextResolve(specifier, context).url));
    }
    if (specifier === './submissionJob.js' && process.env.SLOW_FAILURES && context.parentURL?.includes('/worker/src/index.')) {
      return asModule(slowFailures(nextResolve(specifier, context).url));
    }
    return nextResolve(specifier, context);
  },
});

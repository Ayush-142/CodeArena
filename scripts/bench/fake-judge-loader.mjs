// Preloaded (--import) into the workers that verify-scaling.ts starts. Replaces worker/src/judge.ts,
// so that hundreds of verdicts can arrive in a chosen order without compiling anything. Everything
// else in the worker is the real code. The "source code" of a submission is JSON: the verdict, and
// either how long judging takes or a moment (ms since the epoch) at which it ends.
//
// Also lets the script hold back one score update just before it writes, while it has the lock: the
// next one in a contest for which the Redis key test:pause:{id} exists waits for test:resume:{id}.
import { registerHooks } from 'node:module';

const FAKE_JUDGE = `export async function judge(code) {
  const { verdict, delayMs = 0, at = 0 } = JSON.parse(code);
  await new Promise((resolve) => setTimeout(resolve, Math.max(delayMs, at - Date.now())));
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

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './judge.js' && context.parentURL?.includes('/worker/src/')) {
      return asModule(FAKE_JUDGE);
    }
    if (specifier === './leaderboard.js' && context.parentURL?.includes('/worker/src/scoring.')) {
      return asModule(pausableLeaderboard(nextResolve(specifier, context).url));
    }
    return nextResolve(specifier, context);
  },
});

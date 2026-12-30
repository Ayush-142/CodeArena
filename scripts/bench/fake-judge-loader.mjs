// Preloaded (--import) into the workers that verify-scaling.ts starts. Replaces worker/src/judge.ts,
// so that hundreds of verdicts can arrive in a chosen order without compiling anything. Everything
// else in the worker is the real code. The "source code" of a submission is JSON: the verdict, and
// either how long judging takes or a moment (ms since the epoch) at which it ends.
import { registerHooks } from 'node:module';

const FAKE_JUDGE = `export async function judge(code) {
  const { verdict, delayMs = 0, at = 0 } = JSON.parse(code);
  await new Promise((resolve) => setTimeout(resolve, Math.max(delayMs, at - Date.now())));
  return { verdict, execTimeMs: 1 };
}`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './judge.js' && context.parentURL?.includes('/worker/src/')) {
      return { url: `data:text/javascript,${encodeURIComponent(FAKE_JUDGE)}`, format: 'module', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

import { AsyncLocalStorage } from 'node:async_hooks';

// Where a submission's time goes. processSubmissionJob starts a StepTimings per job and logs it;
// the code in between only wraps its slow calls in timeStep(). Async context carries the current
// recording, so concurrent submissions don't mix and nothing has to be passed down.
//
// Has no imports from this package, on purpose: scripts/step-timings.ts copies this file into the
// old worker so that both versions are measured by the same code.

export type JudgeStep =
  | 'mongo'
  | 'testFiles'
  | 'compileCreate'
  | 'compileStart'
  | 'copySource'
  | 'compile'
  | 'copyBinaryOut'
  | 'compileCleanup'
  | 'runCreate'
  | 'runStart'
  | 'copyBinaryIn'
  | 'copyInput'
  | 'exec'
  | 'inspect'
  | 'runCleanup'
  | 'redis'
  | 'scoring';

/** Milliseconds of every call of each step, in order. */
export type StepDurations = Partial<Record<JudgeStep, number[]>>;

const current = new AsyncLocalStorage<StepDurations | undefined>();

const round = (ms: number) => Math.round(ms * 10) / 10;

/**
 * Times fn as one call of `step`, whether it succeeds or throws. Outside a recording it just runs
 * fn. A step inside another step isn't recorded, so the recorded durations never overlap.
 */
export async function timeStep<T>(step: JudgeStep, fn: () => Promise<T>): Promise<T> {
  const durations = current.getStore();
  if (!durations) return fn();
  const start = performance.now();
  try {
    return await current.run(undefined, fn);
  } finally {
    (durations[step] ??= []).push(round(performance.now() - start));
  }
}

/** Runs fn and passes what timeStep() recorded during it to onDone, also when fn throws. */
export async function recordSteps<T>(
  fn: () => Promise<T>,
  onDone: (timings: { totalMs: number; steps: StepDurations }) => void,
): Promise<T> {
  const steps: StepDurations = {};
  const start = performance.now();
  try {
    return await current.run(steps, fn);
  } finally {
    onDone({ totalMs: round(performance.now() - start), steps });
  }
}

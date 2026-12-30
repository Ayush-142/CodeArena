// The old and the new judge worker, both logging how long each step takes. Shared by step-timings.ts
// and small-benchmark.ts.
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JudgeStep, StepDurations } from '../../worker/src/timings.js';
import { OLD_WORKER_SHA, ROOT, capture, compose, lines, run } from './stack.js';

export const STEPS: [JudgeStep, string][] = [
  ['mongo', 'MongoDB'],
  ['testFiles', 'test-file fetch'],
  ['compileCreate', 'compile container: create'],
  ['compileStart', 'compile container: start'],
  ['copySource', 'copy source in'],
  ['compile', 'compile (g++)'],
  ['copyBinaryOut', 'copy binary out'],
  ['compileCleanup', 'compile container: remove'],
  ['runCreate', 'run container: create'],
  ['runStart', 'run container: start'],
  ['copyBinaryIn', 'copy binary in'],
  ['copyInput', 'test: copy input'],
  ['exec', 'test: exec'],
  ['inspect', 'test: inspect'],
  ['runCleanup', 'run container: remove'],
  ['redis', 'Redis publish and metrics'],
  ['scoring', 'contest scoring'],
];

/**
 * Checks out the old worker in a temporary worktree and adds step timing to it. Returns its path;
 * cleanup() finds it by its place in workDir.
 */
export async function createOldWorkerTree(workDir: string): Promise<string> {
  const oldTree = join(workDir, 'base');
  await capture('git', ['-c', 'core.autocrlf=false', 'worktree', 'add', '--detach', oldTree, OLD_WORKER_SHA]);
  await capture('git', ['apply', join(ROOT, 'scripts/bench/old-worker-timings.patch')], oldTree);
  copyFileSync(join(ROOT, 'worker/src/timings.ts'), join(oldTree, 'worker/src/timings.ts'));
  return oldTree;
}

export const buildImage = (tag: string, dockerfile: string, context: string) =>
  run('docker', ['build', '-t', tag, '-f', join(context, dockerfile), context]);

export interface LoggedTimings {
  /** When the job's attempt ended, in ms since the epoch. */
  time: number;
  submissionId: string;
  queueWaitMs: number;
  totalMs: number;
  steps: StepDurations;
}

/** The "submission timings" lines of the current worker container, one per attempt at a job. */
export async function readTimings(): Promise<LoggedTimings[]> {
  return lines(await compose('logs', '--no-log-prefix', 'worker'))
    .filter((line) => line.includes('"submission timings"'))
    .map((line) => JSON.parse(line) as LoggedTimings);
}

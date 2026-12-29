import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProblemDoc } from './models/Problem.js';
import type { RunResult } from './wrapper.js';

const { compileCode, run, close } = vi.hoisted(() => ({ compileCode: vi.fn(), run: vi.fn(), close: vi.fn() }));
vi.mock('./sandbox.js', () => ({
  compileCode,
  RunSandbox: class {
    run = run;
    close = close;
  },
}));

import { judge } from './judge.js';
import { runSamples } from './run.js';

const keys = ['01', '02', '03'];
const problem = {
  slug: 'p',
  timeLimitMs: 1000,
  memoryLimitMb: 256,
  testcases: keys.map((key) => ({ key, inputKey: key, outputKey: key })),
  samples: keys.map((key) => ({ input: key, output: 'ok' })),
} as unknown as ProblemDoc & { slug: string };
const loadTestFile = async () => 'ok';

const pass = (execTimeMs: number): RunResult => ({ kind: 'exited', exitCode: 0, stdout: 'ok\n', execTimeMs });
const timeout: RunResult = { kind: 'timeout', execTimeMs: 1000 };

beforeEach(() => {
  vi.resetAllMocks();
  compileCode.mockResolvedValue({ ok: true, binaryTar: Buffer.alloc(0) });
});

describe('judge', () => {
  it('returns AC with the slowest program time, and closes the sandbox', async () => {
    run.mockResolvedValueOnce(pass(3)).mockResolvedValueOnce(pass(9)).mockResolvedValueOnce(pass(5));
    expect(await judge('', problem, loadTestFile)).toEqual({ verdict: 'AC', execTimeMs: 9 });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('stops at the first failure', async () => {
    run.mockResolvedValueOnce(pass(3)).mockResolvedValueOnce(timeout);
    expect(await judge('', problem, loadTestFile)).toEqual({ verdict: 'TLE', failedTestIndex: 1, execTimeMs: 1000 });
    expect(run).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('maps output over the cap to RE', async () => {
    run.mockResolvedValueOnce({ kind: 'output-limit', stdout: 'yyy' });
    expect(await judge('', problem, loadTestFile)).toEqual({
      verdict: 'RE',
      failedTestIndex: 0,
      execTimeMs: undefined,
      output: 'yyy',
    });
  });

  it('closes the sandbox when a run throws', async () => {
    run.mockRejectedValueOnce(new Error('docker down'));
    await expect(judge('', problem, loadTestFile)).rejects.toThrow('docker down');
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('runSamples', () => {
  it('runs every sample even after a failure, and closes the sandbox', async () => {
    run
      .mockResolvedValueOnce({ kind: 'output-limit', stdout: 'yyy' })
      .mockResolvedValueOnce({ kind: 'oom' })
      .mockResolvedValueOnce(pass(1));
    const result = await runSamples('', problem);
    expect(result.samples.map((s) => s.verdict)).toEqual(['RE', 'MLE', 'AC']);
    expect(close).toHaveBeenCalledTimes(1);
  });
});

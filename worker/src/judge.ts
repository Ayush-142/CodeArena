import type { ProblemDoc } from './models/Problem.js';
import type { Verdict } from './models/Submission.js';
import { compileCode, RunSandbox } from './sandbox.js';
import { getTestFile } from './testcases.js';
import { compareOutput } from './compare.js';
import { timeStep } from './timings.js';

export interface JudgeResult {
  verdict: Verdict;
  failedTestIndex?: number;
  execTimeMs?: number;
  output?: string;
  compileError?: string;
}

export async function judge(
  code: string,
  problem: ProblemDoc & { slug: string },
  // Injectable so scripts/verify-sandbox.ts can judge against local files, without MinIO.
  loadTestFile: typeof getTestFile = getTestFile,
): Promise<JudgeResult> {
  const compiled = await compileCode(code);
  if (!compiled.ok) {
    return { verdict: 'CE', compileError: compiled.compileError };
  }

  // Slowest test so far, in program time. Undefined until some run has produced a measurement.
  let maxExecTimeMs: number | undefined;
  const sandbox = new RunSandbox(
    compiled.binaryTar,
    { timeLimitMs: problem.timeLimitMs, memoryLimitMb: problem.memoryLimitMb },
    problem.testcases.length,
  );

  try {
    for (let i = 0; i < problem.testcases.length; i++) {
      const testcase = problem.testcases[i];
      const [input, expectedOutput] = await timeStep('testFiles', () =>
        Promise.all([
          loadTestFile(problem.slug, `${testcase.key}.in`, testcase.inputKey, testcase.inputSha256),
          loadTestFile(problem.slug, `${testcase.key}.out`, testcase.outputKey, testcase.outputSha256),
        ]),
      );

      const result = await sandbox.run(input);
      if (result.execTimeMs !== undefined) {
        maxExecTimeMs = Math.max(maxExecTimeMs ?? 0, result.execTimeMs);
      }

      if (result.kind === 'timeout') {
        return { verdict: 'TLE', failedTestIndex: i, execTimeMs: maxExecTimeMs };
      }
      if (result.kind === 'oom') {
        return { verdict: 'MLE', failedTestIndex: i, execTimeMs: maxExecTimeMs };
      }
      if (result.kind === 'output-limit' || result.exitCode !== 0) {
        return {
          verdict: 'RE',
          failedTestIndex: i,
          execTimeMs: maxExecTimeMs,
          output: result.stdout,
        };
      }
      if (!compareOutput(result.stdout, expectedOutput)) {
        return {
          verdict: 'WA',
          failedTestIndex: i,
          execTimeMs: maxExecTimeMs,
          output: result.stdout,
        };
      }
    }

    return { verdict: 'AC', execTimeMs: maxExecTimeMs };
  } finally {
    await sandbox.close();
  }
}

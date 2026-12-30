import { describe, expect, it } from 'vitest';
import {
  compareSetups,
  estimateFullMs,
  isClean,
  latestRuns,
  pendingRuns,
  planRuns,
  renderSummary,
  submissionOrder,
  type JudgedSubmission,
  type PlannedRun,
  type SmallResults,
  type SmallRun,
} from './smallBenchmarkReport.js';

const machine = { availableMemoryMb: 5000, freeMemoryMb: 500, swapTotalMb: 0, swapUsedMb: 0, load1: 0.5 };
const submission = (overrides: Partial<JudgedSubmission> = {}): JudgedSubmission => ({
  n: 1,
  slug: 'p',
  expected: 'AC',
  verdict: 'AC',
  attempts: 1,
  totalMs: 1000,
  steps: { exec: [10, 20] },
  ...overrides,
});
const run = (planned: PlannedRun, batchMs: number, overrides: Partial<SmallRun> = {}): SmallRun => ({
  ...planned,
  startedAt: '2026-12-30T00:00:00.000Z',
  headCommit: 'abcdef0123',
  batchMs,
  wallMs: batchMs + 10_000,
  before: machine,
  minAvailableMemoryMb: 4000,
  swappedPages: 0,
  submissions: [submission()],
  ...overrides,
});
const results = (runs: SmallRun[], overrides: Partial<SmallResults> = {}): SmallResults => ({
  trial: false,
  rounds: 5,
  submissionsPerRun: { main: 30, synthetic: 3 },
  environment: { cpuModel: 'test' },
  runs,
  ...overrides,
});
/** Five main rounds in which A always takes 100 s and B the given times. */
const rounds = (bTimes: number[]) =>
  bTimes.flatMap((ms, i) => [
    run({ phase: 'main', round: i + 1, setup: 'A' }, 100_000),
    run({ phase: 'main', round: i + 1, setup: 'B' }, ms),
  ]);

describe('planRuns', () => {
  it('has one warm-up and five rounds per setup, with the order rotated', () => {
    const plan = planRuns(5, true);
    const order = (phase: string, round: number) => plan.filter((p) => p.phase === phase && p.round === round).map((p) => p.setup).join('');
    expect(plan).toHaveLength(6 * 3 + 6 * 2);
    expect([0, 1, 2, 3, 4, 5].map((round) => order('main', round))).toEqual(['ABC', 'ABC', 'BCA', 'CAB', 'ABC', 'BCA']);
    expect([1, 2, 3].map((round) => order('synthetic', round))).toEqual(['AB', 'BA', 'AB']);
  });
});

describe('submissionOrder', () => {
  it('is 21 AC, 6 WA and 3 TLE, spread evenly over the problems', () => {
    const order = submissionOrder(['x', 'y', 'z'], 30);
    const count = (slug: string, kind: string) => order.filter((s) => s.slug === slug && s.kind === kind).length;
    for (const slug of ['x', 'y', 'z']) expect(['AC', 'WA', 'TLE'].map((kind) => count(slug, kind))).toEqual([7, 2, 1]);
  });
});

describe('pendingRuns', () => {
  const plan = planRuns(1, false);
  const failed = run(plan[0], 0, { error: 'worker stopped', batchMs: null });

  it('skips recorded runs, and repeats failed ones only when asked', () => {
    expect(pendingRuns(plan, [failed], false)).toEqual(plan.slice(1));
    expect(pendingRuns(plan, [failed], true)).toEqual(plan);
  });

  it('uses the latest attempt at a run', () => {
    const repeated = run(plan[0], 5000);
    expect(latestRuns([failed, repeated])).toEqual([repeated]);
    expect(pendingRuns(plan, [failed, repeated], true)).toEqual(plan.slice(1));
  });
});

describe('compareSetups', () => {
  const verdict = (runs: SmallRun[]) => compareSetups(results(runs), 'main', 'A', 'B').verdict;

  it('needs 4 of 5 rounds to claim anything', () => {
    expect(verdict(rounds([70_000, 80_000, 60_000, 90_000, 130_000]))).toBe('improvement');
    expect(verdict(rounds([10_000, 10_000, 10_000, 110_000, 110_000]))).toBe('none');
    expect(verdict(rounds([110_000, 110_000, 110_000, 110_000, 50_000]))).toBe('regression');
  });

  it('does not use rounds with a wrong verdict or a failed run', () => {
    const runs = rounds([50_000, 50_000, 50_000, 50_000, 110_000]);
    runs[1].submissions = [submission({ verdict: 'CE' })];
    expect(isClean(runs[1])).toBe(false);
    const comparison = compareSetups(results(runs), 'main', 'A', 'B');
    expect(comparison.unusableRounds).toEqual([1]);
    expect(comparison.verdict).toBe('none');
  });
});

describe('estimateFullMs', () => {
  it('scales judging time but not the overhead, for a warm-up and 5 rounds', () => {
    const trial = results(planRuns(1, false).map((p) => run(p, 30_000)), { trial: true, rounds: 1, submissionsPerRun: { main: 10, synthetic: 1 } });
    expect(estimateFullMs(trial, { main: 30, synthetic: 3 }, 60_000)).toBe(60_000 + 6 * 5 * (10_000 + 90_000));
    expect(estimateFullMs({ ...trial, runs: trial.runs.slice(1) }, { main: 30, synthetic: 3 }, 0)).toBeNull();
  });
});

describe('renderSummary', () => {
  it('reports wrong verdicts, false CEs and failed runs, warm-ups included', () => {
    const text = renderSummary(
      results([
        run({ phase: 'main', round: 0, setup: 'C' }, 1000, { submissions: [submission({ n: 4, verdict: 'CE', compileError: 'compilation timed out after 20s' })] }),
        run({ phase: 'main', round: 1, setup: 'A' }, 0, { batchMs: null, error: 'worker stopped\nlogs', submissions: [submission({ verdict: 'queued' })] }),
      ]),
      [['exec', 'test: exec']],
    );
    expect(text).toContain('**INCOMPLETE:** 2 of 30 runs');
    expect(text).toContain('main round warm-up, C, submission 4 (p): **CE instead of AC**, "compilation timed out after 20s"');
    expect(text).toContain('main round 1, A: **run failed**: worker stopped');
    expect(text).not.toContain('**Improvement');
  });

  it('claims an improvement only for a full set of rounds', () => {
    const slowC = [1, 2, 3, 4, 5].map((round) => run({ phase: 'main', round, setup: 'C' }, 120_000));
    const faster = [...rounds([70_000, 70_000, 70_000, 70_000, 70_000]), ...slowC];
    expect(renderSummary(results(faster), [])).toContain('**Improvement, B vs A:** B was faster than A in 5 of 5 rounds; time change: median -30%');
    expect(renderSummary(results(faster), [])).toContain('**Regression, C vs A:**');
    expect(renderSummary(results(faster.slice(0, -1)), [])).toContain('**No claim yet, B vs A:**');
    expect(renderSummary(results(faster.slice(0, 2), { trial: true, rounds: 1 }), [])).toContain('**No claim yet, B vs A:**');
  });
});

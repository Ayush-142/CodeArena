// Pure part of scripts/small-benchmark.ts: which runs to do in which order, what may be claimed
// from them, and the Markdown summary.
import { median, type SetupId } from './benchmarkReport.js';

export type Phase = 'main' | 'synthetic';
export type Kind = 'AC' | 'WA' | 'TLE';

/** Round 0 is the warm-up: reported, but never part of a median or a claim. */
export interface PlannedRun {
  phase: Phase;
  round: number;
  setup: SetupId;
}

export interface JudgedSubmission {
  n: number;
  slug: string;
  expected: Kind;
  /** 'queued' or 'running' if the run ended before it got a verdict. */
  verdict: string;
  /** More than 1 if BullMQ had to repeat the job. */
  attempts: number;
  failedTestIndex?: number;
  execTimeMs?: number;
  compileError?: string;
  /** Final error of a job that ran out of attempts. */
  jobError?: string;
  /** From the worker's "submission timings" lines; null if there was none. */
  totalMs: number | null;
  steps: Record<string, number[]>;
}

export interface MachineState {
  availableMemoryMb: number;
  freeMemoryMb: number;
  swapTotalMb: number;
  swapUsedMb: number;
  load1: number;
}

export interface SmallRun extends PlannedRun {
  startedAt: string;
  /** Commit of the checkout when this run was made. */
  headCommit: string;
  /** Why the run failed; absent if every job finished. */
  error?: string;
  /** First job start to last verdict; null if the run failed. */
  batchMs: number | null;
  /** Everything, including starting the worker. */
  wallMs: number;
  before: MachineState;
  minAvailableMemoryMb: number;
  /** Pages the machine swapped in and out during the run. */
  swappedPages: number;
  submissions: JudgedSubmission[];
}

export interface SmallResults {
  trial: boolean;
  rounds: number;
  submissionsPerRun: Record<Phase, number>;
  environment: Record<string, string | number>;
  runs: SmallRun[];
}

const SETUPS: Record<Phase, SetupId[]> = { main: ['A', 'B', 'C'], synthetic: ['A', 'B'] };
export const CLAIM_ROUNDS = 4;
export const FULL_ROUNDS = 5;

export const SETUP_LABELS: Record<SetupId, string> = {
  A: 'A: old worker, concurrency 1',
  B: 'B: this branch, concurrency 1',
  C: 'C: this branch, concurrency 2',
};

/** All main runs, then all synthetic ones. Each round starts one setup later than the previous. */
export function planRuns(rounds: number, warmUp: boolean): PlannedRun[] {
  const plan: PlannedRun[] = [];
  for (const phase of ['main', 'synthetic'] as const) {
    const setups = SETUPS[phase];
    if (warmUp) plan.push(...setups.map((setup) => ({ phase, round: 0, setup })));
    for (let round = 1; round <= rounds; round++) {
      setups.forEach((_, i) => plan.push({ phase, round, setup: setups[(round - 1 + i) % setups.length] }));
    }
  }
  return plan;
}

/** 7 AC, 2 WA and 1 TLE per 10; over 30, each of the 3 problems gets exactly that mix. */
export function submissionOrder(slugs: string[], count: number): { slug: string; kind: Kind }[] {
  const kinds: Kind[] = ['AC', 'AC', 'WA', 'AC', 'AC', 'TLE', 'AC', 'WA', 'AC', 'AC'];
  return Array.from({ length: count }, (_, i) => ({
    slug: slugs[(Math.floor(i / kinds.length) + i % kinds.length) % slugs.length],
    kind: kinds[i % kinds.length],
  }));
}

export const sameRun = (a: PlannedRun, b: PlannedRun) => a.phase === b.phase && a.round === b.round && a.setup === b.setup;

/** The latest attempt at each run: --retry-failed keeps the failed one and appends another. */
export const latestRuns = (runs: SmallRun[]) => runs.filter((run, i) => !runs.slice(i + 1).some((later) => sameRun(run, later)));

export const pendingRuns = (plan: PlannedRun[], runs: SmallRun[], retryFailed: boolean) =>
  plan.filter((planned) => {
    const done = latestRuns(runs).find((run) => sameRun(run, planned));
    return !done || (retryFailed && done.error !== undefined);
  });

export const isWrong = (s: JudgedSubmission) => !['queued', 'running'].includes(s.verdict) && s.verdict !== s.expected;
/** A wrong verdict is a different amount of work, so such a run's time isn't comparable. */
export const isClean = (run: SmallRun) => run.error === undefined && run.batchMs !== null && run.submissions.every((s) => s.verdict === s.expected);

export interface Comparison {
  /** Time of `to` relative to `from` per usable round, e.g. -0.3 for 30% less. */
  changes: { round: number; change: number }[];
  unusableRounds: number[];
  verdict: 'improvement' | 'regression' | 'none';
}

/** Compares runs of the same round only, so a machine that slows down over time affects both. */
export function compareSetups(results: Pick<SmallResults, 'runs' | 'rounds'>, phase: Phase, from: SetupId, to: SetupId): Comparison {
  const runs = latestRuns(results.runs).filter((run) => run.phase === phase && isClean(run));
  const changes: Comparison['changes'] = [];
  const unusableRounds: number[] = [];
  for (let round = 1; round <= results.rounds; round++) {
    const [a, b] = [from, to].map((setup) => runs.find((run) => run.round === round && run.setup === setup));
    if (a && b) changes.push({ round, change: b.batchMs! / a.batchMs! - 1 });
    else unusableRounds.push(round);
  }
  const faster = changes.filter((c) => c.change < 0).length;
  const slower = changes.filter((c) => c.change > 0).length;
  return {
    changes,
    unusableRounds,
    verdict: faster >= CLAIM_ROUNDS ? 'improvement' : slower >= CLAIM_ROUNDS ? 'regression' : 'none',
  };
}

/** Predicts the full benchmark from one trial round, scaling only the judging part of each run. */
export function estimateFullMs(trial: SmallResults, fullSubmissions: Record<Phase, number>, setupMs: number): number | null {
  let total = setupMs;
  for (const { phase, setup } of planRuns(1, false)) {
    const run = latestRuns(trial.runs).find((r) => r.phase === phase && r.setup === setup);
    if (!run || run.batchMs === null) return null;
    const judging = (run.batchMs * fullSubmissions[phase]) / trial.submissionsPerRun[phase];
    total += (FULL_ROUNDS + 1) * (run.wallMs - run.batchMs + judging);
  }
  return total;
}

// --- Markdown ----------------------------------------------------------------------------------

const row = (cells: string[]) => `| ${cells.join(' | ')} |`;
const table = (headers: string[], rows: string[][]) => [row(headers), row(headers.map(() => '---')), ...rows.map(row)].join('\n');
const seconds = (ms: number | null) => (ms === null ? '-' : (ms / 1000).toFixed(1));
const percent = (change: number) => `${change > 0 ? '+' : ''}${(change * 100).toFixed(0)}%`;
const range = (values: number[], format: (v: number) => string) =>
  values.length ? `${format(Math.min(...values))} to ${format(Math.max(...values))}` : '-';
const sum = (values: number[] = []) => values.reduce((total, v) => total + v, 0);
const roundName = (round: number) => (round === 0 ? 'warm-up' : String(round));

function phaseSection(results: SmallResults, phase: Phase): string {
  const runs = latestRuns(results.runs).filter((run) => run.phase === phase && run.round > 0);
  const setups = SETUPS[phase];
  const medians = setups.map((setup) => {
    const all = runs.filter((run) => run.setup === setup);
    const times = all.filter(isClean).map((run) => run.batchMs!);
    const mid = median(times);
    return [
      SETUP_LABELS[setup],
      `${times.length} of ${results.rounds}`,
      seconds(mid),
      range(times, seconds),
      mid === null ? '-' : ((results.submissionsPerRun[phase] * 60_000) / mid).toFixed(1),
    ];
  });
  const pairs = (phase === 'main' ? [['A', 'B'], ['A', 'C'], ['B', 'C']] : [['A', 'B']]) as [SetupId, SetupId][];
  const compared = pairs.map(([from, to]) => ({ from, to, ...compareSetups(results, phase, from, to) }));
  const perRound = Array.from({ length: results.rounds }, (_, i) => i + 1).map((round) => [
    String(round),
    ...setups.map((setup) => {
      const run = runs.find((r) => r.round === round && r.setup === setup);
      if (!run) return 'not run';
      return run.error !== undefined ? 'failed' : `${seconds(run.batchMs)}${isClean(run) ? '' : ' (wrong verdicts)'}`;
    }),
    ...compared.map(({ changes }) => {
      const found = changes.find((c) => c.round === round);
      return found ? percent(found.change) : '-';
    }),
  ]);
  const phasePlan = planRuns(results.rounds, false).filter((planned) => planned.phase === phase);
  const unfinished = results.rounds < FULL_ROUNDS || pendingRuns(phasePlan, results.runs, false).length > 0;
  const claims = compared.map(({ from, to, changes, unusableRounds, verdict }) => {
    const values = changes.map((c) => c.change);
    const faster = values.filter((v) => v < 0).length;
    const counts = `${to} was faster than ${from} in ${faster} of ${results.rounds} rounds`;
    const size = values.length ? `; time change: median ${percent(median(values)!)}, range ${range(values, percent)}` : '';
    const unusable = unusableRounds.length ? `; unusable or missing rounds: ${unusableRounds.join(', ')}` : '';
    const heading = unfinished
      ? 'No claim yet'
      : { improvement: 'Improvement', regression: 'Regression', none: 'No improvement claimed' }[verdict];
    return `- **${heading}, ${to} vs ${from}:** ${counts}${size}${unusable}.`;
  });
  return [
    claims.join('\n'),
    '',
    table(['Setup', 'Clean runs', 'Median (s)', 'Range (s)', 'Verdicts/min at the median'], medians),
    '',
    table(['Round', ...setups.map((s) => `${s} (s)`), ...pairs.map(([from, to]) => `${to} vs ${from}`)], perRound),
  ].join('\n');
}

function problemsSection(results: SmallResults): string {
  const lines: string[] = [];
  const cells: string[][] = [];
  for (const phase of ['main', 'synthetic'] as const) {
    for (const setup of SETUPS[phase]) {
      const runs = results.runs.filter((run) => run.phase === phase && run.setup === setup);
      const all = runs.flatMap((run) => run.submissions);
      const count = (test: (s: JudgedSubmission) => boolean) => String(all.filter(test).length);
      cells.push([
        phase,
        setup,
        String(runs.length),
        String(runs.filter((run) => run.error !== undefined).length),
        String(all.length),
        count(isWrong),
        count((s) => s.verdict === 'CE'),
        count((s) => ['queued', 'running'].includes(s.verdict)),
        count((s) => s.attempts > 1),
      ]);
      for (const run of runs) {
        const where = `${phase} round ${roundName(run.round)}, ${setup}`;
        if (run.error !== undefined) lines.push(`- ${where}: **run failed**: ${run.error.split('\n')[0]}`);
        for (const s of run.submissions) {
          if (!isWrong(s) && s.attempts <= 1 && !s.jobError) continue;
          const detail = [
            isWrong(s) ? `**${s.verdict} instead of ${s.expected}**` : s.verdict,
            s.failedTestIndex === undefined ? '' : `test ${s.failedTestIndex + 1}`,
            s.compileError ? `"${s.compileError.split('\n')[0].slice(0, 120)}"` : '',
            s.attempts > 1 ? `${s.attempts} attempts` : '',
            s.jobError ? `job error: ${s.jobError.split('\n')[0].slice(0, 120)}` : '',
          ];
          lines.push(`- ${where}, submission ${s.n} (${s.slug}): ${detail.filter(Boolean).join(', ')}`);
        }
      }
    }
  }
  // No submitted program fails to compile, so every CE is a false one.
  const headers = ['Problem set', 'Setup', 'Runs', 'Failed runs', 'Submissions', 'Wrong verdicts', 'of which false CE', 'No verdict', 'Retried'];
  return [table(headers, cells), '', lines.length ? lines.join('\n') : 'Nothing to list.'].join('\n');
}

function stepsSection(results: SmallResults, phase: Phase, steps: [string, string][]): string {
  const columns = SETUPS[phase].map((setup) =>
    latestRuns(results.runs)
      .filter((run) => run.phase === phase && run.setup === setup && run.round > 0)
      .flatMap((run) => run.submissions)
      .filter((s) => s.expected === 'AC' && s.verdict === 'AC' && s.attempts === 1 && s.totalMs !== null),
  );
  const line = (label: string, pick: (s: JudgedSubmission) => number) => [
    label,
    ...columns.map((all) => (all.length ? median(all.map(pick))!.toFixed(0) : '-')),
  ];
  return table(
    ['Step (ms per submission)', ...SETUPS[phase].map((s, i) => `${s} (n=${columns[i].length})`)],
    [...steps.map(([step, label]) => line(label, (s) => sum(s.steps[step]))), line('**Total**', (s) => s.totalMs!)],
  );
}

export function renderSummary(results: SmallResults, steps: [string, string][]): string {
  const plan = planRuns(results.rounds, !results.trial);
  const done = plan.length - pendingRuns(plan, results.runs, false).length;
  const mb = (value: number) => value.toFixed(0);
  return [
    `# Small judge benchmark${results.trial ? ' (trial)' : ''}`,
    '',
    `${done < plan.length ? `**INCOMPLETE:** ${done} of ${plan.length} runs.` : `Complete: ${plan.length} runs.`}${results.trial ? ' A trial only checks the script and estimates its duration; it supports no conclusion.' : ''}`,
    '',
    `## ${results.submissionsPerRun.main} submissions (70% AC, 20% WA, 10% TLE)`,
    '',
    phaseSection(results, 'main'),
    '',
    '## Synthetic: 50-test problem',
    '',
    `Not a real problem of this repo: 50 tiny generated tests, ${results.submissionsPerRun.synthetic} correct submission(s) per run, made to show the cost per test. It says nothing about typical submissions.`,
    '',
    phaseSection(results, 'synthetic'),
    '',
    '## Wrong verdicts, false CEs and failed runs',
    '',
    'Every run, including warm-ups and failed attempts that were later repeated.',
    '',
    problemsSection(results),
    '',
    '## Step timings',
    '',
    'Medians over the correct submissions judged AC in the measured rounds. Each cell is its own median, so columns do not add up exactly.',
    '',
    stepsSection(results, 'main', steps),
    '',
    'Synthetic 50-test problem:',
    '',
    stepsSection(results, 'synthetic', steps),
    '',
    '## Every run',
    '',
    table(
      ['Started', 'Problem set', 'Round', 'Setup', 'Time (s)', 'Available memory (MB)', 'Lowest during run (MB)', 'Free memory (MB)', 'Swap used / total (MB)', 'Pages swapped', 'Load', 'Commit'],
      results.runs.map((run) => [
        run.startedAt,
        run.phase,
        roundName(run.round),
        run.setup,
        run.error !== undefined ? 'failed' : seconds(run.batchMs),
        mb(run.before.availableMemoryMb),
        mb(run.minAvailableMemoryMb),
        mb(run.before.freeMemoryMb),
        `${mb(run.before.swapUsedMb)} / ${mb(run.before.swapTotalMb)}`,
        String(run.swappedPages),
        run.before.load1.toFixed(2),
        run.headCommit.slice(0, 7),
      ]),
    ),
    '',
    '## Machine and versions',
    '',
    table(['', ''], Object.entries(results.environment).map(([key, value]) => [key, String(value)])),
    '',
    '## Method',
    '',
    '- All jobs of a run are queued before its worker starts. Time is from the first job start to the last saved verdict, so starting the worker is not included.',
    '- Every run starts a new worker with an empty Redis, no earlier submissions and an empty test-file cache.',
    `- A setup counts as faster or slower only if that holds in at least ${CLAIM_ROUNDS} of ${FULL_ROUNDS} rounds, comparing runs of the same round. If two setups were equally fast, one given setup would still pass this about 19% of the time by chance, so look at the size and range too.`,
    '- Rounds with a wrong verdict or a failed run in either setup are not used for that comparison, nor are those runs in the medians.',
    '- A is the old worker plus `scripts/bench/old-worker-timings.patch`, which only adds the step timing that B and C already have.',
    '- "Available memory" is what programs can still get, including reclaimable cache; at least 2 GB of it is required before each run.',
    '',
  ].join('\n');
}

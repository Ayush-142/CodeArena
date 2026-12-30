// Pure analysis for scripts/local-benchmark.ts: whether a run is valid, medians, and tables.
import type { LoadWindowResult, SubmissionOutcome } from './simulate-contest.js';

export type SetupId = 'A' | 'B' | 'C';

export interface BenchmarkRun {
  round: number;
  setup: SetupId;
  /** null if the run failed before producing a result. */
  verdictsPerMin: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  peakQueueDepth: number | null;
  drainSeconds: number | null;
  workerPeakMemoryMb: number | null;
  /** Lowest free memory seen on the host. Near zero means it was swapping, so timings are noise. */
  hostMinFreeMemoryMb: number;
  rateLimitHits: number;
  submissions: number;
  wrongVerdicts: number;
  /** RE for a solution that never crashes: setup A's known race. Not in wrongVerdicts for A. */
  falseRuntimeErrors: number;
  missingResults: number;
  starvedShare: number | null;
  /** Empty for a valid run. */
  invalidReasons: string[];
}

// More of the steady window than this without a waiting job means the worker was regularly idle.
const STARVED_THRESHOLD = 0.05;

export interface RunMemory {
  workerPeakMemoryMb: number | null;
  hostMinFreeMemoryMb: number;
}

/** A run that crashed. Kept in the report as an invalid run instead of ending the benchmark. */
export function failedRun(round: number, setup: SetupId, reason: string, memory: RunMemory): BenchmarkRun {
  return {
    round,
    setup,
    verdictsPerMin: null,
    p50Ms: null,
    p95Ms: null,
    peakQueueDepth: null,
    drainSeconds: null,
    ...memory,
    rateLimitHits: 0,
    submissions: 0,
    wrongVerdicts: 0,
    falseRuntimeErrors: 0,
    missingResults: 0,
    starvedShare: null,
    invalidReasons: [`run failed: ${reason}`],
  };
}

export function analyseRun(round: number, setup: SetupId, result: LoadWindowResult, memory: RunMemory): BenchmarkRun {
  const missing = (o: SubmissionOutcome) => o.verdict === null;
  const mismatched = result.outcomes.filter((o) => !missing(o) && o.verdict !== o.kind.toUpperCase());
  const falseRuntimeErrors = mismatched.filter((o) => o.verdict === 'RE').length;
  // The race was fixed on the branch, so an RE there is an ordinary wrong verdict.
  const wrongVerdicts = mismatched.length - (setup === 'A' ? falseRuntimeErrors : 0);
  const missingResults = result.outcomes.filter(missing).length;

  const invalidReasons: string[] = [];
  if (result.rateLimitHits > 0) invalidReasons.push(`${result.rateLimitHits} x 429`);
  if (wrongVerdicts > 0) invalidReasons.push(`${wrongVerdicts} wrong verdict(s)`);
  if (missingResults > 0) invalidReasons.push(`${missingResults} missing result(s)`);
  if (result.outcomes.length === 0) invalidReasons.push('no submissions');
  if (!result.drainedWithinDeadline) invalidReasons.push('queue did not drain');

  return {
    round,
    setup,
    verdictsPerMin: result.throughputPerMin,
    p50Ms: result.judgeP50Ms,
    p95Ms: result.judgeP95Ms,
    peakQueueDepth: result.peakQueueDepth,
    drainSeconds: result.drainTimeSeconds,
    ...memory,
    rateLimitHits: result.rateLimitHits,
    submissions: result.outcomes.length,
    wrongVerdicts,
    falseRuntimeErrors,
    missingResults,
    starvedShare: result.starvedShare,
    invalidReasons,
  };
}

export function median(values: (number | null)[]): number | null {
  const sorted = values.filter((v): v is number => v !== null).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function botsWereTheLimit(run: BenchmarkRun): boolean {
  return run.starvedShare !== null && run.starvedShare > STARVED_THRESHOLD;
}

const num = (value: number | null, digits = 1) => (value === null ? 'n/a' : value.toFixed(digits));
const seconds = (ms: number | null) => num(ms === null ? null : ms / 1000);
const row = (cells: string[]) => `| ${cells.join(' | ')} |`;

function metricCells(m: Pick<BenchmarkRun, 'verdictsPerMin' | 'p50Ms' | 'p95Ms' | 'peakQueueDepth' | 'drainSeconds' | 'workerPeakMemoryMb'>) {
  return [
    num(m.verdictsPerMin),
    seconds(m.p50Ms),
    seconds(m.p95Ms),
    num(m.peakQueueDepth, 0),
    num(m.drainSeconds),
    num(m.workerPeakMemoryMb, 0),
  ];
}
const METRIC_HEADERS = ['Verdicts/min', 'p50 (s)', 'p95 (s)', 'Peak queue', 'Drain (s)', 'Worker peak (MB)'];

export function runsTable(runs: BenchmarkRun[]): string {
  const headers = ['Round', 'Setup', ...METRIC_HEADERS, '429s', 'Wrong', 'False RE', 'Missing', 'No job waiting', 'Host min free (MB)', 'Valid'];
  return [
    row(headers),
    row(headers.map(() => '---')),
    ...runs.map((r) =>
      row([
        String(r.round),
        r.setup,
        ...metricCells(r),
        String(r.rateLimitHits),
        String(r.wrongVerdicts),
        String(r.falseRuntimeErrors),
        String(r.missingResults),
        r.starvedShare === null ? 'n/a' : `${Math.round(r.starvedShare * 100)}%`,
        num(r.hostMinFreeMemoryMb, 0),
        r.invalidReasons.length === 0 ? 'yes' : `**INVALID**: ${r.invalidReasons.join(', ')}`,
      ]),
    ),
  ].join('\n');
}

/** Medians of the valid runs only. Invalid ones stay visible in the count and in runsTable. */
export function medianTable(runs: BenchmarkRun[], setups: Record<SetupId, string>): string {
  const headers = ['Setup', ...METRIC_HEADERS, 'False RE (total)', 'Valid runs'];
  const lines = [row(headers), row(headers.map(() => '---'))];
  for (const id of ['A', 'B', 'C'] as const) {
    const all = runs.filter((r) => r.setup === id);
    if (all.length === 0) continue;
    const valid = all.filter((r) => r.invalidReasons.length === 0);
    const of = (key: 'p50Ms' | 'p95Ms' | 'peakQueueDepth' | 'drainSeconds' | 'workerPeakMemoryMb') => median(valid.map((r) => r[key]));
    const metrics = valid.length
      ? metricCells({
          verdictsPerMin: median(valid.map((r) => r.verdictsPerMin)),
          p50Ms: of('p50Ms'),
          p95Ms: of('p95Ms'),
          peakQueueDepth: of('peakQueueDepth'),
          drainSeconds: of('drainSeconds'),
          workerPeakMemoryMb: of('workerPeakMemoryMb'),
        })
      : METRIC_HEADERS.map(() => 'n/a');
    const falseRe = all.reduce((sum, r) => sum + r.falseRuntimeErrors, 0);
    lines.push(row([`${id}: ${setups[id]}`, ...metrics, String(falseRe), `${valid.length} of ${all.length}`]));
  }
  return lines.join('\n');
}

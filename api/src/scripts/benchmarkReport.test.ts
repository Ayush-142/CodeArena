import { describe, expect, it } from 'vitest';
import { analyseRun, botsWereTheLimit, median, medianTable, runsTable } from './benchmarkReport.js';
import type { LoadWindowResult, SubmissionOutcome } from './simulate-contest.js';

const outcome = (kind: SubmissionOutcome['kind'], verdict: string | null): SubmissionOutcome => ({
  slug: 'p',
  kind,
  verdict,
  latencyMs: verdict ? 1000 : null,
});
const good = [outcome('ac', 'AC'), outcome('wa', 'WA'), outcome('tle', 'TLE')];
const result = (overrides: Partial<LoadWindowResult> = {}) =>
  ({
    throughputPerMin: 20,
    judgeP50Ms: 1000,
    judgeP95Ms: 2000,
    peakQueueDepth: 45,
    drainTimeSeconds: 10,
    drainedWithinDeadline: true,
    rateLimitHits: 0,
    starvedShare: 0,
    outcomes: good,
    ...overrides,
  }) as LoadWindowResult;

describe('analyseRun', () => {
  it('accepts a run whose every verdict matches the kind submitted', () => {
    expect(analyseRun(1, 'B', result(), 100)).toMatchObject({ submissions: 3, wrongVerdicts: 0, invalidReasons: [] });
  });

  it('counts false REs apart, without invalidating the run, for setup A only', () => {
    const outcomes = [...good, outcome('ac', 'RE'), outcome('tle', 'RE')];
    expect(analyseRun(1, 'A', result({ outcomes }), null)).toMatchObject({
      falseRuntimeErrors: 2,
      wrongVerdicts: 0,
      invalidReasons: [],
    });
    expect(analyseRun(1, 'B', result({ outcomes }), null)).toMatchObject({ falseRuntimeErrors: 2, wrongVerdicts: 2 });
    expect(analyseRun(1, 'B', result({ outcomes }), null).invalidReasons).toEqual(['2 wrong verdict(s)']);
  });

  it('still counts other wrong verdicts against setup A', () => {
    const run = analyseRun(1, 'A', result({ outcomes: [outcome('ac', 'WA')] }), null);
    expect(run.invalidReasons).toEqual(['1 wrong verdict(s)']);
  });

  it('invalidates runs with 429s, missing results, or an undrained queue', () => {
    const bad = result({ rateLimitHits: 2, outcomes: [...good, outcome('ac', null)], drainedWithinDeadline: false });
    expect(analyseRun(1, 'C', bad, null).invalidReasons).toEqual(['2 x 429', '1 missing result(s)', 'queue did not drain']);
    expect(analyseRun(1, 'C', result({ outcomes: [] }), null).invalidReasons).toEqual(['no submissions']);
  });
});

describe('tables', () => {
  it('computes medians from valid runs but keeps showing invalid ones', () => {
    const runs = [
      analyseRun(1, 'B', result({ throughputPerMin: 10 }), null),
      analyseRun(2, 'B', result({ throughputPerMin: 30 }), null),
      analyseRun(3, 'B', result({ throughputPerMin: 999, rateLimitHits: 1 }), null),
    ];
    const medians = medianTable(runs, { A: 'a', B: 'b', C: 'c' });
    expect(medians).toContain('| B: b | 20.0 |');
    expect(medians).toContain('2 of 3');
    expect(runsTable(runs)).toContain('999.0');
    expect(runsTable(runs)).toContain('INVALID');
  });

  it('median ignores missing values', () => {
    expect(median([3, null, 1, 2])).toBe(2);
    expect(median([null])).toBeNull();
  });
});

describe('botsWereTheLimit', () => {
  it('is true only when the worker regularly had nothing waiting', () => {
    expect(botsWereTheLimit(analyseRun(1, 'C', result({ starvedShare: 0.4 }), null))).toBe(true);
    expect(botsWereTheLimit(analyseRun(1, 'C', result({ starvedShare: 0.01 }), null))).toBe(false);
  });
});

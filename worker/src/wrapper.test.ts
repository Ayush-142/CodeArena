import { describe, it, expect } from 'vitest';
import { classifyRun, isReusable, keepAliveSeconds, parseWrapperReport, runPhase, type WrapperReport } from './wrapper.js';

const CLEAN: WrapperReport = { exitCode: 0, elapsedNs: 1_500_000, leftoverProcs: 0, leftoverFiles: 0, oomKills: 0 };
const run = (overrides: Partial<Parameters<typeof classifyRun>[0]> = {}) =>
  classifyRun({ report: CLEAN, wrapperExitCode: 0, oomKilled: false, stdout: 'out', timeLimitMs: 1000, ...overrides });

describe('parseWrapperReport', () => {
  it('parses a well-formed report', () => {
    expect(parseWrapperReport('judge-start\njudge-report exit=139 elapsed_ns=1234000 procs=2 files=1 oom=0\n')).toEqual({
      exitCode: 139,
      elapsedNs: 1_234_000,
      leftoverProcs: 2,
      leftoverFiles: 1,
      oomKills: 0,
    });
  });

  it('accepts zero elapsed time and an unknown OOM count', () => {
    expect(parseWrapperReport('judge-start\njudge-report exit=0 elapsed_ns=0000 procs=0 files=0 oom=-1\n')).toMatchObject({
      elapsedNs: 0,
      oomKills: -1,
    });
  });

  it.each([
    ['empty', ''],
    ['truncated', 'judge-start\njudge-report exit=0 elapsed_ns=12'],
    ['start only', 'judge-start\n'],
    ['no start line', 'judge-report exit=0 elapsed_ns=1 procs=0 files=0 oom=0\n'],
    ['missing trailing newline', 'judge-start\njudge-report exit=0 elapsed_ns=1 procs=0 files=0 oom=0'],
    ['empty field', 'judge-start\njudge-report exit= elapsed_ns=1 procs=0 files=0 oom=0\n'],
    ['negative elapsed', 'judge-start\njudge-report exit=0 elapsed_ns=-5 procs=0 files=0 oom=0\n'],
    ['negative leftovers', 'judge-start\njudge-report exit=0 elapsed_ns=1 procs=-1 files=0 oom=0\n'],
    ['out-of-range exit code', 'judge-start\njudge-report exit=999 elapsed_ns=1 procs=0 files=0 oom=0\n'],
    ['leading noise', 'bash: warning\njudge-start\njudge-report exit=0 elapsed_ns=1 procs=0 files=0 oom=0\n'],
    ['two reports', 'judge-start\n' + 'judge-report exit=0 elapsed_ns=1 procs=0 files=0 oom=0\n'.repeat(2)],
  ])('rejects a malformed report: %s', (_name, stderr) => {
    expect(parseWrapperReport(stderr)).toBeNull();
  });
});

describe('runPhase', () => {
  it('follows the start line and the report', () => {
    expect(runPhase('')).toBe('launching');
    expect(runPhase('judge-st')).toBe('launching');
    expect(runPhase('judge-start\n')).toBe('program');
    expect(runPhase('judge-start\njudge-rep')).toBe('program');
    expect(runPhase('judge-start\njudge-report exit=0 elapsed_ns=1 procs=0 files=0 oom=0\n')).toBe('finishing');
  });
});

describe('classifyRun', () => {
  it('reports program time, rounded up to whole ms', () => {
    expect(run()).toEqual({ kind: 'exited', exitCode: 0, stdout: 'out', execTimeMs: 2 });
  });

  it('applies the time limit to the reported elapsed time, exclusively', () => {
    expect(run({ report: { ...CLEAN, elapsedNs: 1_000_000_000 } }).kind).toBe('exited');
    expect(run({ report: { ...CLEAN, elapsedNs: 1_000_001_000 } }).kind).toBe('timeout');
  });

  it('prefers timeout over OOM, and OOM over a non-zero exit', () => {
    const slow = { ...CLEAN, exitCode: 137, elapsedNs: 2e9 };
    expect(run({ report: slow, oomKilled: true }).kind).toBe('timeout');
    expect(run({ report: { ...CLEAN, exitCode: 137 }, oomKilled: true }).kind).toBe('oom');
  });

  it('never passes a run with no report, even if the wrapper exited 0', () => {
    expect(run({ report: null })).toEqual({ kind: 'exited', exitCode: -1, stdout: 'out' });
    expect(run({ report: null, wrapperExitCode: 137 })).toMatchObject({ exitCode: 137 });
    expect(run({ report: null, oomKilled: true })).toEqual({ kind: 'oom' });
  });
});

describe('isReusable', () => {
  it('allows reuse only after a completely clean run', () => {
    expect(isReusable(run(), CLEAN)).toBe(true);
    expect(isReusable(run({ report: null }), null)).toBe(false);
    expect(isReusable(run({ oomKilled: true }), CLEAN)).toBe(false);
    for (const dirty of [{ exitCode: 1 }, { leftoverProcs: 1 }, { leftoverFiles: 1 }, { elapsedNs: 2e9 }]) {
      const report = { ...CLEAN, ...dirty };
      expect(isReusable(run({ report }), report)).toBe(false);
    }
  });
});

describe('keepAliveSeconds', () => {
  it('outlasts every test running to its backstop kill', () => {
    expect(keepAliveSeconds(50, 2000, 500)).toBeGreaterThan((50 * 2500) / 1000);
    expect(keepAliveSeconds(0, 1000, 500)).toBeGreaterThan(0);
  });
});

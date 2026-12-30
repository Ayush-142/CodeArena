import { describe, it, expect } from 'vitest';
import {
  InfrastructureError,
  assertCgroupV2,
  classifyRun,
  cpuKillSeconds,
  isReusable,
  keepAliveSeconds,
  parseWrapperReport,
  runPhase,
  type WrapperReport,
} from './wrapper.js';

const CLEAN: WrapperReport = { exitCode: 0, cpuNs: 1_500_000, wallNs: 9_000_000, leftoverProcs: 0, leftoverFiles: 0, oomKills: 0 };
const run = (overrides: Partial<Parameters<typeof classifyRun>[0]> = {}) =>
  classifyRun({
    report: CLEAN,
    stderr: 'judge-start\n',
    wrapperExitCode: 0,
    oomKilled: false,
    containerRunning: true,
    stdout: 'out',
    timeLimitMs: 1000,
    wallLimitMs: 5000,
    ...overrides,
  });

describe('parseWrapperReport', () => {
  it('parses a well-formed report', () => {
    expect(parseWrapperReport('judge-start\njudge-report exit=139 cpu_ns=1234000 wall_ns=5678000 procs=2 files=1 oom=0\n')).toEqual({
      exitCode: 139,
      cpuNs: 1_234_000,
      wallNs: 5_678_000,
      leftoverProcs: 2,
      leftoverFiles: 1,
      oomKills: 0,
    });
  });

  it('accepts zero times, and keeps unreadable counters apart from zero', () => {
    expect(parseWrapperReport('judge-start\njudge-report exit=0 cpu_ns=-1 wall_ns=0000 procs=0 files=0 oom=-1\n')).toMatchObject({
      cpuNs: null,
      wallNs: 0,
      oomKills: -1,
    });
  });

  it.each([
    ['empty', ''],
    ['truncated', 'judge-start\njudge-report exit=0 cpu_ns=1 wall_ns=12'],
    ['start only', 'judge-start\n'],
    ['no start line', 'judge-report exit=0 cpu_ns=1 wall_ns=1 procs=0 files=0 oom=0\n'],
    ['missing trailing newline', 'judge-start\njudge-report exit=0 cpu_ns=1 wall_ns=1 procs=0 files=0 oom=0'],
    ['empty field', 'judge-start\njudge-report exit= cpu_ns=1 wall_ns=1 procs=0 files=0 oom=0\n'],
    ['negative wall time', 'judge-start\njudge-report exit=0 cpu_ns=1 wall_ns=-5 procs=0 files=0 oom=0\n'],
    ['negative leftovers', 'judge-start\njudge-report exit=0 cpu_ns=1 wall_ns=1 procs=-1 files=0 oom=0\n'],
    ['out-of-range exit code', 'judge-start\njudge-report exit=999 cpu_ns=1 wall_ns=1 procs=0 files=0 oom=0\n'],
    ['leading noise', 'bash: warning\njudge-start\njudge-report exit=0 cpu_ns=1 wall_ns=1 procs=0 files=0 oom=0\n'],
    ['two reports', 'judge-start\n' + 'judge-report exit=0 cpu_ns=1 wall_ns=1 procs=0 files=0 oom=0\n'.repeat(2)],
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
    expect(runPhase('some error\n')).toBe('launching');
    expect(runPhase('judge-start\njudge-report exit=0 cpu_ns=1 wall_ns=1 procs=0 files=0 oom=0\n')).toBe('finishing');
  });
});

describe('classifyRun', () => {
  it('reports CPU time, not wall-clock time, rounded up to whole ms', () => {
    expect(run()).toEqual({ kind: 'exited', exitCode: 0, stdout: 'out', execTimeMs: 2 });
  });

  it('applies the time limit to CPU time, exclusively', () => {
    expect(run({ report: { ...CLEAN, cpuNs: 1_000_000_000, wallNs: 4.9e9 } }).kind).toBe('exited');
    expect(run({ report: { ...CLEAN, cpuNs: 1_000_001_000 } }).kind).toBe('timeout');
  });

  it('gives a program that slept until the backstop TLE, with the CPU time it used', () => {
    const slept = { ...CLEAN, exitCode: 137, wallNs: 5.001e9 };
    expect(run({ report: slept })).toEqual({ kind: 'timeout', execTimeMs: 2 });
  });

  it('prefers timeout over OOM, and OOM over the backstop and a non-zero exit', () => {
    const killed = { ...CLEAN, exitCode: 137 };
    expect(run({ report: { ...killed, cpuNs: 2e9 }, oomKilled: true }).kind).toBe('timeout');
    expect(run({ report: { ...killed, wallNs: 6e9 }, oomKilled: true }).kind).toBe('oom');
    expect(run({ report: killed, oomKilled: true }).kind).toBe('oom');
  });

  it('gives no verdict when the CPU usage is unknown', () => {
    expect(() => run({ report: { ...CLEAN, cpuNs: null } })).toThrow(InfrastructureError);
  });

  it('gives a started program with no report MLE or RE, never a pass', () => {
    expect(run({ report: null })).toEqual({ kind: 'exited', exitCode: -1, stdout: 'out' });
    expect(run({ report: null, wrapperExitCode: 137 })).toMatchObject({ exitCode: 137 });
    expect(run({ report: null, oomKilled: true, containerRunning: false })).toEqual({ kind: 'oom' });
  });

  it('gives no verdict when the program never started or the container was stopped', () => {
    expect(() => run({ report: null, stderr: '', wrapperExitCode: 126 })).toThrow('never started');
    expect(() => run({ report: null, stderr: 'cannot read the CPU usage\n' })).toThrow('cannot read the CPU usage');
    expect(() => run({ report: null, containerRunning: false })).toThrow(InfrastructureError);
  });
});

describe('isReusable', () => {
  it('allows reuse only after a completely clean run', () => {
    expect(isReusable(run(), CLEAN)).toBe(true);
    expect(isReusable(run({ report: null }), null)).toBe(false);
    expect(isReusable(run({ oomKilled: true }), CLEAN)).toBe(false);
    for (const dirty of [{ exitCode: 1 }, { leftoverProcs: 1 }, { leftoverFiles: 1 }, { cpuNs: 2e9 }, { wallNs: 5e9 }]) {
      const report = { ...CLEAN, ...dirty };
      expect(isReusable(run({ report }), report)).toBe(false);
    }
  });
});

describe('keepAliveSeconds', () => {
  it('outlasts every test running to its wall-clock limit', () => {
    expect(keepAliveSeconds(50, 8000)).toBeGreaterThan((50 * 8000) / 1000);
    expect(keepAliveSeconds(0, 5000)).toBeGreaterThan(0);
  });
});

describe('cpuKillSeconds', () => {
  it('is the first whole second comfortably above the limit', () => {
    expect([500, 750, 751, 1000, 1500, 1999, 2000].map(cpuKillSeconds)).toEqual([1, 1, 2, 2, 2, 3, 3]);
  });
});

describe('assertCgroupV2', () => {
  it('accepts only a daemon that reports version 2', () => {
    expect(() => assertCgroupV2('2')).not.toThrow();
    expect(() => assertCgroupV2('1')).toThrow('reports cgroup version 1');
    expect(() => assertCgroupV2(undefined)).toThrow('unknown');
  });
});

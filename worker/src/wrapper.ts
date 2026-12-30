// The in-container half of a test run: the root-owned bash wrapper that launches the submitted
// program, and the pure logic that turns its report into a RunResult. No Docker or env access
// here, so all of it is unit-testable without infrastructure (see wrapper.test.ts).

/** The judge itself failed, so there is no verdict to give: the job throws and BullMQ retries it. */
export class InfrastructureError extends Error {}

/** `version` is what Docker reports: '1', '2', or nothing for a daemon too old to say. */
export function assertCgroupV2(version: string | undefined): void {
  if (version === '2') return;
  throw new Error(
    `the judge needs Docker on a cgroup v2 host to measure CPU time, but it reports cgroup version ${version || 'unknown'}`,
  );
}

/** execTimeMs is always CPU time: that of all the program's processes and threads together. */
export type RunResult =
  | { kind: 'timeout'; execTimeMs: number }
  | { kind: 'oom'; execTimeMs?: number }
  /** Killed for printing more than MAX_STDOUT_BYTES; stdout holds what was kept. */
  | { kind: 'output-limit'; stdout: string; execTimeMs?: undefined }
  | { kind: 'exited'; exitCode: number; stdout: string; execTimeMs?: number };

export interface WrapperReport {
  exitCode: number;
  /** CPU time used during this run, or null if the container's cgroup counter wasn't readable. */
  cpuNs: number | null;
  wallNs: number;
  leftoverProcs: number;
  leftoverFiles: number;
  /** OOM kills during this run, or -1 if the container's cgroup counters weren't readable. */
  oomKills: number;
}

/**
 * RLIMIT_CPU for the program, in the whole seconds it takes. The kernel can enforce it when the
 * cgroup counter is still slightly below it (1.988 s measured for 2 s), so without the margin a
 * busy loop could be killed while its measured time is within the limit, and get RE, not TLE.
 */
const CPU_KILL_MARGIN_MS = 250;
export function cpuKillSeconds(timeLimitMs: number): number {
  return Math.ceil((timeLimitMs + CPU_KILL_MARGIN_MS) / 1000);
}

// Runs as root; the program runs as uid/gid 1000, so it can't signal the wrapper or `timeout`, open
// their file descriptors through /proc, or modify the root-owned a.out/input.txt in sticky /tmp.
//
// - The report goes to the exec's real stderr, kept on fd 3 and closed for the program, whose
//   own stderr is /dev/null. The program therefore has no way to forge a report.
// - CPU time comes from the container's cgroup, which counts every process and thread, also ones
//   that have exited or left the process tree. Docker mounts it read-only, and the wrapper takes
//   the difference over the run, so earlier tests in the same container don't count.
// - `ulimit -t` stops a busy process soon after its CPU limit. It is per process, so several
//   processes sharing the work, or a program that sleeps, run until `timeout` ends them. Both only
//   stop the program: the verdict is decided from the report.
// - `judge-start` is sent just before launch, so the worker can tell a program that never started
//   from one that did.
// - The exec's stdout pipe is handed to uid 1000 so programs that open /dev/stdout by path
//   still work, as they did when submissions ran as root.
// - Everything after the program exits uses bash builtins only: a fork bomb can leave the
//   container at its pids limit, where forking even `find` would fail.
// - Any process other than PID 1 (the keep-alive) and the wrapper is a leftover, zombies
//   included. Survivors are killed so they can't hold the output stream open; `kill -1` spares
//   PID 1 and the caller. The container is discarded afterwards regardless.
// - The directories below are the image's only world-writable ones, so any leftover file has a
//   top-level entry in one of them. System V IPC objects outlive their creator too.
const PROGRAM_UID = 1000;
export const CPU_STAT_PATH = '/sys/fs/cgroup/cpu.stat';

export function wrapperScript(timeLimitMs: number, wallLimitMs: number, cpuStatPath = CPU_STAT_PATH): string {
  return [
    'exec 3>&2 2>/dev/null',
    'shopt -s nullglob dotglob',
    'oom_kills() { REPLY=-1; local k v; while read -r k v; do [[ $k == oom_kill ]] && REPLY=$v; done </sys/fs/cgroup/memory.events; }',
    `cpu_us() { REPLY=-1; local k v; while read -r k v; do [[ $k == usage_usec ]] && REPLY=$v; done <${cpuStatPath}; }`,
    `chown ${PROGRAM_UID}:${PROGRAM_UID} /proc/self/fd/1`,
    'oom_kills; oom_before=$REPLY',
    'cpu_us; cpu_before=$REPLY',
    "(( cpu_before < 0 )) && { echo 'cannot read the CPU usage of the container' >&3; exit 1; }",
    'echo judge-start >&3',
    'start=${EPOCHREALTIME//[.,]/}',
    `( ulimit -t ${cpuKillSeconds(timeLimitMs)}; exec timeout --foreground -s KILL ${wallLimitMs / 1000} setpriv --reuid=${PROGRAM_UID} --regid=${PROGRAM_UID} --clear-groups --no-new-privs /tmp/a.out ) </tmp/input.txt 3>&-`,
    'code=$?',
    'wall=$(( ${EPOCHREALTIME//[.,]/} - start )); (( wall < 0 )) && wall=0',
    'procs=0',
    'for p in /proc/[0-9]*; do [[ $p == /proc/1 || $p == /proc/$$ ]] || (( procs++ )); done',
    '(( procs > 0 )) && kill -9 -1',
    'cpu_us; cpu=-1; (( REPLY >= cpu_before )) && cpu=$(( (REPLY - cpu_before) * 1000 ))',
    'files=0',
    'for f in /tmp/* /var/tmp/* /dev/shm/* /dev/mqueue/* /run/lock/*; do',
    '  [[ $f == /tmp/a.out || $f == /tmp/input.txt ]] || (( files++ ))',
    'done',
    'for t in shm sem msg; do',
    '  header=1; while read -r _; do (( header )) && header=0 || (( files++ )); done </proc/sysvipc/$t',
    'done',
    'oom_kills; (( REPLY >= 0 )) && REPLY=$(( REPLY - oom_before ))',
    `printf 'judge-report exit=%d cpu_ns=%d wall_ns=%d procs=%d files=%d oom=%d\\n' "$code" "$cpu" "\${wall}000" "$procs" "$files" "$REPLY" >&3`,
  ].join('\n');
}

const REPORT_PATTERN =
  /^judge-start\njudge-report exit=(\d{1,3}) cpu_ns=(-1|\d{1,15}) wall_ns=(\d{1,15}) procs=(\d{1,9}) files=(\d{1,9}) oom=(-1|\d{1,9})\n$/;

/** Strict: the wrapper's stderr must be exactly the start line and one valid report, else null. */
export function parseWrapperReport(stderr: string): WrapperReport | null {
  const match = REPORT_PATTERN.exec(stderr);
  if (!match) return null;
  const [exitCode, cpuNs, wallNs, leftoverProcs, leftoverFiles, oomKills] = match.slice(1).map(Number);
  if (exitCode > 255) return null;
  return { exitCode, cpuNs: cpuNs < 0 ? null : cpuNs, wallNs, leftoverProcs, leftoverFiles, oomKills };
}

export type RunPhase = 'launching' | 'program' | 'finishing';

/** Where a run has got to, judging by how much of its stderr has arrived. */
export function runPhase(stderr: string): RunPhase {
  if (!stderr.startsWith('judge-start\n')) return 'launching';
  return stderr.split('\n').length === 2 ? 'program' : 'finishing';
}

export interface FinishedRun {
  report: WrapperReport | null;
  /** Everything the wrapper wrote to stderr. */
  stderr: string;
  /** Exit code of the wrapper's exec, not of the program. */
  wrapperExitCode: number;
  oomKilled: boolean;
  /** False if the container stopped by itself. Only consulted when there is no report. */
  containerRunning: boolean;
  stdout: string;
  timeLimitMs: number;
  wallLimitMs: number;
}

/** Throws an InfrastructureError when the run says nothing about the submitted program. */
export function classifyRun(run: FinishedRun): RunResult {
  const { report, stdout } = run;
  if (!report) {
    if (runPhase(run.stderr) === 'launching') {
      throw new InfrastructureError(
        `the program was never started (wrapper exit code ${run.wrapperExitCode}): ${run.stderr.trim() || 'no output'}`,
      );
    }
    // The program did start, and something it did ended the wrapper early. Retrying would only
    // repeat that. Never a pass: without a report there is no trustworthy exit code. The wrapper's
    // own exit code is only informative when non-zero (e.g. 137 if the wrapper itself was killed).
    if (run.oomKilled) return { kind: 'oom' };
    if (!run.containerRunning) throw new InfrastructureError('the container stopped during a test run');
    return { kind: 'exited', exitCode: run.wrapperExitCode || -1, stdout };
  }

  if (report.cpuNs === null) throw new InfrastructureError('could not read the CPU usage of a test run');
  const execTimeMs = Math.ceil(report.cpuNs / 1e6);
  if (report.cpuNs > run.timeLimitMs * 1e6) return { kind: 'timeout', execTimeMs };
  if (run.oomKilled) return { kind: 'oom', execTimeMs };
  if (report.wallNs >= run.wallLimitMs * 1e6) return { kind: 'timeout', execTimeMs };
  return { kind: 'exited', exitCode: report.exitCode, stdout, execTimeMs };
}

/** A container may serve another test only if this run left no trace in it. */
export function isReusable(result: RunResult, report: WrapperReport | null): boolean {
  return (
    result.kind === 'exited' &&
    result.exitCode === 0 &&
    report !== null &&
    report.leftoverProcs === 0 &&
    report.leftoverFiles === 0
  );
}

// Generous per-test allowance for everything that isn't program time: fetching the test file,
// copying input in, starting the exec, draining output.
const KEEP_ALIVE_OVERHEAD_PER_TEST_MS = 3_000;
const KEEP_ALIVE_MARGIN_SECONDS = 60;

/** Lifetime of a run container's keep-alive: every test at its wall-clock limit, plus slack. */
export function keepAliveSeconds(testCount: number, wallLimitMs: number): number {
  const perTestMs = wallLimitMs + KEEP_ALIVE_OVERHEAD_PER_TEST_MS;
  return Math.ceil((testCount * perTestMs) / 1000) + KEEP_ALIVE_MARGIN_SECONDS;
}

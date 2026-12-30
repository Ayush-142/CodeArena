// The in-container half of a test run: the root-owned bash wrapper that launches the submitted
// program, and the pure logic that turns its report into a RunResult. No Docker or env access
// here, so all of it is unit-testable without infrastructure (see wrapper.test.ts).

export type RunResult =
  | { kind: 'timeout'; execTimeMs: number }
  | { kind: 'oom'; execTimeMs?: number }
  /** Killed for printing more than MAX_STDOUT_BYTES; stdout holds what was kept. */
  | { kind: 'output-limit'; stdout: string; execTimeMs?: undefined }
  | { kind: 'exited'; exitCode: number; stdout: string; execTimeMs?: number };

export interface WrapperReport {
  exitCode: number;
  elapsedNs: number;
  leftoverProcs: number;
  leftoverFiles: number;
  /** OOM kills during this run, or -1 if the container's cgroup counters weren't readable. */
  oomKills: number;
}

// Runs as root; the program runs as uid/gid 1000, so it can't signal the wrapper, open its file
// descriptors through /proc, or modify the root-owned a.out/input.txt in sticky /tmp.
//
// - The report goes to the exec's real stderr, kept on fd 3 and closed for the program, whose
//   own stderr is /dev/null. The program therefore has no way to forge a report.
// - `judge-start` is sent just before launch so the worker's kill timer covers the program and
//   not however long Docker took to start the exec (seconds, on an overloaded host).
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
export const WRAPPER_SCRIPT = [
  'exec 3>&2 2>/dev/null',
  'shopt -s nullglob dotglob',
  'oom_kills() { REPLY=-1; local k v; while read -r k v; do [[ $k == oom_kill ]] && REPLY=$v; done </sys/fs/cgroup/memory.events; }',
  `chown ${PROGRAM_UID}:${PROGRAM_UID} /proc/self/fd/1`,
  'oom_kills; oom_before=$REPLY',
  'echo judge-start >&3',
  'start=${EPOCHREALTIME//[.,]/}',
  `setpriv --reuid=${PROGRAM_UID} --regid=${PROGRAM_UID} --clear-groups --no-new-privs /tmp/a.out </tmp/input.txt 3>&-`,
  'code=$?',
  'elapsed=$(( ${EPOCHREALTIME//[.,]/} - start )); (( elapsed < 0 )) && elapsed=0',
  'procs=0',
  'for p in /proc/[0-9]*; do [[ $p == /proc/1 || $p == /proc/$$ ]] || (( procs++ )); done',
  '(( procs > 0 )) && kill -9 -1',
  'files=0',
  'for f in /tmp/* /var/tmp/* /dev/shm/* /dev/mqueue/* /run/lock/*; do',
  '  [[ $f == /tmp/a.out || $f == /tmp/input.txt ]] || (( files++ ))',
  'done',
  'for t in shm sem msg; do',
  '  header=1; while read -r _; do (( header )) && header=0 || (( files++ )); done </proc/sysvipc/$t',
  'done',
  'oom_kills; (( REPLY >= 0 )) && REPLY=$(( REPLY - oom_before ))',
  `printf 'judge-report exit=%d elapsed_ns=%d procs=%d files=%d oom=%d\\n' "$code" "\${elapsed}000" "$procs" "$files" "$REPLY" >&3`,
].join('\n');

const REPORT_PATTERN =
  /^judge-start\njudge-report exit=(\d{1,3}) elapsed_ns=(\d{1,15}) procs=(\d{1,9}) files=(\d{1,9}) oom=(-1|\d{1,9})\n$/;

/** Strict: the wrapper's stderr must be exactly the start line and one valid report, else null. */
export function parseWrapperReport(stderr: string): WrapperReport | null {
  const match = REPORT_PATTERN.exec(stderr);
  if (!match) return null;
  const [exitCode, elapsedNs, leftoverProcs, leftoverFiles, oomKills] = match.slice(1).map(Number);
  if (exitCode > 255) return null;
  return { exitCode, elapsedNs, leftoverProcs, leftoverFiles, oomKills };
}

export type RunPhase = 'launching' | 'program' | 'finishing';

/** Where a run has got to, judging by how much of its stderr has arrived. */
export function runPhase(stderr: string): RunPhase {
  const lines = stderr.split('\n').length - 1;
  return lines === 0 ? 'launching' : lines === 1 ? 'program' : 'finishing';
}

export interface FinishedRun {
  report: WrapperReport | null;
  /** Exit code of the wrapper's exec, not of the program. */
  wrapperExitCode: number;
  oomKilled: boolean;
  stdout: string;
  timeLimitMs: number;
}

export function classifyRun(run: FinishedRun): RunResult {
  const { report, stdout } = run;
  if (!report) {
    // Never a pass: without a report there is no trustworthy exit code. The wrapper's own exit
    // code is only informative when non-zero (e.g. 137 if the wrapper itself was killed).
    return run.oomKilled ? { kind: 'oom' } : { kind: 'exited', exitCode: run.wrapperExitCode || -1, stdout };
  }

  const execTimeMs = Math.ceil(report.elapsedNs / 1e6);
  if (report.elapsedNs > run.timeLimitMs * 1e6) return { kind: 'timeout', execTimeMs };
  if (run.oomKilled) return { kind: 'oom', execTimeMs };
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

/** Lifetime of a run container's keep-alive: every test at its full limit, plus slack. */
export function keepAliveSeconds(testCount: number, timeLimitMs: number, killGraceMs: number): number {
  const perTestMs = timeLimitMs + killGraceMs + KEEP_ALIVE_OVERHEAD_PER_TEST_MS;
  return Math.ceil((testCount * perTestMs) / 1000) + KEEP_ALIVE_MARGIN_SECONDS;
}

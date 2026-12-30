import Docker from 'dockerode';
import type { Duplex, Readable } from 'node:stream';
import * as tar from 'tar-stream';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { BoundedOutput, readAtMost, truncateUtf8 } from './boundedOutput.js';
import { readLimits } from './env.js';
import { timeStep } from './timings.js';
import {
  CPU_STAT_PATH,
  InfrastructureError,
  assertCgroupV2,
  classifyRun,
  isReusable,
  keepAliveSeconds,
  parseWrapperReport,
  runPhase,
  wrapperScript,
  type RunPhase,
  type RunResult,
} from './wrapper.js';

export interface CompileSuccess {
  ok: true;
  binaryTar: Buffer;
}
export interface CompileFailure {
  ok: false;
  compileError: string;
}
export type CompileResult = CompileSuccess | CompileFailure;

export interface RunLimits {
  timeLimitMs: number;
  memoryLimitMb: number;
}

const docker = new Docker();

/**
 * CPU time is read from cgroup v2 files, which a v1 host doesn't have. Checked once at startup:
 * otherwise every single job would fail on such a host.
 */
export async function assertDockerSupported(): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('no answer within 15s')), 15_000);
  });
  let info: { CgroupVersion?: string };
  try {
    info = await Promise.race([docker.info(), timeout]);
  } catch (err) {
    throw new Error(`cannot reach Docker, which the judge needs: ${err instanceof Error ? err.message : err}`);
  } finally {
    clearTimeout(timer);
  }
  assertCgroupV2(info.CgroupVersion);
}

const limits = readLimits();

// Belt-and-braces over the precompiled-header fix in worker/judge/Dockerfile: 20 s of CPU leaves
// headroom for an unusually large real submission. The wall-clock limit is only a backstop for a
// compiler that hangs, and long enough that a busy machine doesn't turn good code into CE.
const COMPILE_CPU_LIMIT_SECONDS = limits.compileCpuLimitSeconds;
const COMPILE_WALL_LIMIT_MS = limits.compileWallLimitMs;
const COMPILE_MEMORY_MB = 512; // decoupled from the problem's runtime memory limit
const COMPILE_KEEP_ALIVE_SECONDS = Math.ceil(COMPILE_WALL_LIMIT_MS / 1000) + 60;
// Printed just before g++ starts, so a slow Docker isn't mistaken for a slow compile.
const COMPILE_START = 'compile-start\n';
// What g++ prints when RLIMIT_CPU ends one of its subprocesses with SIGXCPU.
const CPU_LIMIT_PATTERN = /CPU time limit exceeded signal terminated program/;

// The time limit applies to CPU time. This wall-clock backstop ends programs that sleep, hang or
// split their work over several processes. A higher one tolerates a busier machine, but lets such a
// program occupy the worker for longer.
const WALL_LIMIT_FACTOR = limits.wallLimitFactor;
const WALL_LIMIT_EXTRA_MS = limits.wallLimitExtraMs;
export const wallLimitMs = (timeLimitMs: number) => timeLimitMs * WALL_LIMIT_FACTOR + WALL_LIMIT_EXTRA_MS;
// How long Docker may take to launch a command, or to report its exit once it is done. For a test
// run, that is counted from its wall-clock limit, which the wrapper enforces itself.
// Exceeding it is an infrastructure failure (the job throws and is retried), never a verdict.
const DOCKER_STALL_TIMEOUT_MS = 15_000;
// A submission printing more than this gets RE. Must stay above the largest expected output of
// any problem (16 bytes at the time of writing), or correct solutions to it can't pass.
const MAX_STDOUT_BYTES = limits.maxStdoutBytes;
const MAX_COMPILE_ERROR_BYTES = 8 * 1024;
// A compiled program larger than this gets CE. The worker holds the binary in memory for the
// whole submission, and a one-line global array is enough to make it hundreds of MB.
const MAX_BINARY_BYTES = limits.maxBinaryBytes;
const BINARY_TOO_LARGE = `compiled program is too large (limit: ${+(MAX_BINARY_BYTES / 1024 / 1024).toFixed(2)} MB)`;
// RLIMIT_FSIZE for the compile, in the 512-byte blocks dash's `ulimit -f` takes. Applies to every
// file g++ writes, so an oversized program is stopped at the assembler or linker, before it can
// fill the disk.
const COMPILE_FILE_BLOCKS = Math.ceil(MAX_BINARY_BYTES / 512);
// What g++ prints when that limit kills one of its subprocesses with SIGXFSZ.
const FILE_LIMIT_PATTERN = /File size limit exceeded signal terminated program/;
// Room for the tar header, padding and trailer around the binary in Docker's archive.
const TAR_OVERHEAD_BYTES = 16 * 1024;
const MAX_WRAPPER_REPORT_BYTES = 1024; // the report is one short line
const POLL_INTERVAL_MS = 10;
// Upper bound on waiting for an exec's output stream to end once the exec itself has exited.
const STREAM_END_TIMEOUT_MS = 1_000;

// Judge sandbox image — see worker/judge/Dockerfile for how this is built (gcc:12-bookworm
// plus a precompiled bits/stdc++.h). Used for both compiling and running submitted code.
export const JUDGE_IMAGE = 'codearena-judge:12-bookworm';

// Read once at module load, not per-compile — this is the SAME file
// worker/judge/Dockerfile's PCH build reads (see that file's header comment on why these two
// reads must never diverge). Loaded eagerly, not lazily, so a missing/misconfigured flags file
// fails at worker startup rather than on a user's first submission.
const COMPILE_FLAGS = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../judge/compile-flags.txt'),
  'utf8',
).trim();

interface ExecLimits {
  timeoutMs: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
  /**
   * What to do when stdout passes its cap: 'kill' the container and report an overflow, or
   * 'truncate' and let the command finish. Excess stderr is always just dropped.
   */
  onStdoutOverflow: 'kill' | 'truncate';
  /** Called with all stderr so far on each chunk; a returned number restarts the timeout. */
  onStderr?: (stderr: string) => number | undefined;
}

interface ExecResult {
  kind: 'exited';
  stdout: string;
  stderr: string;
  exitCode: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type ExecOutcome = ExecResult | { kind: 'timeout' } | { kind: 'overflow'; stdout: string };

function buildTar(entries: { name: string; content: string }[]): Promise<Buffer> {
  const pack = tar.pack();
  for (const entry of entries) {
    pack.entry({ name: entry.name }, entry.content);
  }
  pack.finalize();

  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    pack.on('data', (chunk: Buffer) => chunks.push(chunk));
    pack.on('end', () => resolve(Buffer.concat(chunks)));
    pack.on('error', reject);
  });
}

// Input is placed into the container via putArchive and read from a file,
// never through a written-then-closed stdin stream: a hijacked exec's stdin
// stream on this daemon connection closes the whole exec (dropping any output
// produced after that point) the instant `.end()` is called, before the
// process has actually finished. Polling exec.inspect() for completion
// sidesteps the same early 'end'/'close' event unreliability.
//
// Bounded in time and in memory: on timeout or fatal overflow the whole container is killed
// (the exec'd process plus the keep-alive) — there is no separate way to kill just this exec.
async function execBounded(
  container: Docker.Container,
  cmd: string[],
  limits: ExecLimits,
): Promise<ExecOutcome> {
  const exec = await container.exec({
    Cmd: cmd,
    AttachStdout: true,
    AttachStderr: true,
  });

  // The first of these to happen ends the exec early; later ones are ignored.
  let stopped: Exclude<ExecOutcome, ExecResult> | undefined;
  let signalStop: () => void = () => {};
  const stopSignal = new Promise<void>((resolve) => (signalStop = resolve));
  const stop = (outcome: Exclude<ExecOutcome, ExecResult>) => {
    stopped ??= outcome;
    signalStop();
  };
  let timer: NodeJS.Timeout | undefined;
  const startTimer = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => stop({ kind: 'timeout' }), ms);
  };
  startTimer(limits.timeoutMs);

  let outputStream: Duplex | undefined;
  let exited = false;
  const stdout = new BoundedOutput(limits.maxStdoutBytes, () => {
    if (limits.onStdoutOverflow === 'kill') stop({ kind: 'overflow', stdout: stdout.text() });
  });
  const stderr = new BoundedOutput(limits.maxStderrBytes, undefined, () => {
    const restartMs = limits.onStderr?.(stderr.text());
    if (restartMs !== undefined && !exited) startTimer(restartMs);
  });

  const execute = async (): Promise<ExecResult | undefined> => {
    const stream = await exec.start({});
    outputStream = stream;
    const streamEnded = new Promise<void>((resolve) => {
      stream.once('end', resolve);
      stream.once('close', resolve);
      // on, not once: killing the container can make the stream error again later, and an
      // 'error' event with no listener would crash the worker.
      stream.on('error', () => resolve());
    });

    docker.modem.demuxStream(stream, stdout, stderr);

    // Running:false alone does not mean "finished": just after exec.start() Docker can report
    // Running:false with ExitCode:null because the process hasn't been launched yet. Only a
    // non-null ExitCode is proof of exit. `stopped` ends the loop on timeout or overflow,
    // since a killed container's exec may never get an ExitCode.
    let info = await exec.inspect();
    while (info.Running || info.ExitCode === null) {
      if (stopped) return undefined;
      await sleep(POLL_INTERVAL_MS);
      info = await exec.inspect();
    }
    exited = true;
    clearTimeout(timer);

    // The process has exited, but its last output may still be in flight. Capped because a
    // background process that inherited stdout would otherwise hold the stream open.
    await Promise.race([streamEnded, sleep(STREAM_END_TIMEOUT_MS)]);

    return { kind: 'exited', stdout: stdout.text(), stderr: stderr.text(), exitCode: info.ExitCode };
  };

  try {
    const result = await Promise.race([execute(), stopSignal]);
    if (result && !stopped) return result;
    await container.kill().catch(() => {});
    return stopped ?? { kind: 'timeout' };
  } finally {
    clearTimeout(timer);
    outputStream?.destroy(); // stop reading whatever a killed or leftover process still sends
  }
}

function createSandboxContainer(memoryLimitMb: number, keepAlive: number) {
  return docker.createContainer({
    Image: JUDGE_IMAGE,
    // Bounded keep-alive process: if the worker crashes mid-job, the container stops by itself
    // instead of running forever. It is not a step timeout — compile/run timeouts are enforced
    // separately. Exec'd directly (no shell) so it is PID 1, which the run wrapper relies on.
    Cmd: ['sleep', String(keepAlive)],
    HostConfig: {
      Memory: memoryLimitMb * 1024 * 1024,
      MemorySwap: memoryLimitMb * 1024 * 1024, // equal to Memory: no additional swap
      NanoCpus: 1_000_000_000, // 1 CPU
      NetworkMode: 'none',
      PidsLimit: 64, // caps fork-bombs
      // The wrapper reads this container's CPU use from /sys/fs/cgroup/cpu.stat. A daemon can be set
      // to use the host's namespace by default, where that file covers the whole machine.
      CgroupnsMode: 'private',
      AutoRemove: false,
    } as Docker.HostConfig & { CgroupnsMode: 'private' }, // missing from dockerode's types
  });
}

export async function compileCode(code: string): Promise<CompileResult> {
  const container = await timeStep('compileCreate', () =>
    createSandboxContainer(COMPILE_MEMORY_MB, COMPILE_KEEP_ALIVE_SECONDS),
  );

  try {
    await timeStep('compileStart', () => container.start());

    const tarBuffer = await buildTar([{ name: 'main.cpp', content: code }]);
    await timeStep('copySource', () => container.putArchive(tarBuffer, { path: '/tmp' }));

    // Only the soft limit, so that g++ gets SIGXCPU to report and not a plain SIGKILL. Submitted
    // code doesn't run here, so nothing can raise it again.
    const command = [
      `ulimit -f ${COMPILE_FILE_BLOCKS}`,
      `ulimit -S -t ${COMPILE_CPU_LIMIT_SECONDS}`,
      `echo ${COMPILE_START.trim()} >&2`,
      `exec g++ ${COMPILE_FLAGS} -o /tmp/a.out /tmp/main.cpp`,
    ].join(' && ');
    let started = false;
    const compile = await timeStep('compile', () =>
      execBounded(
        container,
        ['sh', '-c', command],
        {
          timeoutMs: DOCKER_STALL_TIMEOUT_MS,
          onStderr: (stderr) => {
            if (started || !stderr.startsWith(COMPILE_START)) return undefined;
            started = true;
            return COMPILE_WALL_LIMIT_MS;
          },
          maxStdoutBytes: MAX_COMPILE_ERROR_BYTES,
          maxStderrBytes: COMPILE_START.length + MAX_COMPILE_ERROR_BYTES,
          // Noisy warnings must not fail a compile that would otherwise succeed.
          onStdoutOverflow: 'truncate',
        },
      ),
    );
    if (!started) {
      throw new InfrastructureError(
        compile.kind === 'exited' ? `g++ was never started: ${compile.stderr}` : 'Docker stalled while starting g++',
      );
    }
    if (compile.kind !== 'exited') {
      // Explicit duration so this reads distinctly from a real compiler error — a bare
      // "compilation timed out" looks like it could be another flavor of CE at a glance.
      return { ok: false, compileError: `compilation timed out after ${COMPILE_WALL_LIMIT_MS / 1000}s` };
    }
    if (compile.exitCode !== 0) {
      if (FILE_LIMIT_PATTERN.test(compile.stderr)) return { ok: false, compileError: BINARY_TOO_LARGE };
      const stderr = compile.stderr.slice(COMPILE_START.length);
      if (CPU_LIMIT_PATTERN.test(stderr)) {
        return { ok: false, compileError: `compilation used more than ${COMPILE_CPU_LIMIT_SECONDS}s of CPU time` };
      }
      return { ok: false, compileError: truncateUtf8(stderr || compile.stdout, MAX_COMPILE_ERROR_BYTES) };
    }

    const binaryTar = await timeStep('copyBinaryOut', async () => {
      const archiveStream = await container.getArchive({ path: '/tmp/a.out' });
      // Enforced again here: this is what actually bounds worker memory, whatever happened inside
      // the container.
      return readAtMost(archiveStream as Readable, MAX_BINARY_BYTES + TAR_OVERHEAD_BYTES);
    });
    if (!binaryTar) return { ok: false, compileError: BINARY_TOO_LARGE };
    return { ok: true, binaryTar };
  } finally {
    await timeStep('compileCleanup', () => container.remove({ force: true })).catch(() => {});
  }
}

// Runs one submission's tests, reusing a single container for as long as every run in it is
// clean (exit 0, no leftover process or file). Anything else discards the container, and the
// next run() lazily creates a fresh one, so no test can observe or be affected by an earlier
// one. Expected output is never sent to the container. Callers must close() in a finally block.
// Not safe for overlapping run() calls.
//
// TODO(ARCHITECTURE.md): ReadonlyRootfs + a tmpfs /tmp. Not a flag flip: Docker rejects
// putArchive on a read-only root filesystem, so getting the binary and input in needs a
// separate redesign.
export class RunSandbox {
  private container: Docker.Container | undefined;
  private readonly wallLimitMs: number;

  constructor(
    private readonly binaryTar: Buffer,
    private readonly limits: RunLimits,
    private readonly testCount: number,
    // Injectable so scripts/verify-sandbox.ts can check what happens when it can't be read.
    private readonly cpuStatPath = CPU_STAT_PATH,
  ) {
    this.wallLimitMs = wallLimitMs(limits.timeLimitMs);
  }

  async run(input: string): Promise<RunResult> {
    let reusable = false;
    try {
      const container = this.container ?? (await this.createContainer());
      const inputTar = await buildTar([{ name: 'input.txt', content: input }]);
      await timeStep('copyInput', () => container.putArchive(inputTar, { path: '/tmp' }));

      const { timeLimitMs } = this.limits;
      const script = wrapperScript(timeLimitMs, this.wallLimitMs, this.cpuStatPath);
      let phase = 'launching' as RunPhase;
      const run = await timeStep('exec', () =>
        execBounded(container, ['bash', '-c', script], {
          timeoutMs: DOCKER_STALL_TIMEOUT_MS,
          onStderr: (stderr) => {
            const previous = phase;
            phase = runPhase(stderr);
            if (phase === previous) return undefined;
            return phase === 'program' ? this.wallLimitMs + DOCKER_STALL_TIMEOUT_MS : DOCKER_STALL_TIMEOUT_MS;
          },
          maxStdoutBytes: MAX_STDOUT_BYTES,
          maxStderrBytes: MAX_WRAPPER_REPORT_BYTES,
          onStdoutOverflow: 'kill',
        }),
      );
      if (run.kind === 'overflow') {
        return { kind: 'output-limit', stdout: run.stdout };
      }
      const inspect = async () => (await timeStep('inspect', () => container.inspect())).State;
      if (run.kind === 'timeout') {
        // Docker may never report the exit of an exec whose container is gone, which happens when
        // the program's memory use gets the keep-alive process killed.
        if (phase !== 'launching' && (await inspect()).OOMKilled) return { kind: 'oom' };
        throw new InfrastructureError(`no report from a test run (${phase}), Docker or the machine stalled`);
      }

      const report = parseWrapperReport(run.stderr);
      const state = report && report.oomKills >= 0 ? null : await inspect();
      const result = classifyRun({
        report,
        stderr: run.stderr,
        wrapperExitCode: run.exitCode,
        oomKilled: state ? state.OOMKilled : report!.oomKills > 0,
        containerRunning: state?.Running ?? true,
        stdout: run.stdout,
        timeLimitMs,
        wallLimitMs: this.wallLimitMs,
      });
      reusable = isReusable(result, report);
      return result;
    } finally {
      if (!reusable) await this.close();
    }
  }

  /** Removes the current container, if any. Idempotent. */
  async close(): Promise<void> {
    const container = this.container;
    this.container = undefined;
    if (container) await timeStep('runCleanup', () => container.remove({ force: true })).catch(() => {});
  }

  private async createContainer(): Promise<Docker.Container> {
    const { memoryLimitMb } = this.limits;
    const container = await timeStep('runCreate', () =>
      createSandboxContainer(memoryLimitMb, keepAliveSeconds(this.testCount, this.wallLimitMs)),
    );
    // Recorded before start() so run()'s cleanup removes it even if starting or copying fails.
    this.container = container;
    await timeStep('runStart', () => container.start());
    await timeStep('copyBinaryIn', () => container.putArchive(this.binaryTar, { path: '/tmp' }));
    return container;
  }
}

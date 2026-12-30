import Docker from 'dockerode';
import type { Duplex, Readable } from 'node:stream';
import * as tar from 'tar-stream';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { BoundedOutput, readAtMost, truncateUtf8 } from './boundedOutput.js';
import { positiveIntEnv } from './env.js';
import { timeStep } from './timings.js';
import {
  WRAPPER_SCRIPT,
  classifyRun,
  isReusable,
  keepAliveSeconds,
  parseWrapperReport,
  runPhase,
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

// Belt-and-braces over the precompiled-header fix in worker/judge/Dockerfile: even with the
// PCH working, 20s leaves headroom for a slow box / cold image layer / an unusually large
// real submission, without making a genuinely-hung compile wait too long. Env-configurable so
// this can be tuned per-deploy without a code change.
const COMPILE_TIMEOUT_MS = Number(process.env.COMPILE_TIMEOUT_MS) || 20_000;
const COMPILE_MEMORY_MB = 512; // decoupled from the problem's runtime memory limit
const COMPILE_KEEP_ALIVE_SECONDS = 60;
// The time limit itself is applied to the wrapper's in-container measurement. This worker-side
// kill, timed from the wrapper's start signal, is the backstop for programs that never exit.
const RUN_KILL_GRACE_MS = 500;
// How long Docker may take to launch a run's wrapper, or to report its exit once it is done.
// Exceeding it is an infrastructure failure (the job throws and is retried), never a verdict.
const DOCKER_STALL_TIMEOUT_MS = 15_000;
// A submission printing more than this gets RE. Must stay above the largest expected output of
// any problem (16 bytes at the time of writing), or correct solutions to it can't pass.
const MAX_STDOUT_BYTES = positiveIntEnv('MAX_STDOUT_BYTES', 1024 * 1024);
const MAX_COMPILE_ERROR_BYTES = 8 * 1024;
// A compiled program larger than this gets CE. The worker holds the binary in memory for the
// whole submission, and a one-line global array is enough to make it hundreds of MB.
const MAX_BINARY_BYTES = positiveIntEnv('MAX_BINARY_BYTES', 64 * 1024 * 1024);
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
      AutoRemove: false,
    },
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

    const compile = await timeStep('compile', () =>
      execBounded(
        container,
        ['sh', '-c', `ulimit -f ${COMPILE_FILE_BLOCKS} && g++ ${COMPILE_FLAGS} -o /tmp/a.out /tmp/main.cpp`],
        {
          timeoutMs: COMPILE_TIMEOUT_MS,
          maxStdoutBytes: MAX_COMPILE_ERROR_BYTES,
          maxStderrBytes: MAX_COMPILE_ERROR_BYTES,
          // Noisy warnings must not fail a compile that would otherwise succeed.
          onStdoutOverflow: 'truncate',
        },
      ),
    );
    if (compile.kind !== 'exited') {
      // Explicit duration so this reads distinctly from a real compiler error — a bare
      // "compilation timed out" looks like it could be another flavor of CE at a glance.
      return { ok: false, compileError: `compilation timed out after ${COMPILE_TIMEOUT_MS / 1000}s` };
    }
    if (compile.exitCode !== 0) {
      if (FILE_LIMIT_PATTERN.test(compile.stderr)) return { ok: false, compileError: BINARY_TOO_LARGE };
      return { ok: false, compileError: truncateUtf8(compile.stderr || compile.stdout, MAX_COMPILE_ERROR_BYTES) };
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

  constructor(
    private readonly binaryTar: Buffer,
    private readonly limits: RunLimits,
    private readonly testCount: number,
  ) {}

  async run(input: string): Promise<RunResult> {
    let reusable = false;
    try {
      const container = this.container ?? (await this.createContainer());
      const inputTar = await buildTar([{ name: 'input.txt', content: input }]);
      await timeStep('copyInput', () => container.putArchive(inputTar, { path: '/tmp' }));

      const { timeLimitMs } = this.limits;
      let phase = 'launching' as RunPhase;
      const run = await timeStep('exec', () =>
        execBounded(container, ['bash', '-c', WRAPPER_SCRIPT], {
          timeoutMs: DOCKER_STALL_TIMEOUT_MS,
          onStderr: (stderr) => {
            const previous = phase;
            phase = runPhase(stderr);
            if (phase === previous) return undefined;
            return phase === 'program' ? timeLimitMs + RUN_KILL_GRACE_MS : DOCKER_STALL_TIMEOUT_MS;
          },
          maxStdoutBytes: MAX_STDOUT_BYTES,
          maxStderrBytes: MAX_WRAPPER_REPORT_BYTES,
          onStdoutOverflow: 'kill',
        }),
      );
      if (run.kind === 'overflow') {
        return { kind: 'output-limit', stdout: run.stdout };
      }
      if (run.kind === 'timeout') {
        if (phase !== 'program') {
          throw new Error(`Docker stalled for ${DOCKER_STALL_TIMEOUT_MS}ms while ${phase} a test run`);
        }
        // Killed before the wrapper could report; the program ran for at least the limit.
        return { kind: 'timeout', execTimeMs: timeLimitMs };
      }

      const report = parseWrapperReport(run.stderr);
      const oomKilled =
        report && report.oomKills >= 0
          ? report.oomKills > 0
          : (await timeStep('inspect', () => container.inspect())).State.OOMKilled;
      const result = classifyRun({
        report,
        wrapperExitCode: run.exitCode,
        oomKilled,
        stdout: run.stdout,
        timeLimitMs,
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
    const { memoryLimitMb, timeLimitMs } = this.limits;
    const container = await timeStep('runCreate', () =>
      createSandboxContainer(memoryLimitMb, keepAliveSeconds(this.testCount, timeLimitMs, RUN_KILL_GRACE_MS)),
    );
    // Recorded before start() so run()'s cleanup removes it even if starting or copying fails.
    this.container = container;
    await timeStep('runStart', () => container.start());
    await timeStep('copyBinaryIn', () => container.putArchive(this.binaryTar, { path: '/tmp' }));
    return container;
  }
}

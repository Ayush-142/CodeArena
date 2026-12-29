import Docker from 'dockerode';
import { Writable } from 'node:stream';
import * as tar from 'tar-stream';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export interface CompileSuccess {
  ok: true;
  binaryTar: Buffer;
}
export interface CompileFailure {
  ok: false;
  compileError: string;
}
export type CompileResult = CompileSuccess | CompileFailure;

export type RunResult =
  | { kind: 'timeout' }
  | { kind: 'oom' }
  | { kind: 'exited'; exitCode: number; stdout: string; stderr: string };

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
const POLL_INTERVAL_MS = 10;
// Upper bound on waiting for an exec's output stream to end once the exec itself has exited.
const STREAM_END_TIMEOUT_MS = 1_000;

// Judge sandbox image — see worker/judge/Dockerfile for how this is built (gcc:12-bookworm
// plus a precompiled bits/stdc++.h). Used for both compiling and running submitted code.
const JUDGE_IMAGE = 'codearena-judge:12-bookworm';

// Read once at module load, not per-compile — this is the SAME file
// worker/judge/Dockerfile's PCH build reads (see that file's header comment on why these two
// reads must never diverge). Loaded eagerly, not lazily, so a missing/misconfigured flags file
// fails at worker startup rather than on a user's first submission.
const COMPILE_FLAGS = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../judge/compile-flags.txt'),
  'utf8',
).trim();

interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

// Input is placed into the container via putArchive and read from a file,
// never through a written-then-closed stdin stream: a hijacked exec's stdin
// stream on this daemon connection closes the whole exec (dropping any output
// produced after that point) the instant `.end()` is called, before the
// process has actually finished. Polling exec.inspect() for completion
// sidesteps the same early 'end'/'close' event unreliability.
//
// Bounded by timeoutMs: on expiry the whole container is killed (the exec'd process plus the
// keep-alive) — there is no separate way to kill just this exec.
async function execWithTimeout(
  container: Docker.Container,
  cmd: string[],
  timeoutMs: number,
): Promise<ExecResult | 'timeout'> {
  const exec = await container.exec({
    Cmd: cmd,
    AttachStdout: true,
    AttachStderr: true,
  });

  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      stopped = true;
      resolve('timeout');
    }, timeoutMs);
  });

  const execute = async (): Promise<ExecResult | 'timeout'> => {
    const stream = await exec.start({});
    const streamEnded = new Promise<void>((resolve) => {
      stream.once('end', resolve);
      stream.once('close', resolve);
      stream.once('error', () => resolve());
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    docker.modem.demuxStream(
      stream,
      new Writable({
        write(chunk, _enc, cb) {
          stdoutChunks.push(chunk);
          cb();
        },
      }),
      new Writable({
        write(chunk, _enc, cb) {
          stderrChunks.push(chunk);
          cb();
        },
      }),
    );

    // Running:false alone does not mean "finished": just after exec.start() Docker can report
    // Running:false with ExitCode:null because the process hasn't been launched yet. Only a
    // non-null ExitCode is proof of exit. `stopped` ends the loop once the timeout has fired,
    // since a killed container's exec may never get an ExitCode.
    let info = await exec.inspect();
    while (info.Running || info.ExitCode === null) {
      if (stopped) return 'timeout';
      await sleep(POLL_INTERVAL_MS);
      info = await exec.inspect();
    }
    clearTimeout(timer);

    // The process has exited, but its last output may still be in flight. Capped because a
    // background process that inherited stdout would otherwise hold the stream open.
    await Promise.race([streamEnded, sleep(STREAM_END_TIMEOUT_MS)]);

    return {
      stdout: Buffer.concat(stdoutChunks).toString('utf8'),
      stderr: Buffer.concat(stderrChunks).toString('utf8'),
      exitCode: info.ExitCode,
    };
  };

  try {
    const result = await Promise.race([execute(), timedOut]);
    if (result === 'timeout') await container.kill().catch(() => {});
    return result;
  } finally {
    clearTimeout(timer);
  }
}

function createSandboxContainer(memoryLimitMb: number) {
  return docker.createContainer({
    Image: JUDGE_IMAGE,
    // Bounded keep-alive process: if the worker crashes mid-job, the container
    // self-terminates after 60s instead of leaking forever. It is not itself a
    // step timeout — compile/run timeouts are enforced separately below.
    Cmd: ['sh', '-c', 'sleep 60'],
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
  const container = await createSandboxContainer(COMPILE_MEMORY_MB);

  try {
    await container.start();

    const tarBuffer = await buildTar([{ name: 'main.cpp', content: code }]);
    await container.putArchive(tarBuffer, { path: '/tmp' });

    const compile = await execWithTimeout(
      container,
      ['sh', '-c', `g++ ${COMPILE_FLAGS} -o /tmp/a.out /tmp/main.cpp`],
      COMPILE_TIMEOUT_MS,
    );
    if (compile === 'timeout') {
      // Explicit duration so this reads distinctly from a real compiler error — a bare
      // "compilation timed out" looks like it could be another flavor of CE at a glance.
      return { ok: false, compileError: `compilation timed out after ${COMPILE_TIMEOUT_MS / 1000}s` };
    }
    if (compile.exitCode !== 0) {
      return { ok: false, compileError: compile.stderr || compile.stdout };
    }

    const archiveStream = await container.getArchive({ path: '/tmp/a.out' });
    const binaryTar = await streamToBuffer(archiveStream);
    return { ok: true, binaryTar };
  } finally {
    await container.remove({ force: true }).catch(() => {});
  }
}

// Per ARCHITECTURE.md §6, every run happens in a fresh Docker container — so
// this creates one container per test case rather than reusing a single
// container across a submission's tests. Tradeoff: container create/start
// latency (tens-to-low-hundreds of ms) is paid per test instead of once per
// submission. TODO(ARCHITECTURE.md): pool/reuse sandbox containers across
// tests once this becomes a bottleneck — not needed at current problem sizes.
export async function runTest(
  binaryTar: Buffer,
  input: string,
  limits: RunLimits,
): Promise<RunResult> {
  const container = await createSandboxContainer(limits.memoryLimitMb);

  try {
    await container.start();

    await container.putArchive(binaryTar, { path: '/tmp' });
    const inputTar = await buildTar([{ name: 'input.txt', content: input }]);
    await container.putArchive(inputTar, { path: '/tmp' });

    const run = await execWithTimeout(
      container,
      ['sh', '-c', '/tmp/a.out < /tmp/input.txt'],
      limits.timeLimitMs,
    );
    if (run === 'timeout') {
      return { kind: 'timeout' };
    }

    const info = await container.inspect();
    if (info.State.OOMKilled) {
      return { kind: 'oom' };
    }

    return { kind: 'exited', exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr };
  } finally {
    // TODO(ARCHITECTURE.md): cap captured stdout/stderr size — currently
    // unbounded, so a program that prints gigabytes is read fully into memory.
    // TODO(ARCHITECTURE.md): harden the container with ReadonlyRootfs + a tmpfs
    // mount for /tmp and a non-root User instead of running as root on a
    // writable filesystem.
    await container.remove({ force: true }).catch(() => {});
  }
}

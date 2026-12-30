// The isolated Docker stack behind the scripts that measure the judge worker: starting it, safety
// checks, and cleanup. Everything these scripts create is in the compose project
// "codearena-bench", carries the label codearena.benchmark (judge containers), is tagged
// codearena-bench-*, or is in a temp folder; cleanup() removes exactly that and nothing else.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
export const COMPOSE_FILE = join(ROOT, 'scripts/bench/compose.yml');
// The loader, not the tsx command: that starts a second process, which can outlive a Ctrl+C.
export const TSX_LOADER = pathToFileURL(join(ROOT, 'node_modules/tsx/dist/loader.mjs')).href;
export const PROJECT = 'codearena-bench'; // also set as `name:` in the compose file
export const TEMP_PREFIX = 'codearena-bench-';
export const JUDGE_LABEL = 'codearena.benchmark=judge';
export const JUDGE_IMAGE = 'codearena-judge:12-bookworm'; // fixed name, see worker/src/sandbox.ts
export const API_IMAGE = 'codearena-bench-api';
export const BASE_WORKER_IMAGE = 'codearena-bench-worker-base';
export const BRANCH_WORKER_IMAGE = 'codearena-bench-worker-branch';

// The worker as it was before the reusable sandbox (main on 2026-12-30). A SHA, not a branch name:
// once this work is merged, main is no longer the old version.
export const OLD_WORKER_SHA = '27f746148f9d34a93b84eae762f8e1ccbf884af9';

export function arg(name: string): string | undefined {
  return process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
}
export function positiveInt(name: string, fallback: number): number {
  const value = Number(arg(name) ?? fallback);
  if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} must be a positive integer`);
  return value;
}

export const log = (message: string) => console.log(message);
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// --- Processes ---------------------------------------------------------------------------------

export const children = new Set<ChildProcess>();
let interrupted = false;
export const isInterrupted = () => interrupted;

export async function capture(command: string, args: string[], cwd = ROOT): Promise<string> {
  const { stdout } = await promisify(execFile)(command, args, { cwd, maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}
export const lines = (text: string) => text.split(/\r?\n/).filter(Boolean);

/** Runs a command, returning its output; the output is also passed to onLine as it arrives. */
export function run(
  command: string,
  args: string[],
  { env, cwd = ROOT, onLine }: { env?: NodeJS.ProcessEnv; cwd?: string; onLine?: (line: string) => void } = {},
): Promise<string> {
  if (interrupted) return Promise.reject(new Error('interrupted'));
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    let output = '';
    let partial = '';
    const onData = (chunk: Buffer) => {
      output += chunk;
      const parts = (partial + chunk).split(/\r?\n/);
      partial = parts.pop()!;
      if (onLine) parts.forEach(onLine);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', reject);
    child.on('close', (code) => {
      children.delete(child);
      if (code === 0) resolve(output);
      else reject(new Error(`${command} ${args.slice(0, 6).join(' ')}... exited with ${code}\n${output.slice(-3000)}`));
    });
  });
}

const jwtSecret = randomBytes(32).toString('hex');
let composeEnv: NodeJS.ProcessEnv = { ...process.env };
export function compose(...args: string[]): Promise<string> {
  return run('docker', ['compose', '-p', PROJECT, '-f', COMPOSE_FILE, ...args], { env: composeEnv });
}
export function configureStack(apiPort: number, redisPort: number, workerImage: string, concurrency: number): void {
  composeEnv = {
    ...process.env,
    BENCH_API_PORT: String(apiPort),
    BENCH_REDIS_PORT: String(redisPort),
    BENCH_MONGO_PORT: String(redisPort + 1),
    BENCH_MINIO_PORT: String(redisPort + 2),
    BENCH_JWT_SECRET: jwtSecret,
    BENCH_WORKER_IMAGE: workerImage,
    BENCH_JUDGE_CONCURRENCY: String(concurrency),
  };
}

// --- Safety checks and cleanup -----------------------------------------------------------------

export async function assertLocalDocker(): Promise<void> {
  const endpoint =
    process.env.DOCKER_HOST ?? (await capture('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']));
  if (!/^(unix|npipe):/.test(endpoint)) throw new Error('refusing to run: Docker is pointed at a remote host');
  await capture('docker', ['info', '--format', '{{.ServerVersion}}']); // clear error if it isn't running
}

export const projectFilter = ['--filter', `label=com.docker.compose.project=${PROJECT}`];

export async function findLeftovers(): Promise<string[]> {
  const [containers, judges, volumes, networks, worktrees] = await Promise.all([
    capture('docker', ['ps', '-aq', ...projectFilter]),
    capture('docker', ['ps', '-aq', '--filter', `label=${JUDGE_LABEL}`]),
    capture('docker', ['volume', 'ls', '-q', ...projectFilter]),
    capture('docker', ['network', 'ls', '-q', ...projectFilter]),
    benchmarkWorktrees(),
  ]);
  return [
    ...lines(containers).map((id) => `container ${id}`),
    ...lines(judges).map((id) => `judge container ${id}`),
    ...lines(volumes).map((name) => `volume ${name}`),
    ...lines(networks).map((id) => `network ${id}`),
    ...worktrees.map((path) => `worktree ${path}`),
    ...tempFolders().map((path) => `folder ${path}`),
  ];
}

export const TEMP_ROOT = realpathSync(os.tmpdir());
export function tempFolders(): string[] {
  return readdirSync(TEMP_ROOT)
    .filter((name) => name.startsWith(TEMP_PREFIX))
    .map((name) => join(TEMP_ROOT, name));
}

export async function benchmarkWorktrees(): Promise<string[]> {
  return lines(await capture('git', ['worktree', 'list', '--porcelain']))
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length))
    .filter((path) => basename(dirname(path)).startsWith(TEMP_PREFIX) && basename(path) === 'base');
}

export async function assertNoLeftovers(): Promise<void> {
  const leftovers = await findLeftovers();
  if (!leftovers.length) return;
  throw new Error(
    `another benchmark is running, or a killed one left something behind:\n  ${leftovers.join('\n  ')}\n` +
      'If none is running, remove these with: npm run benchmark:local -- --cleanup',
  );
}

export async function cleanup(): Promise<void> {
  log('\ncleaning up the benchmark stack...');
  const attempt = async (what: string, action: () => Promise<unknown>) => {
    try {
      await action();
    } catch (err) {
      log(`  [warn] could not remove ${what}: ${err instanceof Error ? err.message.split('\n')[0] : err}`);
    }
  };
  // The worker first, so that it can't create another judge container after they're removed.
  await attempt('worker', async () => {
    const ids = lines(await capture('docker', ['ps', '-aq', ...projectFilter, '--filter', 'label=com.docker.compose.service=worker']));
    if (ids.length) await capture('docker', ['rm', '-f', ...ids]);
  });
  await attempt('judge containers', async () => {
    const ids = lines(await capture('docker', ['ps', '-aq', '--filter', `label=${JUDGE_LABEL}`]));
    if (ids.length) await capture('docker', ['rm', '-f', ...ids]);
  });
  await attempt('stack', () => capture('docker', ['compose', '-p', PROJECT, 'down', '-v', '--remove-orphans', '--timeout', '5']));
  await attempt('volumes', async () => {
    const names = lines(await capture('docker', ['volume', 'ls', '-q', ...projectFilter]));
    if (names.length) await capture('docker', ['volume', 'rm', ...names]);
  });
  for (const image of [API_IMAGE, BASE_WORKER_IMAGE, BRANCH_WORKER_IMAGE]) {
    await attempt(image, async () => {
      if (await capture('docker', ['image', 'ls', '-q', image])) await capture('docker', ['image', 'rm', image]);
    });
  }
  for (const path of await benchmarkWorktrees()) {
    await attempt(`worktree ${path}`, () => capture('git', ['worktree', 'remove', '--force', path]));
  }
  for (const path of tempFolders()) {
    await attempt(`folder ${path}`, async () => rmSync(path, { recursive: true, force: true }));
  }
  const left = await findLeftovers();
  log(left.length ? `  [warn] still present: ${left.join(', ')}` : '  nothing left behind');
}

// Clears rate limits, old jobs, metrics and the previous worker's heartbeat. Only ever called on
// the benchmark's own Redis container.
export const resetRedis = () => compose('exec', '-T', 'redis', 'redis-cli', 'FLUSHALL');

/** Runs a script's main(), stopping it cleanly on Ctrl+C: its `finally` then does the cleanup. */
export async function runMain(main: () => Promise<void>): Promise<void> {
  // SIGHUP is the terminal closing. Its output is gone then, which must not stop the cleanup.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      if (interrupted) return;
      interrupted = true;
      log(`\n${signal}: stopping the benchmark...`);
      // Ending the current child makes main() fail and run its cleanup.
      for (const child of children) child.kill();
    });
  }

  try {
    await main();
  } catch (err) {
    if (interrupted) console.error('\nbenchmark interrupted; results of the completed runs, if any, were kept');
    else console.error(`\nbenchmark failed: ${err instanceof Error ? err.message : err}`);
    process.exitCode = 1;
  }
}

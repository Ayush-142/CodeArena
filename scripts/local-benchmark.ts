// Before/after benchmark of the judge worker, on this machine, in a throwaway Docker stack:
//
//   A. worker from --base (default: the version before the reusable sandbox), concurrency 1
//   B. worker from the current checkout, JUDGE_CONCURRENCY=1
//   C. worker from the current checkout, JUDGE_CONCURRENCY=2
//
// Only the worker differs: every run uses the same API image, judge image, problems, solutions,
// bots and per-round submission sequence. The load is simulate-contest.ts --load.
//
//   npm run benchmark:local                              # 3 rounds x 3 setups x 5 min, 1-2 hours
//   npm run benchmark:local -- --minutes=1 --rounds=1    # quick trial
//   npm run benchmark:local -- --base=<commit>           # compare against another version
//   npm run benchmark:local -- --cleanup                 # remove leftovers of a killed benchmark
//
// Isolation: everything it creates is in the compose project "codearena-bench", carries the label
// codearena.benchmark (judge containers), is tagged codearena-bench-*, or is in a temp folder, and
// all of it is removed at the end, on failure and on Ctrl+C. It never stops or changes anything
// else. The one exception is the shared judge image, which is built if missing and then kept.
//
// Env: BASE_URL (default http://127.0.0.1:13001) picks the port the benchmark's own API is
// published on; anything but a loopback address is refused.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import {
  analyseRun,
  botsWereTheLimit,
  failedRun,
  medianTable,
  runsTable,
  type BenchmarkRun,
  type RunMemory,
  type SetupId,
} from '../api/src/scripts/benchmarkReport.js';
import type { LoadWindowResult } from '../api/src/scripts/simulate-contest.js';
import {
  API_IMAGE,
  BASE_WORKER_IMAGE,
  BRANCH_WORKER_IMAGE,
  JUDGE_IMAGE,
  OLD_WORKER_SHA,
  ROOT,
  TEMP_PREFIX,
  TEMP_ROOT,
  TSX_LOADER,
  arg,
  assertLocalDocker,
  assertNoLeftovers,
  capture,
  children,
  cleanup,
  compose,
  configureStack,
  isInterrupted,
  lines,
  log,
  positiveInt,
  resetRedis,
  run,
  runMain,
  sleep,
} from './bench/stack.js';

const BOTS = 15;
const AUTH_BATCH = 8; // under rl:auth's 10 attempts / 15 min / IP
const WARMUP_SUBMISSIONS = 3;
const SUBMIT_INTERVAL_S = 12; // simulate-contest.ts's SUBMIT_RATE_FLOOR_MS
const HOURLY_SUBMISSION_LIMIT = 30; // api/src/config/rateLimits.ts
const REGISTRATION_SECONDS = 45; // time for the load tool to start and register the bots
const LOW_MEMORY_GB = 2;
const ROUND_ORDERS: SetupId[][] = [
  ['A', 'B', 'C'],
  ['C', 'B', 'A'],
  ['B', 'C', 'A'],
];

const MINUTES = positiveInt('minutes', 5);
const ROUNDS = positiveInt('rounds', 3);
const BASE_REF = arg('base') ?? OLD_WORKER_SHA;
const FULL = MINUTES === 5 && ROUNDS === 3;

function localBaseUrl(): URL {
  const url = new URL(process.env.BASE_URL ?? 'http://127.0.0.1:13001');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error(`refusing to run: BASE_URL=${url.origin} is not local. This benchmark only targets its own local stack.`);
  }
  if (url.protocol !== 'http:' || !url.port) throw new Error('BASE_URL must look like http://127.0.0.1:<port>');
  return url;
}

// --- The benchmark -----------------------------------------------------------------------------

/** Samples memory about once a second. `docker stats` excludes reclaimable cache. */
function watchMemory(containerId: string): { stop: () => RunMemory } {
  let minFree = os.freemem();
  const hostTimer = setInterval(() => (minFree = Math.min(minFree, os.freemem())), 1000);
  const child = spawn('docker', ['stats', '--format', '{{.MemUsage}}', containerId], { stdio: ['ignore', 'pipe', 'ignore'] });
  children.add(child);
  child.on('close', () => children.delete(child));
  const unitsInMb: Record<string, number> = { B: 1 / 1048576, KiB: 1 / 1024, MiB: 1, GiB: 1024 };
  let peak: number | null = null;
  child.stdout.on('data', (chunk: Buffer) => {
    for (const [, value, unit] of chunk.toString().matchAll(/([\d.]+)(B|KiB|MiB|GiB) \//g)) {
      peak = Math.max(peak ?? 0, Number(value) * unitsInMb[unit]);
    }
  });
  return {
    stop: () => {
      clearInterval(hostTimer);
      child.kill();
      return { workerPeakMemoryMb: peak, hostMinFreeMemoryMb: minFree / 1048576 };
    },
  };
}

async function api(baseUrl: string, method: string, path: string, options: { cookie?: string; body?: unknown } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(options.cookie ? { Cookie: options.cookie } : {}) },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`${method} ${path} failed: ${res.status} ${JSON.stringify(body)}`);
  return { body, cookie: res.headers.get('set-cookie')?.split(';')[0] };
}

async function waitForWorker(baseUrl: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const ready = await api(baseUrl, 'GET', '/ready');
    if (ready.body.worker) return;
    await sleep(1000);
  }
  throw new Error(`worker did not become ready\n${await compose('logs', '--tail', '40', 'worker')}`);
}

async function main(): Promise<void> {
  const baseUrl = localBaseUrl();
  await assertLocalDocker();

  if (process.argv.includes('--cleanup')) {
    await cleanup();
    return;
  }

  const perBotSubmissions = WARMUP_SUBMISSIONS + Math.ceil((MINUTES * 60) / SUBMIT_INTERVAL_S);
  if (perBotSubmissions > HOURLY_SUBMISSION_LIMIT) {
    throw new Error(`--minutes=${MINUTES} would exceed the API's ${HOURLY_SUBMISSION_LIMIT} submissions/hour/user limit; use 5 or less`);
  }
  await assertNoLeftovers();

  const git = (...args: string[]) => capture('git', args);
  // A fresh clone of another branch (e.g. a Codespace) has origin/main but no local main.
  const resolveBase = () =>
    git('rev-parse', '--verify', `${BASE_REF}^{commit}`).catch(() => git('rev-parse', '--verify', `origin/${BASE_REF}^{commit}`));
  const [branchSha, baseSha] = await Promise.all([git('rev-parse', 'HEAD'), resolveBase()]);
  // Results are only meaningful for a known version of the code.
  const dirty = await git('status', '--porcelain', '--', 'api', 'worker', 'problems', 'package-lock.json', 'scripts');
  if (dirty) log(`[warn] uncommitted changes are included in this benchmark:\n${dirty}`);

  const others = lines(await capture('docker', ['ps', '--format', '{{.Names}} ({{.Image}})']));
  if (others.length) {
    log(`Other containers are running and may affect the results. They will not be touched:\n  ${others.join('\n  ')}`);
  }

  const freeGb = os.freemem() / 1024 ** 3;
  if (freeGb < LOW_MEMORY_GB) {
    log(`[warn] only ${freeGb.toFixed(1)} GB of memory is free. If this machine starts swapping, the results are noise: close other programs first.`);
  }

  const redisPort = Number(baseUrl.port) + 1;
  const workDir = mkdtempSync(join(TEMP_ROOT, TEMP_PREFIX));
  const setups: Record<SetupId, { label: string; image: string; concurrency: number }> = {
    A: { label: `${BASE_REF} worker, concurrency 1`, image: BASE_WORKER_IMAGE, concurrency: 1 },
    B: { label: 'branch worker, concurrency 1', image: BRANCH_WORKER_IMAGE, concurrency: 1 },
    C: { label: 'branch worker, concurrency 2', image: BRANCH_WORKER_IMAGE, concurrency: 2 },
  };
  configureStack(Number(baseUrl.port), redisPort, BRANCH_WORKER_IMAGE, 1);

  try {
    log(`\nbuilding images (base worker from ${BASE_REF} ${baseSha.slice(0, 7)}, the rest from ${branchSha.slice(0, 7)})...`);
    const baseTree = join(workDir, 'base');
    await git('worktree', 'add', '--detach', baseTree, baseSha);
    const build = (tag: string, dockerfile: string, context: string) =>
      run('docker', ['build', '-t', tag, '-f', join(context, dockerfile), context]);
    await build(API_IMAGE, 'api/Dockerfile', ROOT);
    await build(BRANCH_WORKER_IMAGE, 'worker/Dockerfile', ROOT);
    await build(BASE_WORKER_IMAGE, 'worker/Dockerfile', baseTree);
    if (!(await capture('docker', ['image', 'ls', '-q', JUDGE_IMAGE]))) await build(JUDGE_IMAGE, 'worker/judge/Dockerfile', ROOT);

    const [dockerInfo, judgeImageId] = await Promise.all([
      capture('docker', ['info', '--format', '{{json .}}']).then((text) => JSON.parse(text)),
      capture('docker', ['image', 'inspect', JUDGE_IMAGE, '--format', '{{.Id}}']),
    ]);
    const environment = {
      date: new Date().toISOString(),
      cpuModel: os.cpus()[0].model.trim(),
      hostLogicalCpus: os.cpus().length,
      hostMemoryGb: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
      dockerCpus: dockerInfo.NCPU as number,
      dockerMemoryGb: Number((dockerInfo.MemTotal / 1024 ** 3).toFixed(1)),
      os: `${os.version()} ${os.release()}`,
      dockerVersion: `${dockerInfo.ServerVersion} (${dockerInfo.OperatingSystem}, kernel ${dockerInfo.KernelVersion})`,
      node: process.version,
      baseRef: BASE_REF,
      baseCommit: baseSha,
      branchCommit: branchSha + (dirty ? ' + uncommitted changes' : ''),
      judgeImageId,
      otherRunningContainers: others.length, // a count only: names may be private
    };

    log('starting the stack and seeding it...');
    await compose('up', '-d', '--wait', 'mongo', 'redis', 'minio', 'api');
    await compose('exec', '-T', 'api', 'node', 'api/dist/scripts/seed.js');

    // Children run in workDir with every address set explicitly, so that no .env file in the
    // repo (dotenv reads the working directory's) can point them at another server.
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      BASE_URL: baseUrl.origin,
      REDIS_TUNNEL_URL: `redis://127.0.0.1:${redisPort}`,
      MONGO_URI: 'mongodb://127.0.0.1:1/unused',
      BOT_TOKENS_PATH: join(workDir, 'bot-tokens.json'),
    };
    const tsx = (script: string, args: string[], env: NodeJS.ProcessEnv, onLine?: (line: string) => void) =>
      run(process.execPath, ['--import', TSX_LOADER, join(ROOT, script), ...args], { cwd: workDir, env: { ...childEnv, ...env }, onLine });

    log(`registering ${BOTS} bots...`);
    for (let count = AUTH_BATCH; ; count = Math.min(count + AUTH_BATCH, BOTS)) {
      await resetRedis(); // the auth rate limit would otherwise make this take 15 minutes
      await tsx('scripts/seed-bots.ts', [], { BOT_COUNT: String(count) });
      if (count === BOTS) break;
    }
    // Same accounts as api/src/scripts/seed.ts, in a database that only exists for this benchmark.
    const admin = await api(baseUrl.origin, 'POST', '/api/auth/login', { body: { handle: 'admin', password: 'DemoPass123' } });
    const contests = (await api(baseUrl.origin, 'GET', '/api/contests')).body.contests as { _id: string; slug: string }[];
    const demoId = contests.find((c) => c.slug === 'demo-live-contest')!._id;
    const { problemIds } = (await api(baseUrl.origin, 'GET', `/api/admin/contests/${demoId}`, { cookie: admin.cookie })).body;

    const runs: BenchmarkRun[] = [];
    const rawRuns: unknown[] = [];
    let transcript = '';
    const resultsDir = join(ROOT, 'scripts/results');
    mkdirSync(resultsDir, { recursive: true });
    const name = join(resultsDir, `local-benchmark-${environment.date.slice(0, 10)}${FULL ? '' : '-trial'}`);
    let outputBase = arg('out') ?? name;
    for (let n = 2; !arg('out') && existsSync(`${outputBase}.txt`); n++) outputBase = `${name}-${n}`;

    const total = ROUNDS * 3;
    log(`\n${total} runs of ${MINUTES} min plus about 1 min of setup and warm-up each, and however long each queue takes to drain`);
    const startedAt = Date.now();

    for (let round = 1; round <= ROUNDS; round++) {
      for (const id of ROUND_ORDERS[(round - 1) % ROUND_ORDERS.length]) {
        const setup = setups[id];
        const runStart = Date.now();
        log(`\n[${runs.length + 1}/${total}] round ${round}, ${id}: ${setup.label}`);

        let analysed: BenchmarkRun;
        let output: string;
        let result: LoadWindowResult | undefined;
        let memory: ReturnType<typeof watchMemory> | undefined;
        try {
          // Same starting state every time: no worker, empty Redis, no earlier submissions.
          await compose('rm', '-sf', 'worker');
          await resetRedis();
          await compose('exec', '-T', 'mongo', 'mongosh', '--quiet', 'codearena', '--eval', 'db.submissions.deleteMany({})');
          configureStack(Number(baseUrl.port), redisPort, setup.image, setup.concurrency);
          await compose('up', '-d', '--no-deps', '--force-recreate', 'worker');
          await waitForWorker(baseUrl.origin);
          memory = watchMemory((await compose('ps', '-q', 'worker')).trim());

          const slug = `bench-r${round}-${id.toLowerCase()}`;
          const startAt = Date.now() + REGISTRATION_SECONDS * 1000; // registration closes when it starts
          await api(baseUrl.origin, 'POST', '/api/admin/contests', {
            cookie: admin.cookie,
            body: {
              title: slug,
              slug,
              problemIds,
              startAt: new Date(startAt).toISOString(),
              endAt: new Date(startAt + 6 * 3_600_000).toISOString(),
            },
          });

          const resultPath = join(workDir, `${slug}.json`);
          output = await tsx(
            'api/src/scripts/simulate-contest.ts',
            ['--load', `--contest=${slug}`],
            {
              LOAD_DURATION_MINUTES: String(MINUTES),
              LOAD_MAX_INFLIGHT_PER_BOT: '3',
              LOAD_WARMUP_COUNT: String(WARMUP_SUBMISSIONS),
              LOAD_SEED: String(round), // the same submissions for A, B and C within a round
              OFFICIAL_BOT_OFFSET: '0',
              LOAD_RESULT_PATH: resultPath,
              VERDICT_SAFETY_NET_MS: String(10 * 60_000),
            },
            (line) => {
              if (/warn|error|rate limited|warm-up \d/i.test(line)) log(`  ${line.trim()}`);
            },
          );
          result = JSON.parse(readFileSync(resultPath, 'utf8')) as LoadWindowResult;
          analysed = analyseRun(round, id, result, memory.stop());
        } catch (err) {
          const runMemory = memory?.stop() ?? { workerPeakMemoryMb: null, hostMinFreeMemoryMb: os.freemem() / 1048576 };
          if (isInterrupted()) throw err;
          output = err instanceof Error ? err.message : String(err);
          analysed = failedRun(round, id, 'see the output below', runMemory);
        }

        runs.push(analysed);
        const wallSeconds = Math.round((Date.now() - runStart) / 1000);
        // One compact array per submission: [problem, solution kind, verdict, latency ms].
        rawRuns.push({ ...analysed, wallSeconds, submissions: (result?.outcomes ?? []).map((o) => [o.slug, o.kind, o.verdict, o.latencyMs]) });
        transcript += `\n##### round ${round}, setup ${id}: ${setup.label} (${wallSeconds}s in total)\n`;
        transcript += lines(output).filter((line) => !line.includes('[in-flight')).join('\n') + '\n';

        const labels = { A: setups.A.label, B: setups.B.label, C: setups.C.label };
        const limited = runs.filter(botsWereTheLimit);
        const report = [
          `Local judge benchmark: ${ROUNDS} round(s), ${MINUTES}-minute window, ${BOTS} bots x 3 in flight, ~70/20/10 AC/WA/TLE`,
          runs.length < total ? `INCOMPLETE: ${runs.length} of ${total} runs` : 'complete',
          '',
          JSON.stringify(environment, null, 2),
          '',
          'Every run:',
          runsTable(runs),
          '',
          'Medians of the valid runs:',
          medianTable(runs, labels),
          '',
          limited.length
            ? `The bots' submission rate, not the worker, was the limit in: ${limited.map((r) => `round ${r.round} ${r.setup}`).join(', ')}`
            : 'The worker always had jobs waiting, so it was the limit in every run (not the bots).',
        ].join('\n');
        // Rewritten after every run, so an interrupted benchmark still leaves its results.
        writeFileSync(`${outputBase}.txt`, `${report}\n\nLoad tool output per run, without its in-flight progress lines:\n${transcript}`);
        writeFileSync(`${outputBase}.json`, JSON.stringify({ environment, minutes: MINUTES, setups: labels, runs: rawRuns }) + '\n');

        log(
          `  ${analysed.verdictsPerMin?.toFixed(1) ?? 'no'} verdicts/min, ${analysed.invalidReasons.length ? `INVALID: ${analysed.invalidReasons.join(', ')}` : 'valid'}, ` +
            `${analysed.falseRuntimeErrors} false RE, took ${wallSeconds}s`,
        );
        const remaining = ((Date.now() - startedAt) / runs.length) * (total - runs.length);
        if (runs.length < total) log(`  about ${Math.ceil(remaining / 60_000)} min left`);
        else log(`\n${report}\n\nsaved to ${outputBase}.txt and .json`);
      }
    }
  } finally {
    await cleanup();
  }
}

await runMain(main);

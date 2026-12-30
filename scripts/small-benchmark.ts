// Resumable before/after benchmark of the judge worker for a small machine (2 cores, 8 GB):
//
//   A. the worker before the reusable sandbox (OLD_WORKER_SHA), concurrency 1
//   B. the worker of this checkout, JUDGE_CONCURRENCY=1
//   C. the worker of this checkout, JUDGE_CONCURRENCY=2
//
//   npm run benchmark:small                      # start, or continue the last unfinished one
//   npm run benchmark:small -- --trial           # one short round and an estimate of the full time
//   npm run benchmark:small -- --retry-failed    # also repeat failed runs (they stay in the report)
//   npm run benchmark:small -- --new             # don't continue an unfinished one
//   npm run benchmark:small -- --cleanup         # remove what a force-killed benchmark left behind
//
// Each run judges the same 30 submissions in the same order, queued before the worker starts.
// Runs only MongoDB, Redis, storage and one worker, in the isolated stack of bench/stack.ts:
// submissions are written to MongoDB and queued directly. Results are saved after every run to
// scripts/results/small-benchmark-<date>.json and .md. The stack, images and worktree are removed at the
// end, on failure and on Ctrl+C; only the judge image is kept.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import mongoose from 'mongoose';
import type { SetupId } from '../api/src/scripts/benchmarkReport.js';
import {
  FULL_ROUNDS,
  estimateFullMs,
  isWrong,
  pendingRuns,
  planRuns,
  renderSummary,
  submissionOrder,
  type JudgedSubmission,
  type Kind,
  type MachineState,
  type Phase,
  type PlannedRun,
  type SmallResults,
  type SmallRun,
} from '../api/src/scripts/smallBenchmarkReport.js';
import { Problem } from '../api/src/models/Problem.js';
import { Submission } from '../api/src/models/Submission.js';
import { User } from '../api/src/models/User.js';
import {
  BASE_WORKER_IMAGE,
  BRANCH_WORKER_IMAGE,
  JUDGE_IMAGE,
  JUDGE_LABEL,
  OLD_WORKER_SHA,
  ROOT,
  TEMP_PREFIX,
  TEMP_ROOT,
  TSX_LOADER,
  assertLocalDocker,
  assertNoLeftovers,
  capture,
  cleanup,
  compose,
  configureStack,
  isInterrupted,
  lines,
  log,
  resetRedis,
  run,
  runMain,
  sleep,
} from './bench/stack.js';
import { STEPS, buildImage, createOldWorkerTree, readTimings } from './bench/timedWorkers.js';

const API_PORT = 13001; // unused here, but the compose file needs a value
const REDIS_PORT = 13002; // MongoDB and storage use the next two, see configureStack
const SLUGS = ['is-prime', 'longest-increasing-subsequence', 'two-sum'];
const SYNTHETIC_SLUG = 'synthetic-50-tests';
const SYNTHETIC_TESTS = 50;
const FULL_SUBMISSIONS: Record<Phase, number> = { main: 30, synthetic: 3 };
const TRIAL_SUBMISSIONS: Record<Phase, number> = { main: 10, synthetic: 1 }; // 10 has the same mix as 30
const REQUIRED_MEMORY_MB = 2048;
const MEMORY_WAIT_MS = 5 * 60_000;
const STALL_MS = 10 * 60_000; // no job finished for this long: the run has failed
const MAX_FAILURES_IN_A_ROW = 3;

const flag = (name: string) => process.argv.includes(`--${name}`);
const TRIAL = flag('trial');
const RETRY_FAILED = flag('retry-failed');
const SUBMISSIONS = TRIAL ? TRIAL_SUBMISSIONS : FULL_SUBMISSIONS;
const ROUNDS = TRIAL ? 1 : FULL_ROUNDS;
const PLAN = planRuns(ROUNDS, !TRIAL);
const RESULTS_DIR = join(ROOT, 'scripts/results');

const SETUPS: Record<SetupId, { image: string; concurrency: number }> = {
  A: { image: BASE_WORKER_IMAGE, concurrency: 1 },
  B: { image: BRANCH_WORKER_IMAGE, concurrency: 1 },
  C: { image: BRANCH_WORKER_IMAGE, concurrency: 2 },
};

interface SavedResults extends SmallResults {
  /** Everything that must stay the same for runs of two sessions to be comparable. */
  identity: Record<string, string>;
}

const minutes = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))} min`;
const firstLine = (err: unknown) => (err instanceof Error ? err.message : String(err)).split('\n')[0];
const runName = (r: PlannedRun) => `${r.phase}, ${r.round ? `round ${r.round}` : 'warm-up'}, ${r.setup}`;

// --- Machine -----------------------------------------------------------------------------------

/** Values of a /proc file with "name number" lines; empty where there is no /proc. */
function procValues(path: string): Record<string, number> {
  if (!existsSync(path)) return {};
  return Object.fromEntries([...readFileSync(path, 'utf8').matchAll(/^(\w+):?\s+(\d+)/gm)].map(([, name, value]) => [name, Number(value)]));
}

function machineState(): MachineState {
  const info = procValues('/proc/meminfo');
  const mb = (kb: number | undefined, fallback: number) => Math.round(kb === undefined ? fallback / 1048576 : kb / 1024);
  return {
    availableMemoryMb: mb(info.MemAvailable, os.freemem()),
    freeMemoryMb: mb(info.MemFree, os.freemem()),
    swapTotalMb: mb(info.SwapTotal, 0),
    swapUsedMb: mb(info.SwapTotal === undefined ? undefined : info.SwapTotal - info.SwapFree, 0),
    load1: os.loadavg()[0],
  };
}

function swappedPages(): number {
  const stat = procValues('/proc/vmstat');
  return (stat.pswpin ?? 0) + (stat.pswpout ?? 0);
}

async function pause(ms: number): Promise<void> {
  if (isInterrupted()) throw new Error('interrupted');
  await sleep(ms);
  if (isInterrupted()) throw new Error('interrupted');
}

async function requireMemory(): Promise<void> {
  for (const deadline = Date.now() + MEMORY_WAIT_MS; ; await pause(5000)) {
    const { availableMemoryMb } = machineState();
    if (availableMemoryMb >= REQUIRED_MEMORY_MB) return;
    if (Date.now() > deadline) {
      throw new Error(`only ${availableMemoryMb} MB of memory is available and each run needs ${REQUIRED_MEMORY_MB} MB. Close other programs, then run the same command to continue.`);
    }
    status = `waiting for ${REQUIRED_MEMORY_MB} MB of free memory, ${availableMemoryMb} MB now`;
  }
}

// --- Results files -----------------------------------------------------------------------------

function save(base: string, results: SavedResults): void {
  const write = (path: string, text: string) => {
    // Renamed into place, so that being killed here can't leave half a file.
    writeFileSync(`${path}.tmp`, text);
    renameSync(`${path}.tmp`, path);
  };
  write(`${base}.json`, JSON.stringify(results) + '\n');
  write(`${base}.md`, renderSummary(results, STEPS));
}

/** The newest results file of this kind if it still has runs to do, otherwise a new one. */
function openResults(identity: Record<string, string>, environment: SmallResults['environment']): { base: string; results: SavedResults } {
  mkdirSync(RESULTS_DIR, { recursive: true });
  const prefix = TRIAL ? 'small-benchmark-trial-' : 'small-benchmark-';
  const newest = readdirSync(RESULTS_DIR)
    .filter((name) => name.startsWith(prefix) && /^\d.*\.json$/.test(name.slice(prefix.length)))
    .map((name) => join(RESULTS_DIR, name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  if (newest && !flag('new')) {
    const results = JSON.parse(readFileSync(newest, 'utf8')) as SavedResults;
    if (pendingRuns(PLAN, results.runs, RETRY_FAILED).length) {
      const changed = Object.keys(identity).filter((key) => identity[key] !== results.identity[key]);
      if (changed.length) {
        throw new Error(
          `${newest} is unfinished but can't be continued, because its runs would not be comparable. Changed since:\n` +
            changed.map((key) => `  ${key}: ${results.identity[key]} -> ${identity[key]}`).join('\n') +
            '\nUse --new to start over; the old file is kept.',
        );
      }
      log(`continuing ${newest}: ${results.runs.length} run(s) already recorded`);
      return { base: newest.slice(0, -'.json'.length), results };
    }
  }
  const name = join(RESULTS_DIR, `${prefix}${new Date().toISOString().slice(0, 10)}`);
  let base = name;
  for (let n = 2; existsSync(`${base}.json`); n++) base = `${name}-${n}`;
  return { base, results: { trial: TRIAL, rounds: ROUNDS, submissionsPerRun: SUBMISSIONS, environment, identity, runs: [] } };
}

// --- Progress ----------------------------------------------------------------------------------

let status = 'starting';
const startedAt = Date.now();

/** Average duration so far of the same setup's runs; null until each remaining one has a basis. */
function remainingMs(runs: SmallRun[], pending: PlannedRun[]): { ms: number; complete: boolean } {
  let ms = 0;
  let complete = true;
  for (const { phase, setup } of pending) {
    const same = runs.filter((r) => r.phase === phase && r.setup === setup && r.error === undefined);
    if (same.length) ms += same.reduce((total, r) => total + r.wallMs, 0) / same.length;
    else complete = false;
  }
  return { ms, complete };
}

// --- The benchmark -----------------------------------------------------------------------------

/** 50 small tests for the is-prime solution: numbers from 0 up to about 6 million. */
async function seedSyntheticProblem(): Promise<void> {
  const { PutObjectCommand } = await import('@aws-sdk/client-s3');
  const { s3, BUCKET } = await import('../api/src/storage.js');
  const isPrime = (n: number) => {
    if (n < 2) return false;
    for (let i = 2; i * i <= n; i++) if (n % i === 0) return false;
    return true;
  };
  const testcases = [];
  for (let i = 0; i < SYNTHETIC_TESTS; i++) {
    const n = i ** 4 + i;
    const key = String(i + 1).padStart(2, '0');
    const [inputKey, outputKey] = ['in', 'out'].map((ext) => `problems/${SYNTHETIC_SLUG}/tests/${key}.${ext}`);
    const [input, output] = [`${n}\n`, `${isPrime(n) ? 'YES' : 'NO'}\n`];
    await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: inputKey, Body: input }));
    await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: outputKey, Body: output }));
    const [inputSha256, outputSha256] = [input, output].map((text) => createHash('sha256').update(text).digest('hex'));
    testcases.push({ key, inputKey, outputKey, inputSha256, outputSha256 }); // like seed.ts
  }
  s3.destroy();
  await Problem.create({
    slug: SYNTHETIC_SLUG,
    title: 'Synthetic: 50 tests',
    statementMd: 'Only for scripts/small-benchmark.ts.',
    difficulty: 'easy',
    timeLimitMs: 1000,
    memoryLimitMb: 256,
    testcases,
  });
}

const solution = (slug: string, kind: Kind) => readFileSync(join(ROOT, `scripts/solutions/${slug}.${kind.toLowerCase()}.cpp`), 'utf8');

function workload(phase: Phase): { slug: string; kind: Kind; code: string }[] {
  if (phase === 'main') return submissionOrder(SLUGS, SUBMISSIONS.main).map((s) => ({ ...s, code: solution(s.slug, s.kind) }));
  return Array.from({ length: SUBMISSIONS.synthetic }, () => ({ slug: SYNTHETIC_SLUG, kind: 'AC', code: solution('is-prime', 'AC') }));
}

async function main(): Promise<void> {
  await assertLocalDocker();
  if (flag('cleanup')) {
    await cleanup();
    return;
  }
  await assertNoLeftovers();

  const git = (...args: string[]) => capture('git', args);
  const measured = ['worker', 'problems', 'scripts/solutions', 'scripts/bench', 'package-lock.json'];
  const dirty = await git('status', '--porcelain', '--', ...measured);
  // The trial measures nothing that is kept, so it may run before the commit.
  if (dirty && !TRIAL) throw new Error(`commit or stash these first, so that the results belong to a known version:\n${dirty}`);
  const headCommit = (await git('rev-parse', 'HEAD')) + (dirty ? ' + uncommitted changes' : '');
  const others = lines(await capture('docker', ['ps', '--format', '{{.Names}} ({{.Image}})']));
  if (others.length) log(`[warn] other containers are running and may affect the results; they are not touched:\n  ${others.join('\n  ')}`);

  const workDir = mkdtempSync(join(TEMP_ROOT, TEMP_PREFIX));
  configureStack(API_PORT, REDIS_PORT, BRANCH_WORKER_IMAGE, 1);
  let closeQueues: (() => Promise<void>) | undefined;
  let saved: string | undefined;
  const ticker = setInterval(() => log(`[${minutes(Date.now() - startedAt)}] ${status}`), 60_000);

  try {
    status = 'building the worker images';
    log(`building the workers (A: ${OLD_WORKER_SHA.slice(0, 7)} plus step timing, B and C: ${headCommit.slice(0, 7)})...`);
    const oldTree = await createOldWorkerTree(workDir);
    const builds = await Promise.allSettled([
      buildImage(BRANCH_WORKER_IMAGE, 'worker/Dockerfile', ROOT),
      buildImage(BASE_WORKER_IMAGE, 'worker/Dockerfile', oldTree),
    ]);
    for (const build of builds) if (build.status === 'rejected') throw build.reason;
    if (!(await capture('docker', ['image', 'ls', '-q', JUDGE_IMAGE]))) await buildImage(JUDGE_IMAGE, 'worker/judge/Dockerfile', ROOT);

    const [dockerVersion, judgeImage, workerTree, benchTree] = await Promise.all([
      capture('docker', ['info', '--format', '{{.ServerVersion}} ({{.OperatingSystem}}, kernel {{.KernelVersion}})']),
      capture('docker', ['image', 'inspect', JUDGE_IMAGE, '--format', '{{.Id}}']),
      git('rev-parse', 'HEAD:worker'),
      git('rev-parse', 'HEAD:scripts/bench'),
    ]);
    const cpuModel = os.cpus()[0].model.trim();
    const problems = await git('rev-parse', 'HEAD:problems');
    const submissions = createHash('sha256').update(JSON.stringify([workload('main'), workload('synthetic'), PLAN])).digest('hex');
    const identity = { cpuModel, cpus: String(os.cpus().length), oldCommit: OLD_WORKER_SHA, workerTree, benchTree, problems, submissions, judgeImage };
    const { base, results } = openResults(identity, {
      cpuModel,
      cpus: os.cpus().length,
      memoryMb: Math.round(os.totalmem() / 1048576),
      swapMb: machineState().swapTotalMb,
      dockerVersion,
      node: process.version,
      'commit of A': OLD_WORKER_SHA,
      'commit of B and C': headCommit,
      judgeImage,
      'other running containers at the start': others.length,
    });

    status = 'starting and seeding the stack';
    log('starting MongoDB, Redis and storage, and seeding...');
    await compose('up', '-d', '--wait', 'mongo', 'redis', 'minio');
    // Set before queue.ts and storage.ts are loaded, which read them on import.
    process.env.REDIS_URL = `redis://127.0.0.1:${REDIS_PORT}`;
    process.env.MINIO_ENDPOINT = `http://127.0.0.1:${REDIS_PORT + 2}`;
    Object.assign(process.env, { MINIO_ACCESS_KEY: 'minioadmin', MINIO_SECRET_KEY: 'minioadmin', MINIO_BUCKET: 'codearena' });
    const mongoUri = `mongodb://127.0.0.1:${REDIS_PORT + 1}/codearena`;
    // Runs in workDir, so that no .env file in the repo can point it at another server.
    await run(process.execPath, ['--import', TSX_LOADER, join(ROOT, 'api/src/scripts/seed.ts')], {
      cwd: workDir,
      env: { ...process.env, MONGO_URI: mongoUri, JWT_SECRET: 'unused', GEMINI_API_KEY: 'unused', INTEGRITY_ANALYSIS_ENABLED: 'false' },
    });
    const queues = await import('../api/src/queue.js');
    closeQueues = queues.closeQueues;
    // Without a listener, a lost connection would end the process before its cleanup.
    for (const queue of [queues.submissionsQueue, queues.runsQueue, queues.integrityQueue]) {
      queue.on('error', (err) => log(`[warn] queue connection: ${firstLine(err)}`));
    }
    await mongoose.connect(mongoUri);
    await seedSyntheticProblem();
    const user = await User.findOne({ handle: 'alice' }).orFail();
    const problemIds = new Map((await Problem.find()).map((p) => [p.slug, p._id]));
    const setupMs = Date.now() - startedAt;

    const oneRun = async (planned: PlannedRun, name: string): Promise<SmallRun> => {
      const setup = SETUPS[planned.setup];
      const jobs = workload(planned.phase);
      const ids: string[] = [];
      const wallStart = Date.now();
      // The same starting state every time. A failed run may have left judge containers behind.
      await compose('rm', '-sf', 'worker');
      const stale = lines(await capture('docker', ['ps', '-aq', '--filter', `label=${JUDGE_LABEL}`]));
      if (stale.length) await capture('docker', ['rm', '-f', ...stale]);
      await requireMemory();

      const before = machineState();
      const swappedBefore = swappedPages();
      let minAvailableMemoryMb = before.availableMemoryMb;
      const sampler = setInterval(() => (minAvailableMemoryMb = Math.min(minAvailableMemoryMb, machineState().availableMemoryMb)), 1000);

      /** What is known about every submission, whether or not the run got to its end. */
      const collect = async () => {
        const [documents, logged, queued] = await Promise.all([
          Submission.find({ _id: { $in: ids } }),
          readTimings(),
          Promise.all(ids.map((id) => queues.submissionsQueue.getJob(id))),
        ]);
        const starts: number[] = [];
        const verdictTimes: number[] = [];
        const submissions = jobs.map(({ slug, kind }, i): JudgedSubmission => {
          const document = documents.find((d) => d.id === ids[i]);
          const job = queued[i];
          const attempts = logged.filter((entry) => entry.submissionId === ids[i]);
          // processedOn is that of the last attempt, the log has every one that ended.
          starts.push(...attempts.map((entry) => entry.time - entry.totalMs));
          if (job?.processedOn) starts.push(job.processedOn);
          if (document) verdictTimes.push(document.updatedAt.getTime());
          return {
            n: i + 1,
            slug,
            expected: kind,
            verdict: document?.status ?? 'queued',
            attempts: Math.max(job?.attemptsStarted ?? 0, attempts.length),
            failedTestIndex: document?.failedTestIndex ?? undefined,
            execTimeMs: document?.execTimeMs ?? undefined,
            compileError: document?.compileError?.slice(0, 1000),
            jobError: job?.failedReason || undefined,
            totalMs: attempts.at(-1)?.totalMs ?? null,
            steps: attempts.at(-1)?.steps ?? {},
          };
        });
        return { submissions, batchMs: Math.round(Math.max(...verdictTimes) - Math.min(...starts)) };
      };

      let error: string | undefined;
      let submissions: JudgedSubmission[] = [];
      let batchMs: number | null = null;
      try {
        await resetRedis();
        await Submission.deleteMany({});
        for (const { slug, code } of jobs) {
          const submission = await Submission.create({
            userId: user._id,
            problemId: problemIds.get(slug),
            code,
            language: 'cpp',
            idempotencyKey: randomUUID(), // unique per user, as from the submit route
          });
          ids.push(submission.id);
        }
        await queues.submissionsQueue.addBulk(ids.map((id) => ({ name: 'judge', data: { submissionId: id }, opts: { jobId: id, removeOnComplete: false, removeOnFail: false } }))); // finished jobs are counted and read below
        configureStack(API_PORT, REDIS_PORT, setup.image, setup.concurrency);
        await compose('up', '-d', '--no-deps', '--force-recreate', 'worker');
        const worker = (await compose('ps', '-q', 'worker')).trim();

        let finished = -1;
        for (let changedAt = Date.now(), checks = 0; finished < jobs.length; checks++) {
          await pause(1000);
          const counts = await queues.submissionsQueue.getJobCounts('completed', 'failed');
          const now = counts.completed + counts.failed;
          if (now !== finished) [finished, changedAt] = [now, Date.now()];
          status = `${name}: ${finished}/${jobs.length} judged`;
          if (Date.now() - changedAt > STALL_MS) throw new Error(`no job finished for ${minutes(STALL_MS)}`);
          if (checks % 10 === 9 && (await capture('docker', ['inspect', '-f', '{{.State.Running}}', worker])) !== 'true') {
            throw new Error(`the worker stopped\n${await compose('logs', '--tail', '20', 'worker')}`);
          }
        }
        ({ submissions, batchMs } = await collect());
        const unfinished = submissions.filter((s) => ['queued', 'running'].includes(s.verdict)).length;
        if (unfinished) throw new Error(`${unfinished} submission(s) got no verdict`);
      } catch (err) {
        if (isInterrupted()) throw err; // not a result: the run is repeated when continuing
        error = err instanceof Error ? err.message : String(err);
        batchMs = null;
        submissions = (await collect().catch(() => undefined))?.submissions ?? submissions;
      } finally {
        clearInterval(sampler);
      }
      return {
        ...planned,
        startedAt: new Date(wallStart).toISOString(),
        headCommit,
        error,
        batchMs,
        wallMs: Date.now() - wallStart,
        before,
        minAvailableMemoryMb,
        swappedPages: swappedPages() - swappedBefore,
        submissions,
      };
    };

    const pending = pendingRuns(PLAN, results.runs, RETRY_FAILED);
    log(`${pending.length} run(s) to do; results go to ${base}.json and .md`);
    let failuresInARow = 0;
    for (const [i, planned] of pending.entries()) {
      const { ms, complete } = remainingMs(results.runs, pending.slice(i));
      const left = ms ? `, ${complete ? 'about' : 'at least'} ${minutes(ms)} left` : '';
      const name = `run ${PLAN.length - pending.length + i + 1}/${PLAN.length} (${runName(planned)})${left}`;
      status = name;
      const result = await oneRun(planned, name);
      results.runs.push(result);
      save(base, results);
      saved = base;

      const wrong = result.submissions.filter(isWrong);
      log(
        `${name}: ${result.batchMs === null ? `FAILED: ${result.error}` : `${(result.batchMs / 1000).toFixed(1)} s`}` +
          (wrong.length ? `, WRONG VERDICTS: ${wrong.map((s) => `#${s.n} ${s.slug} ${s.verdict} instead of ${s.expected}`).join(', ')}` : ''),
      );
      failuresInARow = result.error === undefined ? 0 : failuresInARow + 1;
      if (failuresInARow === MAX_FAILURES_IN_A_ROW) {
        throw new Error(`${failuresInARow} runs in a row failed. Fix the cause, then repeat them with --retry-failed.`);
      }
    }

    if (TRIAL) {
      const estimate = estimateFullMs(results, FULL_SUBMISSIONS, setupMs);
      log(estimate === null ? '\nno estimate: a trial run failed' : `\nestimated time of the full benchmark: about ${minutes(estimate)}`);
    }
  } finally {
    clearInterval(ticker);
    if (saved) log(`\nresults saved to ${saved}.json and .md`);
    // Bounded: closing waits for a server that may be the thing that failed.
    await Promise.race([Promise.allSettled([closeQueues?.(), mongoose.disconnect()]), sleep(5000)]);
    await cleanup();
  }
}

// An error outside main()'s own flow must still lead to the cleanup: treat it like a Ctrl+C.
for (const event of ['uncaughtException', 'unhandledRejection'] as const) {
  process.on(event, (err: unknown) => {
    console.error(`unexpected error: ${err instanceof Error ? err.stack : err}`);
    process.kill(process.pid, 'SIGTERM');
  });
}
await runMain(main);
process.exit(); // with the exit code runMain set, even if a connection is still open

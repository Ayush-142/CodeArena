// Where the old and the new judge worker spend their time, step by step:
//
//   npm run timings:local
//   npm run timings:local -- --from=<file>.json    # print the table of an earlier run again
//
// Judges 10 correct submissions one at a time on each version (concurrency 1), reads the
// "submission timings" line each worker logs (worker/src/timings.ts), and prints the median of
// every step. The old worker has no such line, so it is built from a temporary worktree of
// OLD_WORKER_SHA with scripts/bench/old-worker-timings.patch applied; the patch only adds timing.
//
// Runs MongoDB, Redis, storage and one worker in the isolated stack of scripts/bench/stack.ts.
// Submissions are written to MongoDB and queued directly: no API, bots or contest.
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import mongoose from 'mongoose';
import { median } from '../api/src/scripts/benchmarkReport.js';
import { Problem } from '../api/src/models/Problem.js';
import { Submission } from '../api/src/models/Submission.js';
import { User } from '../api/src/models/User.js';
import type { JudgeStep, StepDurations } from '../worker/src/timings.js';
import {
  API_IMAGE,
  BASE_WORKER_IMAGE,
  BRANCH_WORKER_IMAGE,
  JUDGE_IMAGE,
  OLD_WORKER_SHA,
  ROOT,
  TEMP_PREFIX,
  TEMP_ROOT,
  arg,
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

const API_PORT = 13001; // unused here, but the compose file needs a value
const REDIS_PORT = 13002;
const MONGO_PORT = REDIS_PORT + 1; // see configureStack
const SLUGS = ['is-prime', 'longest-increasing-subsequence', 'two-sum'];
// The versions take turns, so that a machine getting slower or faster affects both alike. Block n
// of each version judges the same submissions.
const BLOCKS = ['A', 'B', 'B', 'A'] as const;
const PER_BLOCK = 5;
const JOB_TIMEOUT_MS = 180_000;

const STEPS: [JudgeStep, string][] = [
  ['mongo', 'MongoDB'],
  ['testFiles', 'test-file fetch'],
  ['compileCreate', 'compile container: create'],
  ['compileStart', 'compile container: start'],
  ['copySource', 'copy source in'],
  ['compile', 'compile (g++)'],
  ['copyBinaryOut', 'copy binary out'],
  ['compileCleanup', 'compile container: remove'],
  ['runCreate', 'run container: create'],
  ['runStart', 'run container: start'],
  ['copyBinaryIn', 'copy binary in'],
  ['copyInput', 'test: copy input'],
  ['exec', 'test: exec'],
  ['inspect', 'test: inspect'],
  ['runCleanup', 'run container: remove'],
  ['redis', 'Redis publish and metrics'],
  ['scoring', 'contest scoring'],
];

type Version = 'A' | 'B';
interface Timed {
  version: Version;
  block: number;
  slug: string;
  tests: number;
  verdict: string;
  execTimeMs?: number;
  queueWaitMs: number;
  totalMs: number;
  steps: StepDurations;
}
interface Results {
  old: string;
  new: string;
  dirty: boolean;
  blocks: { version: Version; freeMemoryMb: number }[];
  submissions: Timed[];
}

const sum = (values: number[] = []) => values.reduce((total, ms) => total + ms, 0);

function report(all: Timed[]): string {
  const cell = (value: number | null, digits = 0) => (value === null ? '-' : value.toFixed(digits));
  const rows: string[][] = [['step', 'A calls', 'A ms', 'A ms/call', 'B calls', 'B ms', 'B ms/call', 'B - A ms']];
  const add = (label: string, pick: (t: Timed) => number[]) => {
    const row = [label];
    const totals: number[] = [];
    for (const version of ['A', 'B'] as const) {
      const timed = all.filter((t) => t.version === version).map(pick);
      totals.push(median(timed.map(sum)) ?? 0);
      row.push(cell(median(timed.map((calls) => calls.length))), cell(totals.at(-1)!), cell(median(timed.flat())));
    }
    rows.push([...row, cell(totals[1] - totals[0])]);
  };
  add('queue wait', (t) => [t.queueWaitMs]);
  for (const [step, label] of STEPS) add(label, (t) => t.steps[step] ?? []);
  add('other (not timed)', (t) => [t.totalMs - sum(Object.values(t.steps).flat())]);
  add('TOTAL (without queue wait)', (t) => [t.totalMs]);
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
  return rows.map((row) => row.map((c, i) => (i ? c.padStart(widths[i]) : c.padEnd(widths[i]))).join('  ')).join('\n');
}

function summary(results: Results): string {
  const { submissions, blocks } = results;
  // Another verdict means a different amount of work, so it would distort the medians.
  const accepted = submissions.filter((t) => t.verdict === 'AC');
  const other = submissions.filter((t) => t.verdict !== 'AC');
  const seconds = (version: Version) => {
    const totals = accepted.filter((t) => t.version === version).map((t) => t.totalMs / 1000);
    return `${totals.length} submissions, ${Math.min(...totals).toFixed(1)}-${Math.max(...totals).toFixed(1)} s`;
  };
  return [
    'Median time per step of correct submissions, judged one at a time',
    `A: old worker ${results.old} (${seconds('A')})`,
    `B: this worker ${results.new}${results.dirty ? ' + uncommitted changes' : ''} (${seconds('B')})`,
    `Host memory free at the start of each block: ${blocks.map((b) => `${b.version} ${b.freeMemoryMb} MB`).join(', ')}`,
    `Wrong verdicts, left out of the medians: ${other.map((t) => `${t.version} ${t.slug} ${t.verdict} after ${(t.totalMs / 1000).toFixed(1)} s`).join(', ') || 'none'}`,
    '',
    report(accepted),
    '',
    '"ms" adds up all calls of a step in one submission; each cell is its own median, so columns',
    'do not add up exactly.',
  ].join('\n');
}

async function main(): Promise<void> {
  const from = arg('from');
  if (from) {
    log(summary(JSON.parse(readFileSync(from, 'utf8')) as Results));
    return;
  }
  await assertLocalDocker();
  await assertNoLeftovers();
  const head = await capture('git', ['rev-parse', 'HEAD']);
  const dirty = await capture('git', ['status', '--porcelain', '--', 'worker']);
  const workDir = mkdtempSync(join(TEMP_ROOT, TEMP_PREFIX));
  configureStack(API_PORT, REDIS_PORT, BRANCH_WORKER_IMAGE, 1);
  let closeQueues: (() => Promise<void>) | undefined;

  try {
    log(`building images (A: ${OLD_WORKER_SHA.slice(0, 7)} plus timing, B: ${head.slice(0, 7)}${dirty ? ' + uncommitted changes' : ''})...`);
    const oldTree = join(workDir, 'base');
    await capture('git', ['-c', 'core.autocrlf=false', 'worktree', 'add', '--detach', oldTree, OLD_WORKER_SHA]);
    await capture('git', ['apply', join(ROOT, 'scripts/bench/old-worker-timings.patch')], oldTree);
    copyFileSync(join(ROOT, 'worker/src/timings.ts'), join(oldTree, 'worker/src/timings.ts'));
    const build = (tag: string, dockerfile: string, context: string) =>
      run('docker', ['build', '-t', tag, '-f', join(context, dockerfile), context]);
    await build(API_IMAGE, 'api/Dockerfile', ROOT); // only for its seed script
    await build(BRANCH_WORKER_IMAGE, 'worker/Dockerfile', ROOT);
    await build(BASE_WORKER_IMAGE, 'worker/Dockerfile', oldTree);
    if (!(await capture('docker', ['image', 'ls', '-q', JUDGE_IMAGE]))) await build(JUDGE_IMAGE, 'worker/judge/Dockerfile', ROOT);

    log('starting MongoDB, Redis and storage, and seeding...');
    await compose('up', '-d', '--wait', 'mongo', 'redis', 'minio');
    await compose('run', '--rm', '-T', '--no-deps', 'api', 'node', 'api/dist/scripts/seed.js');

    // Set before queue.ts is loaded, which connects on import.
    process.env.REDIS_URL = `redis://127.0.0.1:${REDIS_PORT}`;
    const queue = await import('../api/src/queue.js');
    closeQueues = queue.closeQueues;
    await mongoose.connect(`mongodb://127.0.0.1:${MONGO_PORT}/codearena`);
    const user = await User.findOne({ handle: 'alice' }).orFail();
    const problems = await Promise.all(SLUGS.map((slug) => Problem.findOne({ slug }).orFail()));

    /** Queues one submission and waits until its job has finished. */
    const judgeOne = async (slug: string) => {
      if (isInterrupted()) throw new Error('interrupted');
      const problem = problems[SLUGS.indexOf(slug)];
      const submission = await Submission.create({
        userId: user._id,
        problemId: problem._id,
        code: readFileSync(join(ROOT, `scripts/solutions/${slug}.ac.cpp`), 'utf8'),
        language: 'cpp',
        idempotencyKey: randomUUID(), // unique per user, as from the submit route
      });
      const job = await queue.submissionsQueue.add('judge', { submissionId: submission.id });
      for (const deadline = Date.now() + JOB_TIMEOUT_MS; !['completed', 'failed'].includes(await job.getState()); await sleep(100)) {
        if (Date.now() > deadline) throw new Error(`${slug} took longer than ${JOB_TIMEOUT_MS / 1000}s`);
      }
      const { status, execTimeMs } = await Submission.findById(submission.id).orFail();
      return { id: submission.id as string, slug, tests: problem.testcases.length, verdict: status as string, execTimeMs: execTimeMs ?? undefined };
    };

    const all: Timed[] = [];
    const blocks: { version: Version; freeMemoryMb: number }[] = [];
    const done = { A: 0, B: 0 };
    for (const [block, version] of BLOCKS.entries()) {
      await compose('rm', '-sf', 'worker');
      await resetRedis();
      configureStack(API_PORT, REDIS_PORT, version === 'A' ? BASE_WORKER_IMAGE : BRANCH_WORKER_IMAGE, 1);
      await compose('up', '-d', '--no-deps', '--force-recreate', 'worker');
      // Not counted: connects everything and fills the worker's test-file cache.
      for (const slug of SLUGS) await judgeOne(slug);

      const freeMemoryMb = Math.round(os.freemem() / 1048576);
      blocks.push({ version, freeMemoryMb });
      log(`block ${block + 1}/${BLOCKS.length}: version ${version}, ${freeMemoryMb} MB of host memory free`);
      const judged = [];
      for (let i = 0; i < PER_BLOCK; i++) judged.push(await judgeOne(SLUGS[(done[version]++) % SLUGS.length]));

      const logged = lines(await compose('logs', '--no-log-prefix', 'worker'))
        .filter((line) => line.includes('"submission timings"'))
        .map((line) => JSON.parse(line) as Timed & { submissionId: string });
      for (const { id, ...submission } of judged) {
        const timings = logged.find((entry) => entry.submissionId === id);
        if (!timings) throw new Error(`no timings were logged for submission ${id}`);
        const { queueWaitMs, totalMs, steps } = timings;
        all.push({ version, block: block + 1, ...submission, queueWaitMs, totalMs, steps });
        log(`  ${submission.slug} (${submission.tests} tests): ${submission.verdict}, ${(totalMs / 1000).toFixed(2)} s`);
      }
    }

    const results: Results = { old: OLD_WORKER_SHA, new: head, dirty: Boolean(dirty), blocks, submissions: all };
    const text = summary(results);
    const base = arg('out') ?? join(ROOT, `scripts/results/step-timings-${new Date().toISOString().slice(0, 10)}`);
    mkdirSync(join(ROOT, 'scripts/results'), { recursive: true });
    writeFileSync(`${base}.txt`, text + '\n');
    writeFileSync(`${base}.json`, JSON.stringify(results) + '\n');
    log(`\n${text}\n\nsaved to ${base}.txt and .json`);
  } finally {
    await closeQueues?.().catch(() => {});
    await mongoose.disconnect().catch(() => {});
    await cleanup();
  }
}

await runMain(main);

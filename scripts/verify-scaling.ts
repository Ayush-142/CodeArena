// Checks that several workers and API instances together stay correct: contest scoring and socket
// events. Uses real MongoDB and Redis containers (the isolated stack of scripts/bench), and runs two
// real API and two real worker processes from source. Not part of CI, which has no infrastructure.
//
//   npm run verify:scaling                         everything, about five minutes
//   npm run verify:scaling -- --only=scoring       or: races, flush, lostLock, pageCache, fanout, sockets, edits, reconciler,
//                                                  contestList, judgeOutage, realJudge, testFiles
//   npm run verify:scaling -- --code=<folder>      run the api and worker of another checkout
//
// Judging is replaced (scripts/bench/fake-judge-loader.mjs) in all groups but realJudge and
// testFiles, which need the judge image. Only judging: the queue, the job, the verdict and the scoring are the real code.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import type { Socket } from 'socket.io-client';
import { invalidateBoard } from '../api/src/contests/leaderboard.js';
import { Contest } from '../api/src/models/Contest.js';
import { Problem } from '../api/src/models/Problem.js';
import { Submission } from '../api/src/models/Submission.js';
import { User } from '../api/src/models/User.js';
import { createRefetchScheduler } from '../frontend/lib/refetchScheduler.js';
import {
  ROOT, TEMP_PREFIX, TEMP_ROOT, TSX_LOADER,
  arg, assertLocalDocker, assertNoLeftovers, cleanup, compose, configureStack, isInterrupted, log, runMain, sleep,
} from './bench/stack.js';

const REDIS_PORT = 13002;
const API_PORTS = [13001, 13011];
const REDIS_URL = `redis://127.0.0.1:${REDIS_PORT}`;
const MONGO_URI = `mongodb://127.0.0.1:${REDIS_PORT + 1}/codearena`;
const STORAGE = {
  MINIO_ENDPOINT: `http://127.0.0.1:${REDIS_PORT + 2}`, MINIO_ACCESS_KEY: 'minioadmin', MINIO_SECRET_KEY: 'minioadmin', MINIO_BUCKET: 'codearena',
};
const JWT_SECRET = randomBytes(32).toString('hex');
const CODE = resolve(arg('code') ?? ROOT);
const MINUTE = 60_000;

let failures = 0;
function check(name: string, ok: boolean, detail: unknown = ''): void {
  if (!ok) failures++;
  const text = typeof detail === 'string' ? detail : JSON.stringify(detail);
  log(`${ok ? 'PASS' : 'FAIL'}  ${name}${text ? `  [${text.slice(0, 400)}]` : ''}`);
}

async function until<T>(what: string, probe: () => Promise<T | undefined | false | null>, timeoutMs = 30_000): Promise<T> {
  for (const deadline = Date.now() + timeoutMs; ; await sleep(25)) {
    if (isInterrupted()) throw new Error('interrupted');
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
  }
}

// --- Processes under test ------------------------------------------------------------------------

const processes = new Set<ChildProcess>();
let workDir = '';

function readLog(name: string): string {
  const file = join(workDir, `${name}.log`);
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

function start(name: string, entry: string, env: NodeJS.ProcessEnv, preload: string[] = []): ChildProcess {
  const imports = [TSX_LOADER, ...preload].flatMap((url) => ['--import', url]);
  // Runs in workDir, so that no .env file in the repo can point it at another server.
  const child = spawn(process.execPath, [...imports, join(CODE, entry)], {
    cwd: workDir,
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, DOCKER_HOST: process.env.DOCKER_HOST,
      NODE_ENV: 'production', MONGO_URI, REDIS_URL, JWT_SECRET, GEMINI_API_KEY: 'unused', ...STORAGE, ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const file = createWriteStream(join(workDir, `${name}.log`));
  child.stdout!.pipe(file);
  child.stderr!.pipe(file);
  processes.add(child);
  child.on('exit', () => processes.delete(child));
  return child;
}

async function stopAll(children: Iterable<ChildProcess>): Promise<void> {
  await Promise.all([...children].map(async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((done) => child.once('exit', done));
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    await exited;
    clearTimeout(timer);
  }));
}

async function startApis(env: NodeJS.ProcessEnv = {}): Promise<ChildProcess[]> {
  // Reconciling is off unless a check is about it: it would add to the counted queries.
  const apis = API_PORTS.map((port, i) => start(`api${i + 1}`, 'api/src/index.ts', {
    PORT: String(port), MONGO_URI: `${MONGO_URI}?appName=api${i + 1}`, RECONCILE_INTERVAL_MS: '3600000', ...env,
  }));
  await Promise.all(API_PORTS.map((port) => until(`the API on port ${port}`, () =>
    fetch(`http://127.0.0.1:${port}/health`).then((res) => res.ok, () => false), 20_000)));
  return apis;
}

async function startWorkers(fakeJudge: boolean, env: NodeJS.ProcessEnv = {}): Promise<ChildProcess[]> {
  const preload = fakeJudge ? [pathToFileURL(join(ROOT, 'scripts/bench/fake-judge-loader.mjs')).href] : [];
  const names = [1, 2].map((n) => `worker${n}${fakeJudge ? '' : '-real'}`);
  const workers = names.map((name) =>
    start(name, 'worker/src/index.ts', { JUDGE_CONCURRENCY: fakeJudge ? '4' : '1', ...env }, preload));
  await until('the workers to start', async () =>
    names.every((name) => readLog(name).includes('Worker ready')));
  return workers;
}

// --- Contest data --------------------------------------------------------------------------------

// Loaded after REDIS_URL is set, since these connect when they are imported.
let queue: typeof import('../api/src/queue.js');
let redis: typeof import('../api/src/redis/client.js')['redisClient'];

interface TestContest { id: string; problems: string[]; startAt: number }

async function createUsers(count: number): Promise<string[]> {
  const users = await User.insertMany(
    Array.from({ length: count }, () => {
      const handle = `u${randomUUID().replaceAll('-', '').slice(0, 15)}`;
      return { handle, handleLower: handle, email: `${handle}@example.test`, passwordHash: 'x' };
    }),
  );
  return users.map((user) => user.id as string);
}

async function createContest(problemCount = 3): Promise<TestContest> {
  const problems = await Problem.insertMany(
    Array.from({ length: problemCount }, () => ({
      slug: randomUUID(), title: 't', statementMd: 's', difficulty: 'easy', timeLimitMs: 1000, memoryLimitMb: 256,
    })),
  );
  const startAt = Date.now() - 120 * MINUTE;
  const contest = await Contest.create({
    title: 't', slug: randomUUID(), startAt: new Date(startAt), endAt: new Date(startAt + 180 * MINUTE),
    problemIds: problems.map((p) => p._id),
  });
  return { id: contest.id, problems: problems.map((p) => p.id as string), startAt };
}

interface Attempt { userId: string; problem: number; minute: number; verdict: string; delayMs?: number; at?: number }

async function submit(contest: TestContest, attempts: Attempt[], copies = 1): Promise<string[]> {
  const docs = await Submission.insertMany(
    attempts.map(({ userId, problem, minute, ...code }) => ({
      userId, problemId: contest.problems[problem], contestId: contest.id, code: JSON.stringify(code), language: 'cpp',
      idempotencyKey: randomUUID(), createdAt: new Date(contest.startAt + minute * MINUTE),
    })),
  );
  const ids = docs.map((doc) => doc.id as string);
  await queue.submissionsQueue.addBulk(
    // BullMQ drops a second job with the same ID, and the copies are there to be judged too.
    Array.from({ length: copies }, (_, n) => ids.map((submissionId) => ({
      name: 'judge', data: { submissionId }, opts: { jobId: n ? `${submissionId}-copy${n}` : submissionId },
    }))).flat(),
  );
  return ids;
}

const sum = (values: Iterable<number>) => [...values].reduce((total, n) => total + n, 0);

/** How many jobs, or attempts at one, the workers have run to their end for each of these submissions. */
function jobRuns(ids: string[], message = 'submission timings'): Map<string, number> {
  const runs = new Map(ids.map((id) => [id, 0]));
  for (const line of ['worker1', 'worker2'].flatMap((name) => readLog(name).split('\n'))) {
    if (!line.includes(message)) continue;
    const { submissionId } = JSON.parse(line) as { submissionId: string };
    if (runs.has(submissionId)) runs.set(submissionId, runs.get(submissionId)! + 1);
  }
  return runs;
}

/** Waits until no job is left, so that scoring, which follows the verdict, has finished too. */
const allJudged = () =>
  until('all jobs to finish', async () => {
    const counts = await queue.submissionsQueue.getJobCounts('waiting', 'active', 'delayed', 'prioritized');
    return Object.values(counts).every((n) => n === 0);
  }).then(() => sleep(100)); // for the last log lines to arrive

interface Row { userId: string; rank: number; solvedCount: number; penaltyMinutes: number }

/** Up to 100 rows, which isn't cached, or with `limit` '' the default page, which is. */
async function standings(contestId: string, port = API_PORTS[0], limit = '100'): Promise<{ rows: Row[]; isFinalized: boolean }> {
  const res = await fetch(`http://127.0.0.1:${port}/api/contests/${contestId}/leaderboard${limit && `?limit=${limit}`}`);
  if (!res.ok) throw new Error(`leaderboard returned ${res.status}: ${await res.text()}`);
  const body = (await res.json()) as { rows: Row[]; isFinalized: boolean };
  const rows = body.rows.map(({ userId, rank, solvedCount, penaltyMinutes }) => ({ userId, rank, solvedCount, penaltyMinutes }));
  return { rows, isFinalized: body.isFinalized };
}

/** Runs body and counts the MongoDB queries that the two APIs made meanwhile. */
async function apiQueries(body: () => Promise<unknown>, filter: object = {}): Promise<number> {
  const db = mongoose.connection.db!;
  await db.setProfilingLevel('all');
  const from = new Date();
  try {
    await body();
  } finally {
    await db.setProfilingLevel('off');
  }
  return db.collection('system.profile').countDocuments({ ts: { $gte: from }, appName: /^api/, ...filter });
}

/** Deletes everything about the contest's board, as a Redis flush would. */
async function forgetBoard(contestId: string): Promise<void> {
  const keys = await redis.keys(`lb:${contestId}*`);
  if (keys.length) await redis.del(keys);
}

/** Moves the contest's end in MongoDB and then invalidates its board, as the admin route does. */
async function setEnd(contestId: string, endAt: number): Promise<void> {
  await Contest.updateOne({ _id: contestId }, { $set: { endAt: new Date(endAt) } });
  await invalidateBoard(redis, contestId);
}

async function finalStandings(contest: TestContest): Promise<Row[]> {
  await setEnd(contest.id, Date.now() - 1000);
  const final = await standings(contest.id);
  if (!final.isFinalized) throw new Error('the contest was not finalized');
  return final.rows;
}

const score = (rows: Row[], userId: string) => {
  const row = rows.find((r) => r.userId === userId);
  return row ? `${row.solvedCount} solved, ${row.penaltyMinutes} penalty` : 'not on the board';
};

// --- Checks --------------------------------------------------------------------------------------

async function races(): Promise<void> {
  const ROUNDS = 100;
  const contest = await createContest(1);
  const users = await createUsers(ROUNDS);
  await standings(contest.id); // a viewer is there from the start
  for (let i = 0; i < ROUNDS; i += 4) {
    // Both of a user's verdicts are due within 15 ms, in either order: a gap of a few ms is what lets
    // one be scored before the other is saved.
    const at = Date.now() + 60;
    await submit(contest, users.slice(i, i + 4).flatMap((userId) =>
      [10, 11].map((minute) => ({ userId, problem: 0, minute, verdict: 'AC', at: at + Math.random() * 15 }))));
    await allJudged();
  }
  const { rows } = await standings(contest.id);
  const wrong = users.filter((userId) => score(rows, userId) !== '1 solved, 10 penalty');
  check(`two ACs judged at once, ${ROUNDS} times: always one solve`, rows.length === ROUNDS && wrong.length === 0, {
    wrong: wrong.length, example: wrong.length ? score(rows, wrong[0]) : undefined,
  });

  const [late] = await createUsers(1);
  const second = await createContest(1);
  await standings(second.id);
  await submit(second, [
    { userId: late, problem: 0, minute: 5, verdict: 'WA', delayMs: 400 },
    { userId: late, problem: 0, minute: 10, verdict: 'AC' },
  ]);
  await allJudged();
  const got = score((await standings(second.id)).rows, late);
  check('earlier WA that finishes after the AC adds its penalty', got === '1 solved, 30 penalty', got);
}

async function scoring(): Promise<void> {
  const verdicts = ['AC', 'AC', 'WA', 'WA', 'TLE', 'RE', 'MLE', 'CE'];
  const pick = <T,>(items: T[]) => items[Math.floor(Math.random() * items.length)];
  let mismatches = 0;
  let noSolves = 0;
  const submitted: string[] = [];
  let detail: unknown;
  const ROUNDS = 8;
  for (let round = 0; round < ROUNDS; round++) {
    const contest = await createContest(3);
    const users = await createUsers(12);
    await standings(contest.id);
    const attempts: Attempt[] = Array.from({ length: 80 }, () => ({
      userId: pick(users.slice(2)), problem: pick([0, 1, 2]), minute: Math.floor(Math.random() * 119),
      verdict: pick(verdicts), delayMs: Math.random() * 40,
    }));
    attempts.push({ userId: users[0], problem: 0, minute: 3, verdict: 'WA' }); // on the board with no solves
    attempts.push({ userId: users[1], problem: 0, minute: 3, verdict: 'CE' }); // not on it at all
    submitted.push(...await submit(contest, attempts, 2)); // every job twice
    await allJudged();
    const live = (await standings(contest.id)).rows;
    await forgetBoard(contest.id);
    const rebuilt = (await standings(contest.id, API_PORTS[1])).rows;
    const final = await finalStandings(contest);
    noSolves += live.filter((row) => row.solvedCount === 0).length;
    const ok = isDeepStrictEqual(live, rebuilt) && isDeepStrictEqual(rebuilt, final) &&
      score(final, users[0]) === '0 solved, 0 penalty' && score(final, users[1]) === 'not on the board';
    if (!ok) {
      mismatches++;
      detail ??= [live, rebuilt, final].map((rows) => rows.map((r) => `${r.solvedCount}/${r.penaltyMinutes}`).join(' '));
    }
  }
  check(`random verdict order, every job twice, ${ROUNDS} contests: live = rebuilt = final`, mismatches === 0, {
    mismatches, usersWithNoSolves: noSolves, detail,
  });
  const runs = jobRuns(submitted);
  check('both jobs of every submission really ran', submitted.every((id) => runs.get(id) === 2), { submissions: submitted.length, jobs: sum(runs.values()) });

  // A verdict that arrives when the contest is already final (its job was stuck past the grace period).
  const contest = await createContest(1);
  const [userId, other] = await createUsers(2);
  await submit(contest, [{ userId: other, problem: 0, minute: 1, verdict: 'AC' }]);
  await allJudged();
  await setEnd(contest.id, contest.startAt + 60 * MINUTE);
  const before = await standings(contest.id);
  const board = () => redis.zRangeWithScores(`lb:${contest.id}`, 0, -1);
  const boardBefore = await board();
  await submit(contest, [{ userId, problem: 0, minute: 2, verdict: 'AC' }]);
  await allJudged();
  const same = before.isFinalized && isDeepStrictEqual(await board(), boardBefore) && isDeepStrictEqual(await standings(contest.id), before);
  check('late verdict changes neither the final standings nor the board in Redis', same);
}

async function flush(): Promise<void> {
  const contest = await createContest(2);
  const users = await createUsers(10);
  await submit(contest, users.map((userId, i) => ({ userId, problem: 0, minute: i, verdict: 'AC' })));
  await allJudged();
  const before = (await standings(contest.id)).rows.length;
  await redis.flushAll();
  await submit(contest, [{ userId: users[0], problem: 1, minute: 50, verdict: 'AC' }]);
  await allJudged();
  const { rows } = await standings(contest.id);
  check('first verdict after a Redis flush: the full board returns', before === 10 && rows.length === 10 && rows[0].solvedCount === 2, {
    before, after: rows.length,
  });

  const empty = await createContest(1);
  await standings(empty.id);
  const reads = await apiQueries(async () => {
    for (let i = 0; i < 5; i++) await standings(empty.id, API_PORTS[i % 2]);
  }, { ns: 'codearena.submissions' });
  check('empty board is not rebuilt on every read', reads === 0, { rebuildsIn5Reads: reads });

  if (CODE !== ROOT) return; // the check below steers this checkout's own rebuild
  // Rebuild reads MongoDB -> verdict saved -> worker can't get the lock -> rebuild finishes.
  const { ensureBoardReady } = await import('../api/src/contests/rebuild.js');
  const [first, second] = await createUsers(2);
  const racing = await createContest(1);
  await submit(racing, [{ userId: first, problem: 0, minute: 1, verdict: 'AC' }]);
  await allJudged();
  await forgetBoard(racing.id);
  let finishRebuild = () => {};
  const paused = new Promise<void>((done) => (finishRebuild = done));
  let hasRead = false;
  const find = Submission.find;
  // Holds the rebuild back just after its first read of the submissions, and only that one.
  Submission.find = ((...args: Parameters<typeof find>) => {
    Submission.find = find;
    const query = find.apply(Submission, args);
    const lean = query.lean.bind(query);
    query.lean = (() => lean().then(async (docs: unknown) => {
      hasRead = true;
      await paused;
      return docs;
    })) as never;
    return query;
  }) as never;
  const rebuild = ensureBoardReady(racing.id);
  await until('the rebuild to read MongoDB', async () => hasRead);
  await submit(racing, [{ userId: second, problem: 0, minute: 2, verdict: 'AC' }]);
  await until('the worker to give up on the lock', async () => (await redis.get(`lb:${racing.id}:invalidations`)) === '1');
  const lockHeld = (await redis.exists(`lb:${racing.id}:lock`)) === 1;
  finishRebuild();
  await rebuild;
  const after = (await standings(racing.id)).rows;
  check('verdict saved during a rebuild, worker without the lock: the next read shows it', lockHeld && after.length === 2, {
    rebuildStillHeldTheLock: lockHeld, rows: after.length,
  });
}

// Resolved from the api workspace, which is where these are dependencies.
const requireFromApi = createRequire(join(ROOT, 'api/package.json'));
const { io } = requireFromApi('socket.io-client') as typeof import('socket.io-client');
const jwt = requireFromApi('jsonwebtoken') as { sign(payload: object, secret: string): string };
const cookieOf = (userId: string, isAdmin = false) => `token=${jwt.sign({ userId, handle: 'h', isAdmin }, JWT_SECRET)}`;

/** Changes the contest through the second API. Times are minutes from its original start. */
async function edit(contest: TestContest, times: { startAt?: number; endAt?: number }): Promise<number> {
  const body = Object.fromEntries(
    Object.entries(times).map(([key, minute]) => [key, new Date(contest.startAt + minute * MINUTE).toISOString()]));
  const res = await fetch(`http://127.0.0.1:${API_PORTS[1]}/api/admin/contests/${contest.id}`, {
    method: 'PUT', headers: { cookie: cookieOf(contest.id, true), 'content-type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  return res.status;
}

/** Nobody can fill Redis by asking for many different pages. */
async function pageKeyLimit(): Promise<void> {
  const contest = await createContest(1);
  const users = await createUsers(120);
  await standings(contest.id);
  await submit(contest, users.map((userId, i) => ({ userId, problem: 0, minute: i, verdict: 'AC' })));
  await allJudged();
  const url = `http://127.0.0.1:${API_PORTS[0]}/api/contests/${contest.id}/leaderboard`;
  const pages = Array.from({ length: 1_000 }, (_, i) => ({ offset: Math.floor(i / 5), limit: [50, 1, 20, 49, 100][i % 5] }));
  const keysBefore = await redis.dbSize();
  const pageKeys = new Set<string>();
  let [wrong, mostNewKeys] = [0, 0];
  for (let start = 0; start < pages.length; start += 100) {
    await Promise.all(pages.slice(start, start + 100).map(async ({ offset, limit }) => {
      const { rows } = (await (await fetch(`${url}?offset=${offset}&limit=${limit}`)).json()) as { rows: Row[] };
      const expected = users.slice(offset, offset + limit).map((userId, i) => `${offset + i + 1} ${userId}`);
      if (!isDeepStrictEqual(rows.map((row) => `${row.rank} ${row.userId}`), expected)) wrong++;
    }));
    // After every batch, since pages expire after 10 s.
    for (const key of await redis.keys(`lb:${contest.id}:page:*`)) pageKeys.add(key.split(':').slice(-2).join(':'));
    mostNewKeys = Math.max(mostNewKeys, await redis.dbSize() - keysBefore);
  }
  check('1000 different offsets and limits: every page is right, and only the 3 standard ones are stored in Redis',
    wrong === 0 && isDeepStrictEqual([...pageKeys].sort(), ['0:50', '100:50', '50:50']) && mostNewKeys <= 3, { wrong, pageKeys: pageKeys.size, mostNewKeys });

  const status = async (query: string) => (await fetch(`${url}?${query}`)).status;
  const bad = ['offset=1.5', 'offset=-1', 'offset=abc', 'offset=', 'limit=2.5', 'limit=1e1', 'limit=-5', 'limit=5&limit=6'];
  const statuses = await Promise.all(bad.map(status));
  check("offset or limit that isn't a whole number: 400", statuses.every((code) => code === 400), statuses);
}

/** Pages of the leaderboard stay in Redis for some seconds. None may be used after a change. */
async function pageCache(): Promise<void> {
  await pageKeyLimit();
  const contest = await createContest(2);
  const [first, second] = await createUsers(2);
  const show = async (port: number) => {
    const { rows, isFinalized } = await standings(contest.id, port, '');
    return `${rows.map((row) => `${row.userId === first ? 'first' : 'second'} ${row.solvedCount}/${row.penaltyMinutes}`).join(', ')}${isFinalized ? ' final' : ''}`;
  };
  const both = async () => [await show(API_PORTS[0]), await show(API_PORTS[1])];
  const pageKeys = () => redis.keys(`lb:${contest.id}:page:*`);
  const same = (text: string) => [text, text];

  await standings(contest.id);
  await submit(contest, [{ userId: first, problem: 0, minute: 10, verdict: 'AC' }]);
  await allJudged();
  const before = await both();
  let cached: string[] = [];
  const queries = await apiQueries(async () => (cached = [...await both(), ...await both()]));
  check('cached page: 4 more reads of 2 APIs make no MongoDB query', queries === 0 && isDeepStrictEqual([...before, ...cached], Array(6).fill('first 1/10')), { queries, cached });

  await submit(contest, [{ userId: second, problem: 0, minute: 5, verdict: 'AC' }]);
  await allJudged();
  const changed = await both();
  check('score change while a page is cached: the next read shows it', isDeepStrictEqual(changed, same('second 1/5, first 1/10')), changed);

  // A page from before the flush is put back, as an API that was just storing one would do.
  const pages = await Promise.all((await pageKeys()).map(async (key) => [key, (await redis.get(key))!] as const));
  await redis.flushAll();
  await submit(contest, [{ userId: first, problem: 1, minute: 20, verdict: 'AC' }]);
  await allJudged();
  for (const [key, value] of pages) await redis.set(key, value);
  const flushed = await both();
  check('Redis flush while pages are cached: the next read is correct, even if old pages come back',
    pages.length > 0 && isDeepStrictEqual(flushed, same('first 2/30, second 1/5')), { oldPages: pages.length, flushed });

  // The second submission is ahead of the clock, so moving the end decides whether it counts.
  await submit(contest, [{ userId: second, problem: 1, minute: 150, verdict: 'AC' }]);
  await allJudged();
  const edits: unknown[] = [await both()];
  const alive: number[] = [];
  for (const endAt of [140, 170, 100]) {
    edits.push(await edit(contest, { endAt }));
    alive.push((await pageKeys()).length); // pages of the old board, still there when it is read again
    edits.push(await both());
  }
  check('contest times edited while pages are cached: the next read is correct, also once the contest is over',
    alive.every((n) => n > 0) && isDeepStrictEqual(edits, [
      same('first 2/30, second 2/155'), 200, same('first 2/30, second 1/5'), 200, same('first 2/30, second 2/155'),
      200, same('first 2/30, second 1/5 final'),
    ]), { edits, oldPages: alive });
}

/** 200 viewers, 20 accepted solutions in 2 seconds, then the end of the contest. */
async function fanout(): Promise<void> {
  const VIEWERS = 200;
  const SOLVERS = 20;
  const contest = await createContest(1);
  const [viewers, solvers] = [await createUsers(VIEWERS), await createUsers(SOLVERS)];
  await standings(contest.id);
  // The page's own scheduler, or what the page did before it had one.
  const spread = existsSync(join(CODE, 'frontend/lib/refetchScheduler.ts'));
  let requests = 0;
  let open = 0;
  let events = 0;
  const clients = await Promise.all(viewers.map(async (userId, i) => {
    const url = `http://127.0.0.1:${API_PORTS[i % 2]}`;
    const headers = { cookie: cookieOf(userId) };
    const client = { shown: undefined as { rows: Row[]; isFinalized: boolean } | undefined, stop: () => {} };
    const refetch = async () => {
      requests++;
      open++;
      try {
        const res = await fetch(`${url}/api/contests/${contest.id}/leaderboard`, { headers });
        if (res.ok) client.shown = (await res.json()) as typeof client.shown;
      } finally {
        open--;
      }
    };
    const scheduler = createRefetchScheduler(refetch);
    const socket: Socket = io(url, { extraHeaders: headers, transports: ['websocket'], forceNew: true });
    socket.on('leaderboard:update', () => {
      events++;
      if (spread) scheduler.soon();
      else void refetch().catch(() => {});
    });
    await new Promise<void>((done, fail) => {
      socket.once('connect', done);
      socket.once('connect_error', fail);
    });
    socket.emit('contest:join', { contestId: contest.id });
    client.stop = () => {
      scheduler.stop();
      socket.disconnect();
    };
    return client;
  }));
  const settled = async () => {
    for (let last = -1; last !== requests || open > 0; await sleep(2500)) last = requests; // longer than throttle + delay
  };
  const shows = (expected: { rows: Row[]; isFinalized: boolean }) => clients.filter(({ shown }) =>
    shown?.isFinalized === expected.isFinalized && isDeepStrictEqual(shown.rows.map(({ userId, rank, solvedCount, penaltyMinutes }) => ({ userId, rank, solvedCount, penaltyMinutes })), expected.rows)).length;
  try {
    await sleep(300); // contest:join has no acknowledgement
    const at = Date.now() + 200;
    const burst = await apiQueries(async () => {
      await submit(contest, solvers.map((userId, i) => ({ userId, problem: 0, minute: i, verdict: 'AC', at: at + i * 100 })));
      await allJudged();
      await settled();
    });
    const live = { ...await standings(contest.id), isFinalized: false };
    const measured = { httpRequests: requests, mongoQueries: burst, updatesPerViewer: events / VIEWERS };
    // At most 4 updates fit into the burst. A page costs two queries, once per change of the board and
    // API, however many viewers there are.
    check(`${VIEWERS} viewers, ${SOLVERS} ACs in 2 s: few requests and queries, and everyone sees the last score`,
      shows(live) === VIEWERS && live.rows.length === SOLVERS && requests <= 4 * VIEWERS && burst <= 2 * API_PORTS.length * SOLVERS, { ...measured, upToDate: shows(live) });
    [requests, events] = [0, 0];
    const end = await apiQueries(async () => {
      await finalStandings(contest);
      await settled();
    });
    const final = await standings(contest.id);
    check('the contest ends: every viewer ends on the final standings', final.isFinalized && shows(final) === VIEWERS,
      { httpRequests: requests, mongoQueries: end, upToDate: shows(final) });
  } finally {
    for (const client of clients) client.stop();
  }
}

async function sockets(): Promise<void> {
  const contest = await createContest(1);
  const [userId, other] = await createUsers(2);
  const events = ['verdict', 'leaderboard:update', 'contest:announcement', 'hint:chunk', 'hint:done', 'hint:error', 'run:result'];
  const connect = async (port: number, id: string) => {
    const socket: Socket = io(`http://127.0.0.1:${port}`, { extraHeaders: { cookie: cookieOf(id) }, transports: ['websocket'], forceNew: true });
    const received: Record<string, unknown[]> = Object.fromEntries(events.map((e) => [e, []]));
    for (const event of events) socket.on(event, (payload: unknown) => received[event].push(payload));
    await new Promise<void>((done, fail) => {
      socket.once('connect', done);
      socket.once('connect_error', fail);
    });
    socket.emit('contest:join', { contestId: contest.id });
    return { socket, received };
  };
  const mine = await Promise.all(API_PORTS.map((port) => connect(port, userId)));
  const stranger = await connect(API_PORTS[0], other);
  await sleep(300); // contest:join has no acknowledgement

  try {
    const publish = (channel: string, message: object) => redis.publish(channel, JSON.stringify(message));
    const hint = { userId, submissionId: 's1', level: 1 };
    const text = ['Think ', 'about ', 'the ', 'empty ', 'case.'];
    for (const chunk of text) await publish('ch:hints', { ...hint, type: 'chunk', chunk });
    await publish('ch:hints', { ...hint, type: 'done' });
    await publish('ch:hints', { ...hint, type: 'error' });
    await publish('ch:run', { userId, runId: 'r1' });
    // The verdict and the leaderboard update of a real judged submission, then a finalization.
    await submit(contest, [{ userId, problem: 0, minute: 1, verdict: 'AC' }]);
    await allJudged();
    await finalStandings(contest);
    await sleep(500); // long enough for a duplicate to arrive

    const counts = (client: typeof stranger) => events.map((e) => `${e} ${client.received[e].length}`).join(', ');
    // Two updates are right here: one for the score, one for the finalization.
    const expected = 'verdict 1, leaderboard:update 2, contest:announcement 1, hint:chunk 5, hint:done 1, hint:error 1, run:result 1';
    mine.forEach((client, i) => check(`API ${i + 1}: every event arrives exactly once`, counts(client) === expected, counts(client)));
    const streamed = mine.map((c) => (c.received['hint:chunk'] as { chunk: string }[]).map((e) => e.chunk).join(''));
    check('streamed hint text is not repeated', streamed.every((s) => s === text.join('')), streamed);
    const others = 'verdict 0, leaderboard:update 2, contest:announcement 1, hint:chunk 0, hint:done 0, hint:error 0, run:result 0';
    const poll = (port: number, sid = '') =>
      fetch(`http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling${sid && `&sid=${sid}`}`).then((res) => res.text());
    const session = JSON.parse((await poll(API_PORTS[0])).slice(1)) as { sid: string };
    const answer = await poll(API_PORTS[1], session.sid);
    check('polling session is unknown to the other API, so sticky sessions are needed', /Session ID unknown/.test(answer), answer);
    check("another user gets only the contest's events", counts(stranger) === others, counts(stranger));
  } finally {
    for (const { socket } of [...mine, stranger]) socket.disconnect();
  }
}

/** A score update whose lock expires after it has read MongoDB and before it writes. */
async function lostLock(): Promise<void> {
  const contests = [await createContest(2), await createContest(2)];
  const [overtaken, alone] = contests;
  const [userId] = await createUsers(1);
  const board = (contest: TestContest) => redis.zScore(`lb:${contest.id}`, userId);
  const expiredUpdates = () =>
    ['worker1', 'worker2'].flatMap((name) => readLog(name).split('\n')) // one JSON log entry per line
      .filter((line) => line.includes('leaderboard lock expired during a score update')).length;
  const expiredBefore = expiredUpdates();
  for (const contest of contests) {
    await standings(contest.id);
    await redis.set(`test:pause:${contest.id}`, '1');
    await submit(contest, [{ userId, problem: 0, minute: 10, verdict: 'AC' }]);
    await until('the score update to pause', () => redis.exists(`test:paused:${contest.id}`));
  }
  const held = await Promise.all(contests.map((contest) => redis.exists(`lb:${contest.id}:lock`)));
  // The real expiry, not a deleted key.
  await until('both locks to expire', async () =>
    (await Promise.all(contests.map((contest) => redis.exists(`lb:${contest.id}:lock`)))).every((n) => n === 0));

  // In one contest, a second verdict is scored in the meantime: the paused update is now out of date.
  await submit(overtaken, [{ userId, problem: 1, minute: 20, verdict: 'AC' }]);
  const newer = await until('the newer score', () => board(overtaken));
  for (const contest of contests) await redis.set(`test:resume:${contest.id}`, '1');
  await allJudged();
  const [after, missing] = [await board(overtaken), await board(alone)];
  const expired = expiredUpdates() - expiredBefore;
  const read = score((await standings(overtaken.id)).rows, userId);
  check('score update that lost its lock: the newer score stays, and the next read is correct',
    held.every((n) => n === 1) && expired === 2 && after === newer && read === '2 solved, 30 penalty', { expired, newer, after, read });
  const readAlone = score((await standings(alone.id)).rows, userId);
  check('the same with no newer score: nothing is written, and the next read has the verdict',
    missing === null && readAlone === '1 solved, 10 penalty', { written: missing, read: readAlone });
}

/** An admin changes the contest's times while its board has scores, also with Redis down. */
async function edits(): Promise<void> {
  const [early, late] = await createUsers(2);
  const show = async (contest: TestContest) => {
    const { rows, isFinalized } = await standings(contest.id);
    return `${score(rows, early)}; ${score(rows, late)}${isFinalized ? '; final' : ''}`;
  };
  const isReady = async (contest: TestContest) => (await redis.exists(`lb:${contest.id}:ready`)) === 1;

  // The contest is at minute 120 of 180. The second submission is dated ahead, so that moving the end
  // decides whether it counts while the contest is still running.
  const both = '1 solved, 10 penalty; 1 solved, 150 penalty';
  const onlyEarly = '1 solved, 10 penalty; not on the board';
  const byEnd = await createContest(1);
  await standings(byEnd.id);
  await submit(byEnd, [
    { userId: early, problem: 0, minute: 10, verdict: 'AC' },
    { userId: late, problem: 0, minute: 150, verdict: 'AC' },
  ]);
  await allJudged();
  const end = [await show(byEnd), await edit(byEnd, { endAt: 140 }), await show(byEnd), await edit(byEnd, { endAt: 170 }), await show(byEnd)];
  check('end time moved earlier, then later: the next read shows the correct board',
    isDeepStrictEqual(end, [both, 200, onlyEarly, 200, both]), end);

  // The API accepts a new start only before the contest starts, and until then nobody can submit. So
  // the contest is put back to "upcoming" directly in MongoDB, with its board left as it is.
  const byStart = await createContest(1);
  await standings(byStart.id);
  await submit(byStart, [{ userId: early, problem: 0, minute: 10, verdict: 'AC' }]);
  await allJudged();
  const postpone = () => Contest.updateOne({ _id: byStart.id }, { $set: { startAt: new Date(Date.now() + 10 * MINUTE) } });
  const begin = [await edit(byStart, { startAt: -10 }), await show(byStart)];
  await postpone();
  begin.push(await edit(byStart, { startAt: -10 }), await show(byStart));
  const penalty = (minutes: number) => `1 solved, ${minutes} penalty; not on the board`;
  check('start time: refused once started; otherwise the next read shows the correct board',
    isDeepStrictEqual(begin, [409, penalty(10), 200, penalty(20)]), begin);

  await postpone();
  const readyBefore = [await isReady(byEnd), await isReady(byStart)];
  // Saves its data first, so that the old boards come back with it, as they do after a network
  // outage. Coming back empty would hide a missing invalidation.
  await stopRedis(true);
  const whileDown = [await edit(byEnd, { endAt: 140 }), await edit(byStart, { startAt: -20 })];
  await startRedis();
  await until('the APIs to reconnect', () => show(byEnd).catch(() => ''));
  const stale = [await show(byEnd), await show(byStart)];
  const resent = [await edit(byEnd, { endAt: 140 }), await edit(byStart, { startAt: -20 })];
  const correct = [await show(byEnd), await show(byStart)];
  check('edit fails while Redis is down, and the old board survives the outage (so the next check means something)',
    readyBefore.every(Boolean) && isDeepStrictEqual(whileDown, [500, 500]) && isDeepStrictEqual(stale, [both, penalty(20)]), { whileDown, stale });
  check('the same edits sent again after Redis returns: both boards are correct',
    isDeepStrictEqual(resent, [200, 200]) && isDeepStrictEqual(correct, [onlyEarly, penalty(30)]), { resent, correct });
}

/** Stops Redis. With `keepData` its data comes back when it starts again, as after a network outage. */
async function stopRedis(keepData: boolean): Promise<void> {
  const { logger } = await import('../api/src/logger.js');
  logger.level = 'silent'; // this script's own client reports every failed reconnect
  await compose('exec', '-T', 'redis', 'redis-cli', 'SHUTDOWN', keepData ? 'SAVE' : 'NOSAVE').catch(() => {}); // it closes the connection
  await until('Redis to be down', async () => !redis.isReady && !(await compose('ps', '-q', '--status', 'running', 'redis')).trim());
}

async function startRedis(): Promise<void> {
  await compose('up', '-d', '--wait', 'redis');
  await until('this script to reconnect', async () => redis.isReady);
  const { logger } = await import('../api/src/logger.js');
  logger.level = 'error';
}

const RECONCILE_MS = 2_000; // interval and minimum age; a minute in production

/** Their statuses, each with its number of failed rounds, if any. */
async function statusOf(ids: string[]): Promise<string[]> {
  const docs = await Submission.find({ _id: { $in: ids } }).select('status failedRounds').lean();
  return docs.map((doc) => `${doc.status}${doc.failedRounds || ''}`);
}

/** Only in MongoDB, as when Redis was down. By default from minute 5 of the contest. Counts as lost at once. */
async function insertLost(contest: TestContest, users: string[], code: object, createdAt = contest.startAt + 5 * MINUTE): Promise<string[]> {
  const docs = await Submission.insertMany(users.map((userId) => ({
    userId, problemId: contest.problems[0], contestId: contest.id, code: JSON.stringify(code), language: 'cpp',
    idempotencyKey: randomUUID(), createdAt: new Date(createdAt), updatedAt: new Date(contest.startAt),
  })));
  return docs.map((doc) => doc.id as string);
}

/** Runs `body` with one attempt per job queued by this script: the backoff between attempts takes 15 s. */
async function withSingleAttempts(body: () => Promise<void>): Promise<void> {
  const options = (queue.submissionsQueue as unknown as { jobsOpts: { attempts: number } }).jobsOpts;
  options.attempts = 1;
  try {
    await body();
  } finally {
    options.attempts = 3;
  }
}

/** Everything judging needs is down for "6 minutes". Every time is 1/30 of production, as RECONCILE_MS is. */
async function judgeOutage(): Promise<void> {
  const { requeueLostSubmissions } = await import('../api/src/reconciler.js');
  const [outageMs, minAgeMs] = [6 * MINUTE / 30, 15 * MINUTE / 30];
  const workers = await startWorkers(true, { JUDGE_ERROR_MIN_AGE_MS: String(minAgeMs) });
  const outage = join(workDir, 'outage');
  writeFileSync(outage, '');

  const contest = await createContest(1);
  const [unlucky, ...users] = await createUsers(51);
  await redis.set('reconciler:lock', 'verify-scaling', { PX: 60_000 }); // this script reconciles for now
  const startedAt = Date.now();
  const waiting = await insertLost(contest, users, { verdict: 'AC', outage }, startedAt);
  const [hopeless] = await insertLost(contest, [unlucky], { verdict: 'THROW' }, startedAt);
  await withSingleAttempts(async () => {
    while (Date.now() - startedAt < outageMs) {
      await requeueLostSubmissions(RECONCILE_MS);
      await sleep(RECONCILE_MS);
    }
  });
  await allJudged();
  const during = await Submission.find({ _id: { $in: waiting } }).select('status failedRounds').lean();
  const rounds = during.map((doc) => doc.failedRounds);
  const [hopelessDuring] = await statusOf([hopeless]);

  rmSync(outage);
  await redis.del('reconciler:lock'); // from here on the APIs do it, with normal jobs
  await until('the waiting submissions to be judged', async () => (await statusOf(waiting)).every((status) => /^(AC|JE)/.test(status)));
  const after = await statusOf(waiting);
  check('6-minute judge outage (at 1/30 of the time): at least 3 failed rounds but no JE, and every submission is judged afterwards',
    Math.min(...rounds) >= 3 && during.every((doc) => doc.status === 'queued') && after.every((status) => status.startsWith('AC')),
    { submissions: after.length, failedRounds: [Math.min(...rounds), Math.max(...rounds)], judged: after.filter((status) => status.startsWith('AC')).length });

  await until('the hopeless submission to get JE', async () => (await statusOf([hopeless]))[0].startsWith('JE'), 90_000);
  const { createdAt, updatedAt, failedRounds } = await Submission.findById(hopeless).orFail();
  const ageMs = updatedAt.getTime() - createdAt.getTime();
  check('submission that always fails: still queued after 3 rounds, JE once it is 15 minutes old (at 1/30 of the time)',
    /^queued([3-9]|\d\d)$/.test(hopelessDuring) && ageMs >= minAgeMs, { during: hopelessDuring, ageMs, minAgeMs, failedRounds });
  await stopAll(workers);
}

/** Submissions whose job is lost or keeps failing. The two APIs reconcile every RECONCILE_MS here. */
async function reconciler(): Promise<void> {
  const { requeueLostSubmissions } = await import('../api/src/reconciler.js');
  const count = (values: string[]) => Object.fromEntries([...new Set(values)].map((v) => [v, values.filter((x) => x === v).length]));
  let workers = await startWorkers(true, { SLOW_FAILURES: '1' });

  // Waiting for longer than RECONCILE_MS, so every pass finds most of these unjudged.
  const queued = await createContest(1);
  const ids = await submit(queued, (await createUsers(150)).map((userId) => ({ userId, problem: 0, minute: 1, verdict: 'AC', delayMs: 300 })));
  const queuedAt = Date.now();
  await allJudged();
  const runs = jobRuns(ids);
  check('long queue: no submission gets a second job', Date.now() - queuedAt > 2 * RECONCILE_MS && ids.every((id) => runs.get(id) === 1), {
    submissions: ids.length, jobs: sum(runs.values()), seconds: (Date.now() - queuedAt) / 1000,
  });

  // While this script holds the lock, neither API may work.
  const locked = await createContest(1);
  await redis.set('reconciler:lock', 'verify-scaling', { PX: 60_000 });
  const [lost] = await insertLost(locked, await createUsers(1), { verdict: 'AC' });
  await sleep(3 * RECONCILE_MS);
  const [whileLocked] = await statusOf([lost]);
  await redis.del('reconciler:lock');
  await until('the lost submission to be judged', async () => (await statusOf([lost]))[0] === 'AC');
  await allJudged(); // the verdict is saved before the job ends
  check('only the holder of the lock reconciles: nothing happens while it is taken, then an API does it', whileLocked === 'queued' && jobRuns([lost]).get(lost) === 1, { whileLocked });

  // Every job fails at its first attempt, and this script reconciles without a pause, a lock or a
  // minimum age. So it keeps meeting submissions whose job is gone, but whose failure isn't counted yet.
  const failing = await createContest(1);
  const failingUsers = await createUsers(200);
  const announced = new Set<string>();
  const listener = redis.duplicate();
  await listener.connect();
  await listener.subscribe('ch:verdicts', (message) => {
    const { submissionId, verdict } = JSON.parse(message) as { submissionId: string; verdict: string };
    if (verdict === 'JE') announced.add(submissionId);
  });
  const failed = await insertLost(failing, failingUsers, { verdict: 'THROW' }); // old enough for JE
  let overlaps = 0;
  await withSingleAttempts(() => until('every submission to get JE', async () => {
    // 'running' without a job: BullMQ has given up, requeueAfterFinalFailure hasn't finished.
    overlaps += (await requeueLostSubmissions(0)).filter(({ status }) => status === 'running').length;
    return (await Submission.countDocuments({ _id: { $in: failed }, status: { $ne: 'JE' } })) === 0;
  }, 60_000).then(() => {}));
  await allJudged();
  await sleep(2 * RECONCILE_MS); // time for another round, if there were one
  const results = count(await statusOf(failed));
  const judged = jobRuns(failed, 'judge job failed');
  check('reconciler racing requeueAfterFinalFailure: none lost, each has 3 failed rounds and JE, and is left alone after that',
    overlaps >= 20 && results.JE3 === failed.length && announced.size === failed.length && failed.every((id) => judged.get(id)! >= 3) && (await queue.submissionsQueue.getJobCountByTypes('waiting', 'active', 'delayed')) === 0,
    { overlaps, results, announced: announced.size });
  await listener.quit();

  await submit(failing, [{ userId: failingUsers[0], problem: 0, minute: 10, verdict: 'AC' }]);
  await allJudged();
  const live = (await standings(failing.id)).rows;
  const final = await finalStandings(failing);
  check('JE: no penalty, not on the standings, and the contest can be finalized', isDeepStrictEqual(live, final) && final.length === 1 &&
    score(final, failingUsers[0]) === '1 solved, 10 penalty', final);
  const finished = await queue.submissionsQueue.getJobCountByTypes('completed', 'failed');
  check('no finished submission job stays in Redis', finished === 0, { finished });

  // Submitted through the API: one is queued and then lost with Redis's data, one can't be queued.
  const problem = await Problem.create({ slug: randomUUID(), title: 't', statementMd: 's', difficulty: 'easy', timeLimitMs: 1000, memoryLimitMb: 256, isPublished: true });
  const post = async (userId: string) => {
    const res = await fetch(`http://127.0.0.1:${API_PORTS[0]}/api/submissions`, {
      method: 'POST', headers: { cookie: cookieOf(userId), 'content-type': 'application/json' },
      body: JSON.stringify({ problemSlug: problem.slug, language: 'cpp', code: JSON.stringify({ verdict: 'AC' }) }),
    });
    return { status: res.status, id: ((await res.json()) as { id: string }).id };
  };
  const [before, during] = await createUsers(2);
  await stopAll(workers); // so that the first one is still queued when Redis goes down
  const posted = [await post(before)];
  const hadJob = Boolean(await queue.submissionsQueue.getJob(posted[0].id));
  await stopRedis(false);
  posted.push(await post(during));
  await startRedis();
  workers = await startWorkers(true);
  await until('both submissions to be judged', async () => (await statusOf(posted.map(({ id }) => id))).every((status) => status === 'AC'));
  await allJudged();
  check('Redis outage that also loses the queue: both submissions are judged without a manual command',
    hadJob && posted.every(({ status }) => status === 202) && sum(jobRuns(posted.map(({ id }) => id)).values()) === 2, { hadJob, posted: posted.map(({ status }) => status) });
  await stopAll(workers);

  // Docker restarts a crashed worker; here this script does. The log is lost each time, so count here.
  let crashes = 0;
  let restart = true;
  const preload = [pathToFileURL(join(ROOT, 'scripts/bench/fake-judge-loader.mjs')).href];
  const keepRunning = () => {
    const worker = start('worker-crashing', 'worker/src/index.ts', { JUDGE_CONCURRENCY: '1', FAST_STALL: '1' }, preload);
    worker.once('exit', (code) => {
      if (!restart) return;
      if (code === 1) crashes++;
      keepRunning();
    });
  };
  const crashing = await createContest(1);
  const [crasher] = await insertLost(crashing, await createUsers(1), { verdict: 'CRASH' }, Date.now()); // far younger than 15 minutes
  keepRunning();
  try {
    await until('the crashing submission to get JE', async () => (await statusOf([crasher]))[0].startsWith('JE'), 120_000);
  } finally {
    restart = false;
  }
  const [status] = await statusOf([crasher]);
  const settled = crashes;
  await stopAll([...processes].filter((child) => child.spawnargs.some((arg) => arg.endsWith('worker/src/index.ts'))));
  check('submission that crashes its worker every time: JE after 3 rounds, without waiting for the 15 minutes', status === 'JE3' && settled <= 9, { status, crashes: settled });
}

/** The contest list finds the user's registrations without loading everyone's. */
async function contestList(): Promise<void> {
  const [mine, other] = [await createContest(1), await createContest(1)];
  const [userId, ...others] = await createUsers(300);
  await Contest.updateOne({ _id: mine.id }, { $set: { registeredUserIds: [userId, ...others] } });
  await Contest.updateOne({ _id: other.id }, { $set: { registeredUserIds: others } });
  const registeredFor = async (headers: Record<string, string>) => {
    const res = await fetch(`http://127.0.0.1:${API_PORTS[0]}/api/contests`, { headers });
    const { contests } = (await res.json()) as { contests: { _id: string; isRegistered: boolean }[] };
    return [mine, other].map(({ id }) => contests.find(({ _id }) => _id === id)?.isRegistered);
  };
  const got = [await registeredFor({ cookie: cookieOf(userId) }), await registeredFor({})];
  check('contest list: registered only where the user is, and nowhere when logged out',
    isDeepStrictEqual(got, [[true, false], [false, false]]), got);
}

/** Test files from real storage: with hashes, without them, and with one that doesn't match. */
async function testFiles(): Promise<void> {
  const { PutObjectCommand } = await import('@aws-sdk/client-s3');
  const { s3, BUCKET, ensureBucket } = await import('../api/src/storage.js');
  await ensureBucket();
  const put = (Key: string, Body: string) => s3.send(new PutObjectCommand({ Bucket: BUCKET, Key, Body }));
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
  const createProblem = async (input: string, output: string, withHashes: boolean, storedOutput = output) => {
    const hashes = withHashes ? { inputSha256: sha256(input), outputSha256: sha256(output) } : {};
    const slug = randomUUID();
    const testcase = { key: '01', inputKey: `${slug}/01.in`, outputKey: `${slug}/01.out`, ...hashes };
    await put(testcase.inputKey, input);
    await put(testcase.outputKey, storedOutput);
    const problem = await Problem.create({ slug, title: 't', statementMd: 's', difficulty: 'easy', timeLimitMs: 1000, memoryLimitMb: 256, testcases: [testcase] });
    return { id: problem.id as string, outputKey: testcase.outputKey };
  };
  const hashed = await createProblem('20 22\n', '42\n', true);
  const plain = await createProblem('20 22\n', '42\n', false);
  // Its own contents: a file with the hash of one that is cached already would not be downloaded.
  const wrong = await createProblem('1 2\n', '3\n', true, '4\n');
  const [userId] = await createUsers(1);
  const judge = async (problemId: string, attempts = 1) => {
    const submission = await Submission.create({
      userId, problemId, language: 'cpp', idempotencyKey: randomUUID(),
      code: '#include <iostream>\nint main() { int a, b; std::cin >> a >> b; std::cout << a + b; }',
    });
    await queue.submissionsQueue.add('judge', { submissionId: submission.id }, { jobId: submission.id, attempts });
    await allJudged();
    return submission.id as string;
  };
  const result = async (id: string) => {
    const { status, failedRounds } = await Submission.findById(id).orFail();
    return `${status}, ${failedRounds} failed`;
  };
  try {
    const results = [];
    for (const { id } of [hashed, plain, hashed, plain]) results.push(await result(await judge(id)));
    check('test files with and without stored hashes, first downloaded and then cached: AC', results.every((r) => r === 'AC, 0 failed'), results);

    const failed = await judge(wrong.id);
    const mismatch = await until('the failure to be counted', async () => {
      const text = await result(failed);
      return text.startsWith('queued') && text;
    });
    await put(wrong.outputKey, '3\n');
    const repaired = await result(await judge(wrong.id));
    check("test file that doesn't match its hash: a judge failure, never a verdict, and fine once the file is right",
      mismatch === 'queued, 1 failed' && repaired === 'AC, 0 failed', { mismatch, repaired });
  } finally {
    s3.destroy();
  }
}

/** The race again with real compiling and running, on fewer rounds. */
async function realJudge(): Promise<void> {
  const contest = await createContest(1);
  const users = await createUsers(8);
  await standings(contest.id);
  const real = 'int main() {}'; // the problem has no tests, so anything that compiles is accepted
  for (const userId of users) {
    const docs = await Submission.insertMany([10, 11].map((minute) => ({
      userId, problemId: contest.problems[0], contestId: contest.id, code: real, language: 'cpp',
      idempotencyKey: randomUUID(), createdAt: new Date(contest.startAt + minute * MINUTE),
    })));
    await queue.submissionsQueue.addBulk(docs.map((doc) => ({ name: 'judge', data: { submissionId: doc.id }, opts: { jobId: doc.id } })));
    await allJudged();
  }
  const { rows } = await standings(contest.id);
  const wrong = users.filter((userId) => score(rows, userId) !== '1 solved, 10 penalty');
  check(`real judging by two workers, two ACs at once, ${users.length} users: always one solve`, wrong.length === 0, { wrong: wrong.length });
}

async function main(): Promise<void> {
  const only = arg('only')?.split(',');
  const groups = { races, scoring, flush, lostLock, pageCache, fanout, sockets, edits, contestList, judgeOutage, reconciler, realJudge, testFiles };
  const unknown = only?.filter((name) => !(name in groups));
  if (unknown?.length) throw new Error(`--only takes ${Object.keys(groups).join(', ')}`);
  const wanted = (name: string) => !only || only.includes(name);

  await assertLocalDocker();
  await assertNoLeftovers();
  workDir = mkdtempSync(join(TEMP_ROOT, TEMP_PREFIX));
  configureStack(API_PORTS[0], REDIS_PORT, 'unused', 1);
  let ok = false;
  try {
    log(`starting MongoDB, Redis, 2 APIs and 2 workers${CODE === ROOT ? '' : ` from ${CODE}`}...`);
    await compose('up', '-d', '--wait', 'mongo', 'redis', ...(wanted('testFiles') ? ['minio'] : []));
    Object.assign(process.env, { ...STORAGE, REDIS_URL, JWT_SECRET, GEMINI_API_KEY: 'unused', INTEGRITY_ANALYSIS_ENABLED: 'false', LOG_LEVEL: 'error' });
    await mongoose.connect(MONGO_URI);
    await Promise.all([Contest, Problem, Submission, User].map((model) => (model as typeof Contest).init()));
    queue = await import('../api/src/queue.js');
    redis = (await import('../api/src/redis/client.js')).redisClient;

    // Large enough for the fan-out check; the default of 1 MB would drop the oldest entries.
    await mongoose.connection.db!.createCollection('system.profile', { capped: true, size: 128 * 1024 * 1024 });
    let apis = await startApis();
    const fakeJudged = [races, scoring, flush, lostLock, pageCache, fanout, sockets, edits, contestList];
    if (fakeJudged.some((group) => wanted(group.name))) {
      const workers = await startWorkers(true);
      for (const group of fakeJudged) if (wanted(group.name)) await group();
      await stopAll(workers);
    }
    if (wanted('judgeOutage') || wanted('reconciler')) {
      await stopAll(apis);
      apis = await startApis({ RECONCILE_INTERVAL_MS: String(RECONCILE_MS) });
      if (wanted('judgeOutage')) await judgeOutage();
      if (wanted('reconciler')) await reconciler();
    }
    if (wanted('realJudge') || wanted('testFiles')) {
      const workers = await startWorkers(false);
      if (wanted('realJudge')) await realJudge();
      if (wanted('testFiles')) await testFiles();
      await stopAll(workers);
    }
    ok = failures === 0;
    log(ok ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  } catch (err) {
    for (const name of ['api1', 'api2', 'worker1', 'worker2', 'worker1-real', 'worker2-real', 'worker-crashing']) {
      const text = readLog(name);
      if (text) log(`--- end of ${name}.log\n${text.slice(-1500)}`);
    }
    throw err;
  } finally {
    await stopAll(processes);
    await queue?.closeQueues().catch(() => {});
    await redis?.quit().catch(() => {});
    await mongoose.disconnect().catch(() => {});
    await cleanup();
  }
  process.exitCode = ok ? 0 : 1;
}

await runMain(main);
process.exit();

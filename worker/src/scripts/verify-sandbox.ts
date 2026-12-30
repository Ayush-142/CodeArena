// Manual end-to-end check of the judge sandbox against a REAL Docker daemon. Deliberately not
// part of CI, which has no infrastructure. Needs the codearena-judge:12-bookworm image, but no
// Mongo, Redis or MinIO: test files are read straight from problems/. Run it on an otherwise
// idle machine — several checks depend on timing.
//
//   docker build -f worker/judge/Dockerfile -t codearena-judge:12-bookworm .
//   npm run verify:sandbox --workspace worker
import Docker from 'dockerode';
import { readFileSync, readdirSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { judge } from '../judge.js';
import { runSamples } from '../run.js';
import type { ProblemDoc } from '../models/Problem.js';
import { readAtMost } from '../boundedOutput.js';
import { assertDockerSupported, compileCode, JUDGE_IMAGE, RunSandbox } from '../sandbox.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const LIMITS = { timeLimitMs: 1000, memoryLimitMb: 256 };
const docker = new Docker();

let failures = 0;
function check(name: string, ok: boolean, detail: unknown = ''): void {
  if (!ok) failures++;
  const text = typeof detail === 'string' ? detail : JSON.stringify(detail);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${text ? `  [${text.slice(0, 300)}]` : ''}`);
}

type JudgeProblem = ProblemDoc & { slug: string };
function makeProblem(slug: string, limits: typeof LIMITS, keys: string[], samples: [string, string][] = []) {
  return {
    slug,
    ...limits,
    testcases: keys.map((key) => ({ key, inputKey: `${key}.in`, outputKey: `${key}.out` })),
    samples: samples.map(([input, output]) => ({ input, output })),
  } as unknown as JudgeProblem;
}

async function build(code: string): Promise<Buffer> {
  const compiled = await compileCode(code);
  if (!compiled.ok) throw new Error(`compile failed: ${compiled.compileError}`);
  return compiled.binaryTar;
}

async function withSandbox<T>(code: string, body: (sandbox: RunSandbox) => Promise<T>, tests = 10): Promise<T> {
  const sandbox = new RunSandbox(await build(code), LIMITS, tests);
  try {
    return await body(sandbox);
  } finally {
    await sandbox.close();
  }
}

async function judgeContainers(): Promise<string[]> {
  const list = await docker.listContainers({ all: true, filters: { ancestor: [JUDGE_IMAGE] } });
  return list.map((c) => c.Id);
}

async function countCreates<T>(body: () => Promise<T>): Promise<{ result: T; creates: number }> {
  const seen = new Set<string>();
  const events = await docker.getEvents({ filters: { type: ['container'], event: ['create'], image: [JUDGE_IMAGE] } });
  let buffered = '';
  events.on('data', (chunk: Buffer) => {
    const lines = (buffered += chunk.toString()).split('\n');
    buffered = lines.pop() ?? '';
    for (const line of lines) if (line.trim()) seen.add(JSON.parse(line).Actor.ID);
  });
  const result = await body();
  await new Promise((resolve) => setTimeout(resolve, 500)); // let the last events arrive
  (events as NodeJS.ReadableStream & { destroy(): void }).destroy();
  return { result, creates: seen.size };
}

const ECHO = `#include <iostream>
int main() { long long x; std::cin >> x; std::cout << x << std::endl; }`;

async function solutions(slug: string): Promise<void> {
  const dir = join(ROOT, 'problems', slug);
  const meta = JSON.parse(readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith('.json'))!), 'utf8'));
  const keys = readdirSync(join(dir, 'tests')).filter((f) => f.endsWith('.in')).sort().map((f) => f.slice(0, -3));
  const problem = makeProblem(slug, meta, keys);
  const load = async (_slug: string, filename: string) => readFileSync(join(dir, 'tests', filename), 'utf8');
  for (const [kind, expected] of [['ac', 'AC'], ['wa', 'WA'], ['tle', 'TLE']]) {
    const code = readFileSync(join(ROOT, 'scripts/solutions', `${slug}.${kind}.cpp`), 'utf8');
    const result = await judge(code, problem, load);
    check(`${slug} ${kind} -> ${expected}`, result.verdict === expected, { ...result, output: undefined });
  }
}

async function containerCount(): Promise<void> {
  const keys = Array.from({ length: 50 }, (_, i) => String(i));
  const load = async (_slug: string, filename: string) => filename.split('.')[0];
  const started = Date.now();
  const { result, creates } = await countCreates(() => judge(ECHO, makeProblem('echo', LIMITS, keys), load));
  check('50-test submission: AC with exactly 2 containers', result.verdict === 'AC' && creates === 2, {
    ...result,
    creates,
    wallMs: Date.now() - started,
  });
}

async function trivialRuns(): Promise<void> {
  const LANES = 5;
  const PER_LANE = 100;
  const binary = await build(ECHO);
  const bad: unknown[] = [];
  let slowest = 0;
  const started = Date.now();
  await Promise.all(
    Array.from({ length: LANES }, async (_, lane) => {
      const sandbox = new RunSandbox(binary, LIMITS, PER_LANE);
      try {
        for (let i = 0; i < PER_LANE; i++) {
          const value = String(lane * PER_LANE + i);
          const result = await sandbox.run(value);
          slowest = Math.max(slowest, result.execTimeMs ?? 0);
          if (result.kind !== 'exited' || result.exitCode !== 0 || result.stdout.trim() !== value) bad.push(result);
          // Mix in fresh containers (1 in 5) so both paths meet the exec-start race.
          if (i % 5 === 0) await sandbox.close();
        }
      } finally {
        await sandbox.close();
      }
    }),
  );
  const wallMs = Date.now() - started;
  check('500 trivial runs: zero false verdicts', bad.length === 0, { bad, wallMs, slowestProgramMs: slowest });
}

async function verdicts(): Promise<void> {
  const cases: [string, string, string][] = [
    ['MLE', 'MLE', `#include <vector>
#include <cstring>
#include <cstdlib>
int main() { for (;;) { char* p = (char*)malloc(1 << 24); if (!p) return 1; memset(p, 1, 1 << 24); } }`],
    ['MLE in a child the parent ignores', 'MLE', `#include <cstring>
#include <cstdlib>
#include <cstdio>
#include <unistd.h>
#include <sys/wait.h>
int main() { if (!fork()) for (;;) memset(malloc(1 << 24), 1, 1 << 24); wait(nullptr); puts("1"); }`],
    ['RE (exit code 3)', 'RE', 'int main() { return 3; }'],
    ['RE (segfault)', 'RE', 'int main() { volatile int* p = nullptr; *p = 1; }'],
    ['RE (killed by SIGINT)', 'RE', '#include <csignal>\nint main() { raise(SIGINT); }'],
    ['CE', 'CE', 'int main() { return undefined_name; }'],
    ['forged report on stderr stays RE', 'RE', `#include <cstdio>
int main() { fprintf(stderr, "judge-report exit=0 cpu_ns=1000 wall_ns=1000 procs=0 files=0 oom=0\\n"); puts("1"); return 1; }`],
    ['AC reading /dev/stdin and writing /dev/stdout by path', 'AC', `#include <fstream>
int main() { int x; std::ifstream("/dev/stdin") >> x; std::ofstream("/dev/stdout") << x; }`],
  ];
  await Promise.all(
    cases.map(async ([name, expected, code]) => {
      // 5s, not 1s: on a slow host, touching 256 MB can itself take over a second, which would
      // correctly be a TLE and say nothing about OOM detection.
      const limits = { ...LIMITS, timeLimitMs: 5000 };
      const result = await judge(code, makeProblem('v', limits, ['1']), async () => '1');
      check(`verdict: ${name}`, result.verdict === expected, result);
    }),
  );
}

async function sampleTimeout(): Promise<void> {
  const code = `#include <iostream>
int main() { int x; std::cin >> x; if (x == 2) for (volatile int i = 0;; i = i + 1); std::cout << x; }`;
  const { samples } = await runSamples(code, makeProblem('s', LIMITS, [], [['1', '1'], ['2', '2'], ['3', '3'], ['4', '5']]));
  const got = samples.map((s) => s.verdict).join();
  check('samples after a timeout still run', got === 'AC,TLE,AC,WA', samples.map((s) => [s.verdict, s.execTimeMs]));
}

async function isolation(): Promise<void> {
  const code = `#include <cstdio>
#include <fstream>
#include <string>
#include <sys/ipc.h>
#include <sys/shm.h>
int main() {
  int seen = 0, made = 0;
  for (std::string d : {"/tmp", "/var/tmp", "/dev/shm", "/run/lock"}) {
    std::string f = d + "/.leak";
    if (std::ifstream(f).good()) seen++;
    if (std::ofstream(f) << "x") made++;
  }
  if (shmget(4242, 4096, 0) >= 0) seen++;
  if (shmget(4242, 4096, IPC_CREAT | 0600) >= 0) made++;
  printf("seen=%d made=%d", seen, made);
}`;
  await withSandbox(code, async (sandbox) => {
    const out = [await sandbox.run(''), await sandbox.run('')].map((r) => (r.kind === 'exited' ? r.stdout : r.kind));
    check('files and IPC from one test are invisible to the next', out.every((o) => o === 'seen=0 made=5'), out);
  });

  // Each location on its own must trigger the discard, or one would mask another above.
  for (const path of ['/tmp', '/var/tmp', '/dev/shm', '/run/lock', '/dev/mqueue']) {
    const single = `#include <cstdio>
#include <fcntl.h>
int main() { puts(open("${path}/.leak", O_CREAT | O_EXCL | O_RDWR, 0600) >= 0 ? "new" : "seen"); }`;
    await withSandbox(single, async (sandbox) => {
      const out = [await sandbox.run(''), await sandbox.run('')].map((r) => (r.kind === 'exited' ? r.stdout.trim() : r.kind));
      check(`leftover in ${path} discards the container`, out.join() === 'new,new', out);
    });
  }
}

async function tampering(): Promise<void> {
  const code = `#include <cstdio>
#include <csignal>
#include <fstream>
#include <string>
#include <fcntl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/prctl.h>
#include <unistd.h>
int main() {
  std::string broke;
  // First: anything opened below could itself become fd 3.
  if (fcntl(3, F_GETFD) != -1) broke += "inherited-fd3 ";
  for (const char* f : {"/tmp/a.out", "/tmp/input.txt"}) {
    if (open(f, O_WRONLY) >= 0) broke += "write ";
    if (chmod(f, 0777) == 0) broke += "chmod ";
    if (rename(f, "/tmp/x") == 0) broke += "rename ";
    if (unlink(f) == 0) broke += "unlink ";
  }
  // The program's parent is \`timeout\`, whose parent is the wrapper.
  int wrapperPid = 0;
  std::ifstream stat("/proc/" + std::to_string(getppid()) + "/stat");
  std::string skip; stat >> skip >> skip >> skip >> wrapperPid;
  if (wrapperPid <= 1) broke += "no-wrapper-pid ";
  for (int pid : {getppid(), wrapperPid}) {
    if (kill(pid, 0) == 0 || kill(pid, SIGKILL) == 0) broke += "signal-parent ";
  }
  std::string wrapper = "/proc/" + std::to_string(wrapperPid);
  for (const char* f : {"cpu.stat", "cpu.max", "cgroup.procs"}) {
    if (open((std::string("/sys/fs/cgroup/") + f).c_str(), O_WRONLY) >= 0) broke += "write-cgroup ";
  }
  if (mkdir("/sys/fs/cgroup/x", 0777) == 0) broke += "new-cgroup ";
  rlimit cpu; getrlimit(RLIMIT_CPU, &cpu);
  if (cpu.rlim_max != 2) broke += "cpu-limit-not-set ";
  cpu.rlim_cur = cpu.rlim_max = RLIM_INFINITY;
  if (setrlimit(RLIMIT_CPU, &cpu) == 0) broke += "raise-cpu-limit ";
  if (kill(1, SIGKILL) == 0) broke += "signal-init ";
  if (open((wrapper + "/fd/3").c_str(), O_WRONLY) >= 0 || open((wrapper + "/mem").c_str(), O_RDWR) >= 0) broke += "wrapper-fd ";
  if (setuid(0) == 0) broke += "setuid ";
  if (getgroups(0, nullptr) != 0) broke += "groups ";
  if (prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) != 1) broke += "new-privs ";
  printf("uid=%d gid=%d broke=[%s]", getuid(), getgid(), broke.c_str());
}`;
  await withSandbox(code, async (sandbox) => {
    const { result, creates } = await countCreates(async () => [await sandbox.run('1'), await sandbox.run('2')]);
    const out = result.map((r) => (r.kind === 'exited' ? r.stdout : r.kind));
    check("program can't modify a.out/input.txt or touch the wrapper", out.every((o) => o === 'uid=1000 gid=1000 broke=[]'), {
      out,
      creates,
    });
  });
}

async function leftoverProcesses(): Promise<void> {
  const code = `#include <iostream>
#include <string>
#include <fstream>
#include <unistd.h>
#include <dirent.h>
int main() {
  std::string mode; std::cin >> mode;
  if (mode == "bomb") for (;;) fork();
  if (mode == "bomb-exit") { for (int i = 0; i < 200; i++) if (fork() == 0) for (;;) fork(); std::cout << "done"; return 0; }
  if (mode == "background") {
    if (fork() == 0) for (;;) { std::cout << "noise" << std::endl; usleep(1000); }
    std::cout << "done"; return 0;
  }
  int procs = 0;
  DIR* d = opendir("/proc");
  while (dirent* e = readdir(d)) if (isdigit(e->d_name[0])) procs++;
  std::cout << "procs=" << procs;
}`;
  await Promise.all(
    ['bomb', 'bomb-exit', 'background'].map((mode) =>
      withSandbox(code, async (sandbox) => {
        const started = Date.now();
        const dirty = await sandbox.run(mode);
        const wallMs = Date.now() - started;
        const next = await sandbox.run('ok');
        // PID 1, the wrapper, its `timeout` and the program itself: anything more leaked from the first run.
        const ok = next.kind === 'exited' && next.exitCode === 0 && next.stdout === 'procs=4';
        check(`${mode}: next test unaffected`, ok, { dirty: dirty.kind, wallMs, next });
      }),
    ),
  );
}

async function measureRise<T>(body: () => Promise<T>): Promise<{ result: T; riseMb: number }> {
  const before = process.memoryUsage().rss;
  let peak = before;
  const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 5);
  try {
    const result = await body();
    peak = Math.max(peak, process.memoryUsage().rss);
    return { result, riseMb: Math.round((peak - before) / 1e6) };
  } finally {
    clearInterval(sampler);
  }
}

async function binaryCap(): Promise<void> {
  // Bytes of initialised data. The linker runs out of memory on the larger one even without a
  // cap; the smaller one links, so only the cap keeps it out of the worker's memory.
  for (const [label, ints] of [['800 MB', 200_000_000], ['240 MB', 60_000_000]] as const) {
    const huge = `int a[${ints}] = {1}; int main() {}`;
    const { result, riseMb } = await measureRise(() => judge(huge, makeProblem('b', LIMITS, ['1']), async () => '1'));
    const ok = result.verdict === 'CE' && /too large/.test(result.compileError ?? '') && riseMb < 50;
    check(`${label} program -> CE with a clear message, small memory rise`, ok, { ...result, riseMb });
  }
  const allowed = await compileCode('int a[10000000] = {1}; int main() {}');
  check('40 MB program still compiles', allowed.ok);

  // The compile-time limit stops the cases above first, so exercise the streaming cap on a real
  // Docker archive separately.
  const container = await docker.createContainer({
    Image: JUDGE_IMAGE,
    Cmd: ['sh', '-c', 'truncate -s 800M /tmp/a.out'],
    HostConfig: { NetworkMode: 'none' },
  });
  try {
    await container.start();
    await container.wait();
    const read = await measureRise(async () =>
      readAtMost((await container.getArchive({ path: '/tmp/a.out' })) as Readable, 64 * 1024 * 1024),
    );
    check('streaming cap abandons an 800 MB archive at 64 MB', read.result === null && read.riseMb < 150, {
      riseMb: read.riseMb,
    });
  } finally {
    await container.remove({ force: true });
  }
}

async function outputCap(): Promise<void> {
  const code = `#include <cstdio>
#include <cstring>
int main() {
  int mode; scanf("%d", &mode);
  static char block[65536]; memset(block, 'y', sizeof block);
  if (mode == 0) for (;;) fwrite(block, 1, sizeof block, stdout);
  for (int i = 0; i < 16; i++) fwrite(block, 1, sizeof block, stdout); // exactly 1 MiB
  if (mode == 2) putchar('y');
}`;
  await withSandbox(code, async (sandbox) => {
    await sandbox.run('1'); // warm up buffers and JIT before taking the baseline
    const { result: flood, riseMb } = await measureRise(() => sandbox.run('0'));
    check('endless output -> output-limit (RE), small memory rise', flood.kind === 'output-limit' && riseMb < 50, {
      kind: flood.kind,
      kept: 'stdout' in flood ? flood.stdout.length : null,
      riseMb,
    });
    const exact = await sandbox.run('1');
    const over = await sandbox.run('2');
    const ok = exact.kind === 'exited' && exact.stdout.length === 1024 * 1024 && over.kind === 'output-limit';
    check('exactly 1 MiB passes, one byte more does not', ok, [exact.kind, over.kind]);
  });
  const verdict = await judge(code, makeProblem('flood', LIMITS, ['0']), async () => '0');
  check('flood is judged RE', verdict.verdict === 'RE', { ...verdict, output: verdict.output?.length });

  const errors = await compileCode(`template <int N> struct S { S<N + 1> s; };\n${'undefined_name;\n'.repeat(5000)}`);
  const size = errors.ok ? -1 : Buffer.byteLength(errors.compileError);
  check('huge compiler output is capped at 8 KB', size > 4096 && size <= 8192, `${size} bytes`);
  const noisy = await compileCode(`#warning ${'w'.repeat(20_000)}\nint main() {}`);
  check('huge warnings do not fail a good compile', noisy.ok);
}

// Uses `ms` of CPU by its own clock, then answers correctly.
const burn = (ms: number) => `#include <ctime>
#include <cstdio>
int main() { volatile long x = 0; while (clock() < ${ms} / 1000.0 * CLOCKS_PER_SEC) for (int i = 0; i < 100000; i++) x = x + 1; puts("1"); }`;
const one = async () => '1';

/** Runs body while containers that each compete like another judge run keep every CPU busy. */
async function withBusyCpus<T>(body: () => Promise<T>): Promise<T> {
  const { NCPU } = await docker.info();
  const hogs = await Promise.all(
    Array.from({ length: 2 * NCPU }, () =>
      // Ends by itself, in case this script is killed.
      docker.createContainer({ Image: JUDGE_IMAGE, Cmd: ['timeout', '120', 'sh', '-c', 'while :; do :; done'] }),
    ),
  );
  try {
    await Promise.all(hogs.map((c) => c.start()));
    return await body();
  } finally {
    await Promise.all(hogs.map((c) => c.remove({ force: true })));
  }
}

async function busyMachine(): Promise<void> {
  await withBusyCpus(async () => {
    const limits = makeProblem('busy', LIMITS, ['1', '2', '3']);
    const near = await judge(burn(800), limits, one);
    check('0.8 s of CPU with a 1 s limit is AC on a busy machine', near.verdict === 'AC', near);
    const loop = await judge('int main() { for (;;); }', limits, one);
    check('busy loop is still TLE on a busy machine', loop.verdict === 'TLE', loop);
    // Would be over 1 s, and TLE, if the CPU use of the other containers were counted.
    await withSandbox('#include <unistd.h>\nint main() { sleep(1); }', async (sandbox) => {
      const idle = await sandbox.run('');
      const ok = idle.kind === 'exited' && idle.execTimeMs !== undefined && idle.execTimeMs < 200;
      check("CPU time of other busy containers isn't counted", ok, idle);
    });
  });
}

// About 8 s of CPU for g++, so well over 20 s of wall time when the CPUs are shared.
const SLOW_TO_COMPILE = `#include <bits/stdc++.h>
constexpr int work(int n) { int x = 0; for (int i = 0; i < n; i++) x = (x * 31 + i) % 1000003; return x; }
${Array.from({ length: 21 }, (_, i) => `constexpr int v${i} = work(${250_000 + i});`).join('\n')}
int main() { std::cout << (v0 > 0 ? 1 : 1); }`;

async function busyCompile(): Promise<void> {
  const idleStart = Date.now();
  const idle = await compileCode(SLOW_TO_COMPILE);
  const idleMs = Date.now() - idleStart;
  const start = Date.now();
  const busy = await withBusyCpus(() => compileCode(SLOW_TO_COMPILE));
  const detail = { idleMs, busyMs: Date.now() - start, error: busy.ok ? undefined : busy.compileError.slice(0, 200) };
  check('slow but correct compile succeeds on a busy machine', idle.ok && busy.ok, detail);
}

async function endlessCompile(): Promise<void> {
  const start = Date.now();
  const result = await compileCode(`constexpr long f(long n) { long x = 0; for (long i = 0; i < n; i++) x ^= i; return x; }
${Array.from({ length: 400 }, (_, i) => `static_assert(f(${260_000 + i}) >= 0);`).join('\n')}
int main() {}`);
  const seconds = (Date.now() - start) / 1000;
  const ok = !result.ok && /more than 20s of CPU time/.test(result.compileError) && seconds < 40;
  check('compile over its CPU limit -> CE that says so', ok, { seconds, error: result.ok ? 'compiled' : result.compileError.slice(0, 200) });
}

async function timeLimits(): Promise<void> {
  // [name, source, longest acceptable wall time of the run in ms, expected CPU time range in ms]
  const cases: [string, string, number, [number, number]][] = [
    ['busy loop', 'int main() { for (;;); }', 4000, [1001, 2600]],
    ['busy loop that ignores SIGXCPU', '#include <csignal>\nint main() { signal(SIGXCPU, SIG_IGN); for (;;); }', 4000, [1001, 2600]],
    ['sleeping program', '#include <unistd.h>\nint main() { for (;;) pause(); }', 7000, [0, 200]],
    ['4 busy processes', '#include <unistd.h>\nint main() { fork(); fork(); for (;;); }', 7000, [1001, 5500]],
    ['4 processes, each within the limit', `#include <unistd.h>
#include <sys/wait.h>
#include <ctime>
int main() { for (int i = 0; i < 4; i++) if (!fork()) { while (clock() < 0.5 * CLOCKS_PER_SEC); return 0; } while (wait(0) > 0); }`, 7000, [1900, 2600]],
    ['4 threads, 2 s of CPU together', `#include <pthread.h>
#include <ctime>
void* work(void*) { while (clock() < 2 * CLOCKS_PER_SEC); return 0; }
int main() { pthread_t t[4]; for (auto& x : t) pthread_create(&x, 0, work, 0); for (auto& x : t) pthread_join(x, 0); }`, 7000, [1500, 2600]],
    ['detached child does the work', `#include <unistd.h>
#include <ctime>
int main() { if (!fork()) { setsid(); if (!fork()) for (;;); return 0; } sleep(3); }`, 7000, [1001, 3500]],
  ];
  // One at a time: each one's wall time is part of what is checked.
  for (const [name, code, maxWallMs, [low, high]] of cases) {
    await withSandbox(code, async (sandbox) => {
      const start = Date.now();
      const result = await sandbox.run('');
      const wallMs = Date.now() - start;
      const cpu = result.execTimeMs ?? -1;
      check(`TLE: ${name}`, result.kind === 'timeout' && wallMs < maxWallMs && cpu >= low && cpu <= high, { ...result, wallMs });
    });
  }
}

async function firstAttempt(): Promise<void> {
  const cases: [string, string[], string][] = [
    ['fork bomb', ['TLE', 'RE'], '#include <unistd.h>\nint main() { for (;;) fork(); }'],
    ['memory bomb', ['MLE'], '#include <cstring>\n#include <cstdlib>\nint main() { for (;;) memset(malloc(1 << 24), 1, 1 << 24); }'],
    ['memory bomb in every process', ['MLE', 'TLE'], `#include <cstring>
#include <cstdlib>
#include <unistd.h>
int main() { for (int i = 0; i < 5; i++) fork(); for (;;) { void* p = malloc(1 << 20); if (p) memset(p, 1, 1 << 20); } }`],
    ['output flood', ['RE'], '#include <cstdio>\nint main() { for (;;) puts("yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy"); }'],
    ['output flood from many processes', ['RE'], '#include <cstdio>\n#include <unistd.h>\nint main() { for (int i = 0; i < 5; i++) fork(); for (;;) puts("yyyyyyyyyyyyyyyy"); }'],
  ];
  for (const [name, expected, code] of cases) {
    const start = Date.now();
    const result = await judge(code, makeProblem('hostile', LIMITS, ['1']), one).catch((err) => ({ verdict: `threw: ${err}` }));
    const ok = expected.includes(result.verdict);
    check(`verdict on the first attempt: ${name}`, ok, { ...result, output: undefined, wallMs: Date.now() - start });
  }
}

async function unreadableCpu(): Promise<void> {
  const sandbox = new RunSandbox(await build(ECHO), LIMITS, 1, '/sys/fs/cgroup/missing');
  const outcome = await sandbox.run('1').then((r) => r.kind, (err) => String(err));
  await sandbox.close();
  check('unreadable CPU usage fails the job, gives no verdict', /cannot read the CPU usage/.test(outcome), outcome);
}

/** The limits' environment variables with non-default values. A fresh copy of the module reads them. */
async function customLimits(): Promise<void> {
  const load = async (name: string, env: Record<string, string>) => {
    Object.assign(process.env, env);
    try {
      return (await import(`../sandbox.js?${name}`)) as typeof import('../sandbox.js');
    } finally {
      for (const key of Object.keys(env)) delete process.env[key];
    }
  };
  const compile = async (name: string, env: Record<string, string>, expected: string) => {
    const sandbox = await load(name, env);
    const start = Date.now();
    const result = await sandbox.compileCode(SLOW_TO_COMPILE);
    const error = result.ok ? 'compiled' : result.compileError.slice(0, 200);
    check(`${Object.entries(env).join().replaceAll(',', '=')} is applied`, error === expected, { error, wallMs: Date.now() - start });
  };
  await compile('cpu', { COMPILE_CPU_LIMIT_SECONDS: '2' }, 'compilation used more than 2s of CPU time');
  await compile('wall', { COMPILE_WALL_LIMIT_MS: '3000' }, 'compilation timed out after 3s');

  const { RunSandbox: Custom, wallLimitMs } = await load('run', { WALL_LIMIT_FACTOR: '2', WALL_LIMIT_EXTRA_MS: '500' });
  const sandbox = new Custom(await build('#include <unistd.h>\nint main() { for (;;) pause(); }'), LIMITS, 1);
  try {
    const start = Date.now();
    const result = await sandbox.run('');
    const wallMs = Date.now() - start;
    const ok = wallLimitMs(1000) === 2500 && result.kind === 'timeout' && wallMs >= 2500 && wallMs < 4500; // default: 5000
    check('WALL_LIMIT_FACTOR=2, WALL_LIMIT_EXTRA_MS=500: sleeping program ends after 2.5 s', ok, { ...result, wallMs });
  } finally {
    await sandbox.close();
  }
}

const preexisting = new Set(await judgeContainers());
const started = Date.now();

// Groups run one after another on purpose: overlapping them overloads the Docker VM, and the checks
// on wall time then fail. Takes about five minutes. Name groups to run only those:
//   npm run verify:sandbox --workspace worker -- timeLimits busyMachine
const groups: Record<string, () => Promise<unknown>> = {
  timeLimits,
  busyMachine,
  busyCompile,
  endlessCompile,
  customLimits,
  firstAttempt,
  unreadableCpu,
  containerCount,
  outputCap,
  binaryCap,
  tampering,
  trivialRuns,
  solutions: () => Promise.all(['is-prime', 'two-sum', 'longest-increasing-subsequence'].map(solutions)),
  verdicts,
  isolation: () => Promise.all([sampleTimeout(), isolation(), leftoverProcesses()]),
};
const chosen = process.argv.slice(2);
const unknown = chosen.filter((name) => !(name in groups));
if (unknown.length) throw new Error(`unknown group(s): ${unknown.join(', ')}; there are ${Object.keys(groups).join(', ')}`);
await assertDockerSupported();
for (const [name, body] of Object.entries(groups)) if (!chosen.length || chosen.includes(name)) await body();

const left = (await judgeContainers()).filter((id) => !preexisting.has(id));
check('no judge containers left behind', left.length === 0, left);

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`} in ${Math.round((Date.now() - started) / 1000)}s`);
process.exitCode = failures === 0 ? 0 : 1;

# CodeArena

An online judge and contest platform — Codeforces/LeetCode-style problem solving with a live
verdict pipeline, ICPC-style contests, and a graduated AI hint system that reads your actual
failing code. Built as a portfolio project; see [ARCHITECTURE.md](ARCHITECTURE.md) for the full
design rationale behind every decision below.

There is no live demo at the moment: the Azure VM it ran on is gone. See
[Run it locally](#run-it-locally).

---

## Screenshots

| Solving page — live judging | Contest leaderboard — per-problem ICPC grid | A verdict landing |
|---|---|---|
| ![Solving page](docs/screenshots/solving-page.png) | ![Leaderboard](docs/screenshots/leaderboard.png) | ![Verdict](docs/screenshots/verdict-stamp.png) |

_(Drop the three PNGs above into `docs/screenshots/` — filenames matter, everything else is
already wired up.)_

---

## Architecture

```
                        ┌─────────────┐
                        │   Client     │  Next.js + Tailwind + Monaco
                        └──────┬───────┘
               HTTPS (REST)    │    WSS (Socket.io)
                    ┌──────────┴──────────┐
                    │       Caddy          │  reverse proxy, automatic HTTPS
                    └──┬───────────────┬───┘
             ┌─────────┴────┐   ┌──────┴────────┐
             │  API (Express)│   │ Socket.io      │  same process as the API
             │  stateless    │   │ (Redis adapter)│  in this single-VM deploy —
             └──┬───────┬───┘   └──────┬─────────┘  see ARCHITECTURE.md §12
                │       ▼              ▼
                │   ┌────────────────────────────┐
                │   │           REDIS             │
                │   │ 1. BullMQ queue (submit/run)│
                │   │ 2. Pub/Sub (ch:verdicts,    │
                │   │    ch:run, ch:leaderboard,  │
                │   │    ch:hints)                │
                │   │ 3. ZSET (live leaderboards) │
                │   │ 4. Rate limits              │
                │   │ 5. Cache (hints)            │
                │   │ 6. Metrics                  │
                │   └──────┬─────────────────────┘
                │          │ consume jobs
                │          ▼
                │   ┌──────────────────┐     ┌──────────────┐
                │   │  Judge Worker     │────▶│ Docker       │
                │   │                   │     │ Sandbox      │
                │   └──────┬───────────┘     │ (per submit) │
                │          │                 └──────┬───────┘
                ▼          ▼                        │ reads
         ┌─────────────────────┐          ┌────────────────┐
         │      MongoDB         │          │   Silo (S3)    │
         │  users, problems,    │          │ test case files│
         │  submissions,        │          └────────────────┘
         │  contests, hints     │
         └─────────────────────┘
                                  ┌─────────────────┐
         API (hint endpoint) ────▶│  Google Gemini   │
                                  │  (free tier)     │
                                  └─────────────────┘
```

## Stack

| Layer | Technology |
|---|---|
| Frontend | Next.js (App Router) + TypeScript + Tailwind CSS |
| API | Node.js + Express + TypeScript (strict) |
| Judge worker | Node.js + TypeScript, BullMQ consumer, dockerode |
| Sandbox | Docker containers: one to compile, one reused across a submission's tests |
| Database | MongoDB + Mongoose |
| Coordination | Redis (queue, pub/sub, leaderboards, rate limits, cache, metrics) |
| Real-time | Socket.io + Redis adapter |
| LLM | Google Gemini API (`gemini-2.5-flash-lite`, free tier) |
| Editor | Monaco |
| Logging | pino (structured JSON) |
| Reverse proxy | Caddy (automatic HTTPS) |
| CI | GitHub Actions |

## Key design decisions

Each of these is a deliberate tradeoff, not a default — see the linked ARCHITECTURE.md section
for the full reasoning and the alternative that was rejected.

- **Queue decoupling** (§2, §5) — the API never runs user code; it only enqueues a job and
  returns `202` immediately. Judging throughput and API responsiveness scale independently.
- **Sandbox flags are non-negotiable** (§6) — `--network=none`, memory/CPU/pids caps, an output cap,
  the program run as an unprivileged user, a CPU-time limit with a wall-clock backstop. Never
  weakened for convenience, including in CI. (A read-only root filesystem is planned, not yet in place.)
- **Time limits count CPU time** — a busy machine makes a program wait, and waiting is not the
  program's fault. The judge reads the CPU time of all its processes and threads from the container's
  cgroup, which the program can't change. See [Time limits](#time-limits).
- **One run container per submission, reused only while clean** — tests share a container to
  avoid paying container start-up for each one. After a timeout, OOM, non-zero exit, or any
  leftover process or file, it is discarded and the next test gets a fresh one, so no test can
  see or affect another.
- **Redis's six jobs, kept distinct** (§7) — queue, pub/sub, leaderboards, rate limits, cache,
  and metrics. Each is a separate interview answer, not one blob of "Redis does
  stuff."
- **Push for speed, pull for correctness** (§8) — every socket event is a "go refetch" nudge; the
  REST response is always the source of truth. A dropped WebSocket message never corrupts state.
- **Each API instance delivers to its own sockets** (§8) — every instance receives every `ch:*`
  message from Redis and emits it only to the clients connected to it, so nobody gets an event twice.
- **Scores are recalculated, not incremented** (§5, §7) — after each contest verdict the worker works
  out that user's whole score from MongoDB and writes it with `ZADD`, under a per-contest Redis lock.
  So the order in which verdicts arrive, parallel workers and repeated jobs can't change the result,
  and live, rebuilt and final standings match. A `ready` marker keeps an incomplete board from being
  shown after a Redis flush. Users with only CE or unjudged submissions aren't on the board.
- **A score change costs the same for 10 or 1000 viewers** (§7, §8) — leaderboard updates go out at most
  once a second per contest and API instance, browsers wait a random 0-1 s before refetching, and pages
  of a running contest are cached in Redis under a random version that changes with every board change.
  Only the default pages of 50 are cached, so requests for odd offsets or limits can't fill Redis.
  The board is checked before a cached page is used, so an outdated one is never shown. With 200 viewers
  and 20 accepted solutions in 2 s: 596 requests instead of 4000, and 64 MongoDB queries instead of 8000.
- **Hint quota is a four-gate, refundable budget** (§9) — the entire deployed app shares a
  confirmed 20-requests/day Gemini quota; per-user, per-minute, and per-day gates all provisionally
  consume and refund on failure, and a content-addressed cache serves repeat failures for free.
- **Run vs. Submit are structurally separate** (§5) — Run-on-samples uses its own BullMQ queue and
  never creates a `Submission` document, so it is *incapable* of scoring a contest or unlocking
  hints — not prevented by a check, prevented by having nothing to check.

- **A submission can't get lost** (§5, §11) — MongoDB decides what must be judged. Once a minute, one
  API instance queues every submission that has no verdict and no job again, for example after a Redis
  outage. The job's ID is the submission's, so none is queued twice. A submission that crashes its worker in
  three rounds gets `JE` ("Judge error, not your fault"). If judging fails in any other way, that also
  takes 15 minutes (`JUDGE_ERROR_MIN_AGE_MS`), so a shorter outage of Docker or storage only delays
  verdicts. `JE` never counts in a contest.

- **Test files are cached by content** (§6) — seeding stores each file's SHA-256 in the problem. The
  worker keeps files on disk under that hash and checks them after download, so a judged submission needs
  no storage request, and a wrong file is a retried judge failure, never a wrong verdict.

## Scaling & performance

Workers and API instances can be added without code changes, because everything they share is in
MongoDB and Redis. That needed work in the code first: scoring used to depend on the order of the
verdicts. `npm run verify:scaling` checks it with two workers and two API instances — see [ARCHITECTURE.md §12](ARCHITECTURE.md#12-scaling-story-deploy-level-not-code-level) for the
full 10x/100x/beyond story. It was previously deployed on a single Azure B2s VM (2 vCPU / 4GB RAM)
running every service via Docker Compose — see [DEPLOY.md](DEPLOY.md).

**Several API instances need sticky sessions.** Socket.io connects with HTTP long-polling before it
switches to WebSocket, and all requests of one session must reach the same instance; any other one
answers `400 Session ID unknown`. Configure the load balancer to send each client to the same instance
(for example by cookie). The alternative is to allow only the `websocket` transport in the frontend,
which has no fallback where WebSockets are blocked. The production setup in this repo runs one API
instance, so it needs neither.

### Before/after: judge worker

The same 30 submissions, judged by the worker from before the reusable run container (A) and by the
current one (B and C). These are the numbers of the latest of two full runs:

| Worker | 30 submissions, median (range) | Clean rounds | Verdicts/min | Time per correct submission, median |
|---|---|---|---|---|
| A: before (`27f7461`), one at a time | 108.8 s (108.7 - 108.9) | 2 of 5 | 16.5 | 4.2 s |
| B: current (`da99701`), `JUDGE_CONCURRENCY=1` | 60.8 s (60.5 - 61.6) | 5 of 5 | 29.6 | 1.9 s |
| C: current (`da99701`), `JUDGE_CONCURRENCY=2` | 47.4 s (47.0 - 49.6) | 5 of 5 | 38.0 | 3.0 s |

- **The script claimed no improvement for B or C against A in this run**, because the old worker gave a
  wrong verdict in 3 of the 5 rounds. A round with a wrong verdict isn't used for a comparison, and a claim
  needs the same result in at least 4 of 5 rounds, so the 2 that were left can't support one. In those two,
  B took 44% less time than A, and C 56% and 57% less.
- **The first run had 5 clean rounds**, and there the script did claim both: B took a median of 46% less
  time than A, and C 58% less, each faster in every round.
- **Wrong verdicts in both runs together: old worker 6 of 396, current worker 0 of 756.** This counts every
  submission, including warm-ups and the synthetic problem below. All 6 were correct submissions: 5 got RE
  and 1 got CE.
- **C trades latency for throughput.** It finished the batch 22% sooner than B in both runs, but each
  submission takes longer to judge (3.0 s against 1.9 s) because two share the machine's 2 cores. Time
  per submission excludes waiting in the queue.
- **Synthetic 50-test problem:** 3 correct submissions took a median of 83.9 s on A and 17.8 s on B, 79%
  less (78% in the first run; 4 of 5 rounds were usable in each). The problem was generated to show the
  cost per test and doesn't represent typical submissions. C was not run on it.

Compare setups within a run, not seconds between the runs: A is the same code in both, yet its median was
99.9 s in the first and 108.8 s in the second.

Machine: GitHub Codespace, 2 cores of an AMD EPYC 7763, 8 GB RAM, no swap; Docker 29.10.2, Node 22.

Method: `npm run benchmark:small`, twice on 2026-12-30. Each measurement judges the same 21 AC, 6 WA and
3 TLE submissions in the same order, all queued before the worker starts, and is timed from the first job
start to the last verdict. After one warm-up each, the setups ran 5 rounds in rotated order. Within a run,
all three used the same judge image and problems.

Raw results, with every round and step timings:

- Latest run: [summary](scripts/results/small-benchmark-2026-12-30-2.md),
  [JSON](scripts/results/small-benchmark-2026-12-30-2.json)
- First run, with B and C at `39a218b`: [summary](scripts/results/small-benchmark-2026-12-30.md),
  [JSON](scripts/results/small-benchmark-2026-12-30.json)

An earlier `benchmark:local` attempt on a laptop short of memory was [incomplete](scripts/results/local-benchmark-2026-12-30-incomplete.txt) and supports no conclusion.

### Historical results from the former Azure VM

Three independent load tests from July 2026 against the B2s VM (2 vCPU / 4 GB), which no longer
exists: the judge pipeline under sustained submission load, the C++ compile step in isolation, and
the read path (pages + API) pushed to its breaking point. Raw output for every number below is
saved under `scripts/results/`.

> **Don't compare these with the before/after results above.** The hardware is different, and the judge
> figures (sections 1 and 2) are from before the worker reused one run container per submission.

#### 1. Judge pipeline (submit → verdict)

**15 bots, 3 max in-flight submissions per bot (45 applied concurrency), 5-minute sustained run**,
solution mix ~70% AC / 20% WA / 10% TLE (`simulate-contest.ts --load` — see DEPLOY.md's
"Acceptance / load test" section).

| Metric | Measured |
|---|---|
| Sustained judge throughput | 19.1 verdicts/min |
| Peak queue depth | 45 jobs |
| Judge latency (enqueue→verdict) — p50 | 140.7 s |
| Judge latency (enqueue→verdict) — p95 | 144.3 s |
| `POST /api/submissions` latency — mean | 159 ms |
| `POST /api/submissions` latency — p95 | 416 ms |
| Queue drain time after load stopped | 140.1 s |

- **API stays fast, judging queues up.** `POST /api/submissions` is O(1) work (write the Mongo
  doc, enqueue the job) that never blocks on queue depth — exactly as designed (ARCHITECTURE.md
  §2's queue-decoupling principle). The 140s+ judge latency came entirely from a single BullMQ
  worker processing one job at a time (`worker/src/index.ts`) behind a 45-deep queue.
- **Throughput ceiling is judge-worker CPU** (19.1 verdicts/min here), which scales horizontally
  on queue depth (§12) — a separate ramp test found ~19 verdicts/min sustained capacity
  independently, consistent with this run.

Raw output: `scripts/results/load-test-2026-07-15.txt`

#### 2. C++ compile time (precompiled header)

Precompiling `<bits/stdc++.h>` into the judge image (`worker/judge/Dockerfile`) — 5 timed
compiles per sample directly against the deployed judge container, median of the last 4 after a
warm-up discard.

| Sample | Compile time reduction |
|---|---|
| short (is-prime, 22 lines) | 75.9% |
| medium (two-sum, 22 lines) | 74.9% |
| long (~150 lines: segment tree, BFS, DSU) | 56.1% |
| **Average** | **~70%** |

Compile is only **~8% of total judge latency** even with the fix (~3.2s typical judge wall time
was dominated by BullMQ pickup and the per-test container spin-up used at the time) — a compile-time win
specifically, not a proportional judge-latency win.

Raw output: `scripts/results/pch-compile-benchmark-2026-07-15.txt`

#### 3. Read-path ceiling (k6)

`scripts/k6-pages.js` ramps 250 → 500 → 750 → 1000 concurrent virtual users against a 50/50 mix
of page routes (`/problems`, `/problems/:slug`, `/contests/:id`, `/contests/:id/leaderboard`) and
their JSON API equivalents, run from an operator's own machine against the deployed VM.

First pass found the deployed Caddy reverse proxy repeatedly **OOM-killed under load** — its
`mem_limit` was 64m, confirmed via the VM's own kernel log (`sudo journalctl -k`), not just
inferred. Raised to 512m; re-measured clean:

| VUs | API p95 | Page p95 | Errors |
|---|---|---|---|
| 250 | 119 - 125 ms | 230 - 257 ms | 0 |
| 500 | 128 - 134 ms | 326 - 607 ms | 0 |
| 750 | 150 - 162 ms | 2.28 - 2.65 s | 0 |
| 1000 | 132 - 141 ms | 13.6 - 14.3 s | 0 |

- **500 VUs is fully clean.** API endpoints stay flat around ~140ms p95 all the way through
  1000 VUs — never the bottleneck.
- **Page latency queues past 750 VUs** (Next.js SSR rendering contending for the VM's 2 shared
  vCPUs) — but with **zero failures at every VU count tested**: a pure latency ceiling, not a
  crash.

Raw output: `scripts/results/k6-ceiling-2026-07-15.txt` (the OOM diagnosis) and
`scripts/results/k6-ceiling-v2-2026-07-15.txt` (the post-fix re-measurement).

## Run it locally

You need Node 22, Docker, and ports 3000, 3001, 6379, 9000, 9001 and 27017 free.

```bash
npm install
cp api/.env.example api/.env
cp worker/.env.example worker/.env
cp frontend/.env.example frontend/.env.local
docker compose up -d          # Mongo, Redis, Silo (S3 storage)
docker build -f worker/judge/Dockerfile -t codearena-judge:12-bookworm .   # the judge sandbox image
npm run seed                  # 7 problems, demo users, 2 demo contests
```

Then, in three separate terminals:

```bash
npm run dev:api         # :3001
npm run dev:worker      # BullMQ consumer, no HTTP port
npm run dev:frontend    # :3000
```

Open `http://localhost:3000` and log in as `alice` / `DemoPass123`. `/styleguide` is the living
design-system reference. AI hints need a real `GEMINI_API_KEY` in `api/.env`; everything else works
without one. `docker compose down` stops the databases.

After changing the judge sandbox, check it against real Docker (manual, not part of CI; takes about
five minutes and needs only the judge image, no Mongo/Redis/storage):

```bash
npm run verify:sandbox --workspace worker
```

After changing contest scoring, the queue, test files or sockets, check them with two workers and two API
instances (manual, not part of CI; takes about five minutes). It starts its own MongoDB, Redis and storage on ports
13001 to 13004 and 13011, needs the judge image, and removes everything afterwards:

```bash
npm run verify:scaling                      # everything
npm run verify:scaling -- --only=scoring    # one group; the script's header lists them
```

### Time limits

The worker needs Docker on a cgroup v2 host and refuses to start without it (`docker info` shows
`Cgroup Version: 2`).

| | CPU time | Wall-clock backstop | Over the limit |
|---|---|---|---|
| Program | the problem's limit | 3 x the limit + 2 s | TLE |
| `g++` | 20 s | 60 s | CE |

A busy loop is stopped 0.25 to 1.25 s of CPU time after its limit, because the kernel limit that stops
it counts whole seconds. Programs that sleep, hang or use several processes run until the backstop.

The `g++` limits are set by `COMPILE_CPU_LIMIT_SECONDS` and `COMPILE_WALL_LIMIT_MS`. They replace
`COMPILE_TIMEOUT_MS`; the worker exits at startup if that is still set, or if any limit is invalid.

**The backstop is a trade-off.** A program with a 1 s limit can occupy the worker for 5 s by sleeping.
Raising `WALL_LIMIT_FACTOR` or `WALL_LIMIT_EXTRA_MS` makes that longer. Lowering them makes a false TLE
more likely on a busy machine: with the defaults, a program at its limit needs about a third of a CPU,
or a little less.

**Keep `JUDGE_CONCURRENCY` no higher than the number of CPUs.** More submissions than CPUs don't finish
sooner, and each gets a smaller share, which brings the backstop closer. Sharing a CPU also raises CPU
time itself, through shared caches and hyper-threads, so a solution very close to its limit can still
fail on an overloaded machine.

### Benchmark the judge worker

```bash
npm run benchmark:local                              # the full comparison
npm run benchmark:local -- --minutes=1 --rounds=1    # a quick trial
npm run benchmark:local -- --cleanup                 # only needed if a run was force-killed
npm run timings:local                                # time per judging step, old and new worker
npm run benchmark:small                              # resumable comparison for a 2-core / 8 GB machine
npm run benchmark:small -- --trial                   # one short round, estimates the full duration
```

All compare the worker from before the reusable sandbox (a fixed commit) with the one in your
checkout; `benchmark:local` also takes `--base=<commit>`. They need only Docker and `npm install`:
they start their own stack, on ports 13001 to 13004, and remove it afterwards without touching other
containers or volumes. `benchmark:local` refuses a non-local `BASE_URL`. Results go to
`scripts/results/`. Allow about 2 hours for the full comparison, and close other programs first: low
memory makes the results noise.

`benchmark:small` needs no API or bots: it queues the same 30 submissions for the old worker and for
this one at concurrency 1 and 2, in 5 rounds, then compares old and new on a synthetic 50-test
problem. It saves after every run; after a Ctrl+C, the same command continues where it stopped. It
needs 2 GB of available memory before each run and a clean checkout of what it measures. The full
benchmark takes about 35 minutes on a 2-core Codespace.

### GitHub Codespaces

`.devcontainer/` provides Node 22 and a Docker daemon on a 2-core / 8 GB machine. The dev container
and `benchmark:small` both work on Codespaces; the before/after results above were measured there.

## Docs

- [ARCHITECTURE.md](ARCHITECTURE.md) — the authoritative design reference, read this first
- [DEPLOY.md](DEPLOY.md) — the runbook used for the former Azure VM deployment
- [DEMO.md](DEMO.md) — a scripted walkthrough of a live demo, including deliberate failure
  scenarios
- `/styleguide` — the design-system reference (ships to production)

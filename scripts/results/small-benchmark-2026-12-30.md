# Small judge benchmark

Complete: 30 runs.

## 30 submissions (70% AC, 20% WA, 10% TLE)

- **Improvement, B vs A:** B was faster than A in 5 of 5 rounds; time change: median -46%, range -49% to -45%.
- **Improvement, C vs A:** C was faster than A in 5 of 5 rounds; time change: median -58%, range -60% to -57%.
- **Improvement, C vs B:** C was faster than B in 5 of 5 rounds; time change: median -22%, range -23% to -20%.

| Setup | Clean runs | Median (s) | Range (s) | Verdicts/min at the median |
| --- | --- | --- | --- | --- |
| A: old worker, concurrency 1 | 5 of 5 | 99.9 | 99.2 to 105.4 | 18.0 |
| B: this branch, concurrency 1 | 5 of 5 | 54.1 | 53.5 to 54.7 | 33.3 |
| C: this branch, concurrency 2 | 5 of 5 | 42.2 | 41.9 to 43.5 | 42.6 |

| Round | A (s) | B (s) | C (s) | B vs A | C vs A | C vs B |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 104.3 | 54.7 | 43.5 | -48% | -58% | -20% |
| 2 | 99.9 | 54.1 | 42.3 | -46% | -58% | -22% |
| 3 | 99.2 | 54.0 | 42.2 | -46% | -57% | -22% |
| 4 | 99.9 | 54.5 | 41.9 | -45% | -58% | -23% |
| 5 | 105.4 | 53.5 | 41.9 | -49% | -60% | -22% |

## Synthetic: 50-test problem

Not a real problem of this repo: 50 tiny generated tests, 3 correct submission(s) per run, made to show the cost per test. It says nothing about typical submissions.

- **Improvement, B vs A:** B was faster than A in 4 of 5 rounds; time change: median -78%, range -78% to -78%; unusable or missing rounds: 2.

| Setup | Clean runs | Median (s) | Range (s) | Verdicts/min at the median |
| --- | --- | --- | --- | --- |
| A: old worker, concurrency 1 | 4 of 5 | 86.5 | 76.8 to 90.4 | 2.1 |
| B: this branch, concurrency 1 | 5 of 5 | 19.3 | 16.7 to 19.5 | 9.3 |

| Round | A (s) | B (s) | B vs A |
| --- | --- | --- | --- |
| 1 | 76.8 | 16.7 | -78% |
| 2 | 74.2 (wrong verdicts) | 16.7 | - |
| 3 | 90.4 | 19.5 | -78% |
| 4 | 86.6 | 19.4 | -78% |
| 5 | 86.5 | 19.3 | -78% |

## Wrong verdicts, false CEs and failed runs

Every run, including warm-ups and failed attempts that were later repeated.

| Problem set | Setup | Runs | Failed runs | Submissions | Wrong verdicts | of which false CE | No verdict | Retried |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| main | A | 6 | 0 | 180 | 0 | 0 | 0 | 0 |
| main | B | 6 | 0 | 180 | 0 | 0 | 0 | 0 |
| main | C | 6 | 0 | 180 | 0 | 0 | 0 | 0 |
| synthetic | A | 6 | 0 | 18 | 1 | 0 | 0 | 0 |
| synthetic | B | 6 | 0 | 18 | 0 | 0 | 0 | 0 |

- synthetic round 2, A, submission 3 (synthetic-50-tests): **RE instead of AC**, test 39

## Step timings

Medians over the correct submissions judged AC in the measured rounds. Each cell is its own median, so columns do not add up exactly.

| Step (ms per submission) | A (n=105) | B (n=105) | C (n=105) |
| --- | --- | --- | --- |
| MongoDB | 7 | 6 | 11 |
| test-file fetch | 30 | 26 | 51 |
| compile container: create | 62 | 60 | 91 |
| compile container: start | 141 | 135 | 207 |
| copy source in | 3 | 3 | 4 |
| compile (g++) | 576 | 544 | 935 |
| copy binary out | 3 | 3 | 5 |
| compile container: remove | 96 | 93 | 159 |
| run container: create | 368 | 57 | 90 |
| run container: start | 870 | 134 | 231 |
| copy binary in | 19 | 3 | 5 |
| test: copy input | 16 | 17 | 30 |
| test: exec | 1001 | 440 | 673 |
| test: inspect | 6 | 0 | 0 |
| run container: remove | 573 | 87 | 151 |
| Redis publish and metrics | 2 | 1 | 3 |
| contest scoring | 0 | 0 | 0 |
| **Total** | 3799 | 1674 | 2817 |

Synthetic 50-test problem:

| Step (ms per submission) | A (n=14) | B (n=15) |
| --- | --- | --- |
| MongoDB | 13 | 12 |
| test-file fetch | 278 | 273 |
| compile container: create | 72 | 75 |
| compile container: start | 163 | 138 |
| copy source in | 4 | 4 |
| compile (g++) | 510 | 465 |
| copy binary out | 4 | 4 |
| compile container: remove | 100 | 112 |
| run container: create | 3602 | 67 |
| run container: start | 8181 | 156 |
| copy binary in | 193 | 3 |
| test: copy input | 170 | 202 |
| test: exec | 8994 | 4363 |
| test: inspect | 68 | 0 |
| run container: remove | 5816 | 101 |
| Redis publish and metrics | 2 | 2 |
| contest scoring | 0 | 0 |
| **Total** | 28568 | 6056 |

## Every run

| Started | Problem set | Round | Setup | Time (s) | Available memory (MB) | Lowest during run (MB) | Free memory (MB) | Swap used / total (MB) | Pages swapped | Load | Commit |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-30T11:54:42.352Z | main | warm-up | A | 109.5 | 5145 | 4656 | 326 | 0 / 0 | 0 | 4.44 | 39a218b |
| 2026-12-30T11:56:36.775Z | main | warm-up | B | 57.5 | 5145 | 4867 | 376 | 0 / 0 | 0 | 3.11 | 39a218b |
| 2026-12-30T11:57:44.204Z | main | warm-up | C | 46.2 | 4932 | 4855 | 215 | 0 / 0 | 0 | 4.32 | 39a218b |
| 2026-12-30T11:58:33.901Z | main | 1 | A | 104.3 | 4946 | 4653 | 310 | 0 / 0 | 0 | 5.84 | 39a218b |
| 2026-12-30T12:00:22.564Z | main | 1 | B | 54.7 | 4971 | 4824 | 255 | 0 / 0 | 0 | 2.63 | 39a218b |
| 2026-12-30T12:01:26.810Z | main | 1 | C | 43.5 | 5047 | 4662 | 371 | 0 / 0 | 0 | 2.79 | 39a218b |
| 2026-12-30T12:02:13.893Z | main | 2 | B | 54.1 | 5046 | 4847 | 316 | 0 / 0 | 0 | 4.42 | 39a218b |
| 2026-12-30T12:03:11.730Z | main | 2 | C | 42.3 | 5071 | 4803 | 348 | 0 / 0 | 0 | 4.72 | 39a218b |
| 2026-12-30T12:03:57.884Z | main | 2 | A | 99.9 | 4945 | 4628 | 290 | 0 / 0 | 0 | 5.98 | 39a218b |
| 2026-12-30T12:05:41.052Z | main | 3 | C | 42.2 | 4912 | 4775 | 243 | 0 / 0 | 0 | 3.40 | 39a218b |
| 2026-12-30T12:06:32.063Z | main | 3 | A | 99.2 | 5050 | 4840 | 380 | 0 / 0 | 0 | 5.44 | 39a218b |
| 2026-12-30T12:08:15.385Z | main | 3 | B | 54.0 | 5076 | 4820 | 453 | 0 / 0 | 0 | 4.05 | 39a218b |
| 2026-12-30T12:09:18.208Z | main | 4 | A | 99.9 | 4997 | 4840 | 362 | 0 / 0 | 0 | 3.71 | 39a218b |
| 2026-12-30T12:11:01.837Z | main | 4 | B | 54.5 | 5140 | 4915 | 359 | 0 / 0 | 0 | 3.89 | 39a218b |
| 2026-12-30T12:12:04.995Z | main | 4 | C | 41.9 | 5112 | 4842 | 345 | 0 / 0 | 0 | 4.34 | 39a218b |
| 2026-12-30T12:12:49.924Z | main | 5 | B | 53.5 | 5127 | 4887 | 398 | 0 / 0 | 0 | 6.39 | 39a218b |
| 2026-12-30T12:13:47.783Z | main | 5 | C | 41.9 | 5130 | 4857 | 375 | 0 / 0 | 0 | 5.81 | 39a218b |
| 2026-12-30T12:14:32.846Z | main | 5 | A | 105.4 | 5135 | 4271 | 405 | 0 / 0 | 0 | 7.27 | 39a218b |
| 2026-12-30T12:16:22.134Z | synthetic | warm-up | A | 76.2 | 4630 | 3952 | 331 | 0 / 0 | 0 | 4.85 | 39a218b |
| 2026-12-30T12:17:46.979Z | synthetic | warm-up | B | 16.9 | 4135 | 3938 | 345 | 0 / 0 | 0 | 3.07 | 39a218b |
| 2026-12-30T12:18:12.444Z | synthetic | 1 | A | 76.8 | 4143 | 3919 | 323 | 0 / 0 | 0 | 3.61 | 39a218b |
| 2026-12-30T12:19:33.453Z | synthetic | 1 | B | 16.7 | 4127 | 3916 | 343 | 0 / 0 | 0 | 4.90 | 39a218b |
| 2026-12-30T12:19:58.862Z | synthetic | 2 | B | 16.7 | 4117 | 3948 | 359 | 0 / 0 | 0 | 5.16 | 39a218b |
| 2026-12-30T12:20:19.328Z | synthetic | 2 | A | 74.2 | 4153 | 3903 | 381 | 0 / 0 | 0 | 5.01 | 39a218b |
| 2026-12-30T12:21:37.786Z | synthetic | 3 | A | 90.4 | 3989 | 3798 | 215 | 0 / 0 | 0 | 3.64 | 39a218b |
| 2026-12-30T12:23:17.768Z | synthetic | 3 | B | 19.5 | 3987 | 3796 | 343 | 0 / 0 | 0 | 3.84 | 39a218b |
| 2026-12-30T12:23:46.832Z | synthetic | 4 | B | 19.4 | 4017 | 3829 | 365 | 0 / 0 | 0 | 3.86 | 39a218b |
| 2026-12-30T12:24:10.600Z | synthetic | 4 | A | 86.6 | 4156 | 3946 | 376 | 0 / 0 | 0 | 3.81 | 39a218b |
| 2026-12-30T12:25:40.882Z | synthetic | 5 | A | 86.5 | 4145 | 3951 | 362 | 0 / 0 | 0 | 3.17 | 39a218b |
| 2026-12-30T12:27:16.004Z | synthetic | 5 | B | 19.3 | 4005 | 3910 | 206 | 0 / 0 | 0 | 3.67 | 39a218b |

## Machine and versions

|  |  |
| --- | --- |
| cpuModel | AMD EPYC 7763 64-Core Processor |
| cpus | 2 |
| memoryMb | 7942 |
| swapMb | 0 |
| dockerVersion | 29.10.2-3 (Debian GNU/Linux 12 (bookworm) (containerized), kernel 6.8.0-1073-azure) |
| node | v22.23.5 |
| commit of A | 27f746148f9d34a93b84eae762f8e1ccbf884af9 |
| commit of B and C | 39a218bc4d902d695e1a95228d70a822c892a1e9 |
| judgeImage | sha256:aa2eb6a248edb72995768a80fc89dfd143b9bc436aa56b9d57c391cabb1442c1 |
| other running containers at the start | 0 |

## Method

- All jobs of a run are queued before its worker starts. Time is from the first job start to the last saved verdict, so starting the worker is not included.
- Every run starts a new worker with an empty Redis, no earlier submissions and an empty test-file cache.
- A setup counts as faster or slower only if that holds in at least 4 of 5 rounds, comparing runs of the same round. If two setups were equally fast, one given setup would still pass this about 19% of the time by chance, so look at the size and range too.
- Rounds with a wrong verdict or a failed run in either setup are not used for that comparison, nor are those runs in the medians.
- A is the old worker plus `scripts/bench/old-worker-timings.patch`, which only adds the step timing that B and C already have.
- "Available memory" is what programs can still get, including reclaimable cache; at least 2 GB of it is required before each run.

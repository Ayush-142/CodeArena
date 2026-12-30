# Small judge benchmark

Complete: 30 runs.

## 30 submissions (70% AC, 20% WA, 10% TLE)

- **No improvement claimed, B vs A:** B was faster than A in 2 of 5 rounds; time change: median -44%, range -44% to -44%; unusable or missing rounds: 1, 2, 3.
- **No improvement claimed, C vs A:** C was faster than A in 2 of 5 rounds; time change: median -57%, range -57% to -56%; unusable or missing rounds: 1, 2, 3.
- **Improvement, C vs B:** C was faster than B in 5 of 5 rounds; time change: median -22%, range -23% to -19%.

| Setup | Clean runs | Median (s) | Range (s) | Verdicts/min at the median |
| --- | --- | --- | --- | --- |
| A: old worker, concurrency 1 | 2 of 5 | 108.8 | 108.7 to 108.9 | 16.5 |
| B: this branch, concurrency 1 | 5 of 5 | 60.8 | 60.5 to 61.6 | 29.6 |
| C: this branch, concurrency 2 | 5 of 5 | 47.4 | 47.0 to 49.6 | 38.0 |

| Round | A (s) | B (s) | C (s) | B vs A | C vs A | C vs B |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 106.2 (wrong verdicts) | 61.6 | 47.7 | - | - | -23% |
| 2 | 106.5 (wrong verdicts) | 61.0 | 49.6 | - | - | -19% |
| 3 | 108.7 (wrong verdicts) | 60.7 | 47.4 | - | - | -22% |
| 4 | 108.9 | 60.8 | 47.4 | -44% | -56% | -22% |
| 5 | 108.7 | 60.5 | 47.0 | -44% | -57% | -22% |

## Synthetic: 50-test problem

Not a real problem of this repo: 50 tiny generated tests, 3 correct submission(s) per run, made to show the cost per test. It says nothing about typical submissions.

- **Improvement, B vs A:** B was faster than A in 4 of 5 rounds; time change: median -79%, range -79% to -79%; unusable or missing rounds: 1.

| Setup | Clean runs | Median (s) | Range (s) | Verdicts/min at the median |
| --- | --- | --- | --- | --- |
| A: old worker, concurrency 1 | 4 of 5 | 83.9 | 83.2 to 84.5 | 2.1 |
| B: this branch, concurrency 1 | 5 of 5 | 17.8 | 17.5 to 19.7 | 10.1 |

| Round | A (s) | B (s) | B vs A |
| --- | --- | --- | --- |
| 1 | 51.5 (wrong verdicts) | 19.7 | - |
| 2 | 83.6 | 17.5 | -79% |
| 3 | 83.2 | 17.7 | -79% |
| 4 | 84.2 | 17.9 | -79% |
| 5 | 84.5 | 17.8 | -79% |

## Wrong verdicts, false CEs and failed runs

Every run, including warm-ups and failed attempts that were later repeated.

| Problem set | Setup | Runs | Failed runs | Submissions | Wrong verdicts | of which false CE | No verdict | Retried |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| main | A | 6 | 0 | 180 | 3 | 1 | 0 | 0 |
| main | B | 6 | 0 | 180 | 0 | 0 | 0 | 0 |
| main | C | 6 | 0 | 180 | 0 | 0 | 0 | 0 |
| synthetic | A | 6 | 0 | 18 | 2 | 0 | 0 | 0 |
| synthetic | B | 6 | 0 | 18 | 0 | 0 | 0 | 0 |

- main round 1, A, submission 12 (two-sum): **CE instead of AC**
- main round 2, A, submission 10 (is-prime): **RE instead of AC**, test 1
- main round 3, A, submission 30 (two-sum): **RE instead of AC**, test 2
- synthetic round 1, A, submission 1 (synthetic-50-tests): **RE instead of AC**, test 23
- synthetic round 1, A, submission 2 (synthetic-50-tests): **RE instead of AC**, test 17

## Step timings

Medians over the correct submissions judged AC in the measured rounds. Each cell is its own median, so columns do not add up exactly.

| Step (ms per submission) | A (n=102) | B (n=105) | C (n=105) |
| --- | --- | --- | --- |
| MongoDB | 7 | 6 | 10 |
| test-file fetch | 32 | 4 | 10 |
| compile container: create | 68 | 65 | 107 |
| compile container: start | 155 | 150 | 243 |
| copy source in | 3 | 3 | 6 |
| compile (g++) | 662 | 593 | 985 |
| copy binary out | 4 | 3 | 6 |
| compile container: remove | 100 | 98 | 173 |
| run container: create | 414 | 63 | 104 |
| run container: start | 932 | 150 | 242 |
| copy binary in | 21 | 3 | 5 |
| test: copy input | 18 | 19 | 31 |
| test: exec | 1041 | 482 | 749 |
| test: inspect | 7 | 0 | 0 |
| run container: remove | 633 | 98 | 160 |
| Redis publish and metrics | 2 | 2 | 3 |
| contest scoring | 0 | 0 | 0 |
| **Total** | 4171 | 1852 | 3026 |

Synthetic 50-test problem:

| Step (ms per submission) | A (n=13) | B (n=15) |
| --- | --- | --- |
| MongoDB | 11 | 13 |
| test-file fetch | 264 | 38 |
| compile container: create | 65 | 76 |
| compile container: start | 162 | 154 |
| copy source in | 3 | 4 |
| compile (g++) | 489 | 475 |
| copy binary out | 4 | 3 |
| compile container: remove | 93 | 98 |
| run container: create | 3599 | 64 |
| run container: start | 8230 | 145 |
| copy binary in | 196 | 3 |
| test: copy input | 157 | 179 |
| test: exec | 8894 | 4349 |
| test: inspect | 69 | 0 |
| run container: remove | 5519 | 99 |
| Redis publish and metrics | 2 | 3 |
| contest scoring | 0 | 0 |
| **Total** | 27883 | 6010 |

## Every run

| Started | Problem set | Round | Setup | Time (s) | Available memory (MB) | Lowest during run (MB) | Free memory (MB) | Swap used / total (MB) | Pages swapped | Load | Commit |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-30T17:24:52.448Z | main | warm-up | A | 118.0 | 4280 | 4018 | 237 | 0 / 0 | 0 | 5.05 | da99701 |
| 2026-12-30T17:26:54.787Z | main | warm-up | B | 62.6 | 4251 | 3960 | 386 | 0 / 0 | 0 | 4.69 | da99701 |
| 2026-12-30T17:28:07.239Z | main | warm-up | C | 47.4 | 3945 | 3944 | 176 | 0 / 0 | 0 | 4.50 | da99701 |
| 2026-12-30T17:28:58.821Z | main | 1 | A | 106.2 | 4218 | 3765 | 415 | 0 / 0 | 0 | 6.18 | da99701 |
| 2026-12-30T17:30:48.759Z | main | 1 | B | 61.6 | 4211 | 3863 | 398 | 0 / 0 | 0 | 5.10 | da99701 |
| 2026-12-30T17:31:59.174Z | main | 1 | C | 47.7 | 4207 | 3802 | 477 | 0 / 0 | 0 | 5.10 | da99701 |
| 2026-12-30T17:32:50.855Z | main | 2 | B | 61.0 | 4191 | 3966 | 440 | 0 / 0 | 0 | 7.43 | da99701 |
| 2026-12-30T17:33:55.917Z | main | 2 | C | 49.6 | 4030 | 3931 | 228 | 0 / 0 | 0 | 5.13 | da99701 |
| 2026-12-30T17:34:49.179Z | main | 2 | A | 106.5 | 3970 | 3970 | 203 | 0 / 0 | 0 | 6.85 | da99701 |
| 2026-12-30T17:36:40.029Z | main | 3 | C | 47.4 | 4236 | 3944 | 423 | 0 / 0 | 0 | 4.08 | da99701 |
| 2026-12-30T17:37:36.179Z | main | 3 | A | 108.7 | 4165 | 3979 | 322 | 0 / 0 | 0 | 5.26 | da99701 |
| 2026-12-30T17:39:28.632Z | main | 3 | B | 60.7 | 4172 | 3945 | 415 | 0 / 0 | 0 | 4.97 | da99701 |
| 2026-12-30T17:40:38.734Z | main | 4 | A | 108.9 | 4215 | 3956 | 498 | 0 / 0 | 0 | 4.74 | da99701 |
| 2026-12-30T17:42:31.428Z | main | 4 | B | 60.8 | 4029 | 3928 | 171 | 0 / 0 | 0 | 3.65 | da99701 |
| 2026-12-30T17:43:40.574Z | main | 4 | C | 47.4 | 4134 | 3933 | 340 | 0 / 0 | 0 | 3.32 | da99701 |
| 2026-12-30T17:44:32.448Z | main | 5 | B | 60.5 | 4183 | 3946 | 445 | 0 / 0 | 0 | 4.81 | da99701 |
| 2026-12-30T17:45:36.684Z | main | 5 | C | 47.0 | 4012 | 3951 | 373 | 0 / 0 | 0 | 3.97 | da99701 |
| 2026-12-30T17:46:27.340Z | main | 5 | A | 108.7 | 4099 | 3985 | 271 | 0 / 0 | 0 | 5.52 | da99701 |
| 2026-12-30T17:48:20.027Z | synthetic | warm-up | A | 83.7 | 4203 | 3979 | 481 | 0 / 0 | 0 | 4.58 | da99701 |
| 2026-12-30T17:49:52.105Z | synthetic | warm-up | B | 18.1 | 4061 | 4014 | 223 | 0 / 0 | 0 | 3.67 | da99701 |
| 2026-12-30T17:50:19.170Z | synthetic | 1 | A | 51.5 | 4138 | 3976 | 299 | 0 / 0 | 0 | 3.28 | da99701 |
| 2026-12-30T17:51:15.048Z | synthetic | 1 | B | 19.7 | 4213 | 3891 | 423 | 0 / 0 | 0 | 3.19 | da99701 |
| 2026-12-30T17:51:44.229Z | synthetic | 2 | B | 17.5 | 4167 | 4004 | 394 | 0 / 0 | 0 | 3.58 | da99701 |
| 2026-12-30T17:52:06.341Z | synthetic | 2 | A | 83.6 | 4169 | 3975 | 322 | 0 / 0 | 0 | 4.19 | da99701 |
| 2026-12-30T17:53:33.702Z | synthetic | 3 | A | 83.2 | 4172 | 3994 | 346 | 0 / 0 | 0 | 3.51 | da99701 |
| 2026-12-30T17:55:06.171Z | synthetic | 3 | B | 17.7 | 4110 | 3976 | 367 | 0 / 0 | 0 | 4.04 | da99701 |
| 2026-12-30T17:55:33.164Z | synthetic | 4 | B | 17.9 | 3999 | 3976 | 293 | 0 / 0 | 0 | 4.27 | da99701 |
| 2026-12-30T17:55:55.082Z | synthetic | 4 | A | 84.2 | 4086 | 3765 | 304 | 0 / 0 | 0 | 4.10 | da99701 |
| 2026-12-30T17:57:23.224Z | synthetic | 5 | A | 84.5 | 4056 | 3770 | 252 | 0 / 0 | 0 | 4.47 | da99701 |
| 2026-12-30T17:58:56.736Z | synthetic | 5 | B | 17.8 | 4195 | 3986 | 412 | 0 / 0 | 0 | 4.27 | da99701 |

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
| commit of B and C | da99701c9d88b622c66bf84cf995f599f971ea03 |
| judgeImage | sha256:f0abb909ce912edc295b8281ec28c1a1dab12e6d68cebe72af37d3705351dc8d |
| other running containers at the start | 0 |

## Method

- All jobs of a run are queued before its worker starts. Time is from the first job start to the last saved verdict, so starting the worker is not included.
- Every run starts a new worker with an empty Redis, no earlier submissions and an empty test-file cache.
- A setup counts as faster or slower only if that holds in at least 4 of 5 rounds, comparing runs of the same round. If two setups were equally fast, one given setup would still pass this about 19% of the time by chance, so look at the size and range too.
- Rounds with a wrong verdict or a failed run in either setup are not used for that comparison, nor are those runs in the medians.
- A is the old worker plus `scripts/bench/old-worker-timings.patch`, which only adds the step timing that B and C already have.
- "Available memory" is what programs can still get, including reclaimable cache; at least 2 GB of it is required before each run.

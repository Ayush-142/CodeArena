/**
 * Reads an optional positive-integer variable. Throws on anything else, so a typo stops the
 * worker at startup instead of silently becoming NaN or the default.
 */
export function positiveIntEnv(
  name: string,
  fallback: number,
  env: NodeJS.ProcessEnv = process.env,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < 1 || !Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  if (value > max) throw new Error(`${name} must be at most ${max}, got "${raw}"`);
  return value;
}

// Node timers fire at once when given more than about 24.8 days, which would turn a very high limit
// into no time at all. These maximums keep every timeout far below that.
const DAY_SECONDS = 86_400;
const MAX_WALL_LIMIT_FACTOR = 1_000;

/** Every numeric setting of the worker. Throws if any is invalid; see startupCheck.ts. */
export function readLimits(env: NodeJS.ProcessEnv = process.env) {
  // Even if it is blank: the old name must not look as if it still did something.
  if (env.COMPILE_TIMEOUT_MS !== undefined) {
    throw new Error(
      'COMPILE_TIMEOUT_MS is no longer supported, remove it. ' +
        'Use COMPILE_CPU_LIMIT_SECONDS (CPU time of g++, default 20) and ' +
        'COMPILE_WALL_LIMIT_MS (real time, only a backstop, default 60000) instead',
    );
  }
  return {
    judgeConcurrency: positiveIntEnv('JUDGE_CONCURRENCY', 1, env),
    compileCpuLimitSeconds: positiveIntEnv('COMPILE_CPU_LIMIT_SECONDS', 20, env, DAY_SECONDS),
    compileWallLimitMs: positiveIntEnv('COMPILE_WALL_LIMIT_MS', 60_000, env, DAY_SECONDS * 1000),
    wallLimitFactor: positiveIntEnv('WALL_LIMIT_FACTOR', 3, env, MAX_WALL_LIMIT_FACTOR),
    wallLimitExtraMs: positiveIntEnv('WALL_LIMIT_EXTRA_MS', 2_000, env, DAY_SECONDS * 1000),
    judgeErrorMinAgeMs: positiveIntEnv('JUDGE_ERROR_MIN_AGE_MS', 15 * 60_000, env, DAY_SECONDS * 1000),
    maxStdoutBytes: positiveIntEnv('MAX_STDOUT_BYTES', 1024 * 1024, env),
    maxBinaryBytes: positiveIntEnv('MAX_BINARY_BYTES', 64 * 1024 * 1024, env),
  };
}

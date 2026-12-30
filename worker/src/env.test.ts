import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { positiveIntEnv, readLimits } from './env.js';

const INVALID = ['0', '-1', '1.5', '1e3', 'two', '2x', '99999999999999999999'];

describe('positiveIntEnv', () => {
  it('uses the fallback when unset or blank', () => {
    expect(positiveIntEnv('X', 7, {})).toBe(7);
    expect(positiveIntEnv('X', 7, { X: ' ' })).toBe(7);
  });

  it('parses a positive integer', () => {
    expect(positiveIntEnv('X', 7, { X: '2' })).toBe(2);
  });

  it.each(INVALID)('rejects %s', (X) => {
    expect(() => positiveIntEnv('X', 7, { X })).toThrow('X must be a positive integer');
  });

  it('accepts the maximum and rejects more', () => {
    expect(positiveIntEnv('X', 7, { X: '10' }, 10)).toBe(10);
    expect(() => positiveIntEnv('X', 7, { X: '11' }, 10)).toThrow('X must be at most 10, got "11"');
  });
});

const TIME_LIMITS = [
  ['COMPILE_CPU_LIMIT_SECONDS', 'compileCpuLimitSeconds', 20, 86_400],
  ['COMPILE_WALL_LIMIT_MS', 'compileWallLimitMs', 60_000, 86_400_000],
  ['WALL_LIMIT_FACTOR', 'wallLimitFactor', 3, 1_000],
  ['WALL_LIMIT_EXTRA_MS', 'wallLimitExtraMs', 2_000, 86_400_000],
  ['JUDGE_ERROR_MIN_AGE_MS', 'judgeErrorMinAgeMs', 900_000, 86_400_000],
] as const;

describe('readLimits', () => {
  it.each(TIME_LIMITS)('%s sets %s and nothing else', (name, key, fallback, max) => {
    const defaults = readLimits({});
    expect(defaults[key]).toBe(fallback);
    expect(readLimits({ [name]: '7' })).toEqual({ ...defaults, [key]: 7 });
    expect(readLimits({ [name]: String(max) })[key]).toBe(max);
    expect(() => readLimits({ [name]: String(max + 1) })).toThrow(`${name} must be at most ${max}`);
    for (const value of INVALID) {
      expect(() => readLimits({ [name]: value })).toThrow(`${name} must be a positive integer, got "${value}"`);
    }
  });

  it.each(['20000', ''])('rejects the old COMPILE_TIMEOUT_MS set to "%s", naming both new variables', (value) => {
    const read = () => readLimits({ COMPILE_TIMEOUT_MS: value, COMPILE_WALL_LIMIT_MS: '60000' });
    expect(read).toThrow('COMPILE_CPU_LIMIT_SECONDS');
    expect(read).toThrow('COMPILE_WALL_LIMIT_MS');
  });
});

// The real entry points in a real process. Redis is unreachable here, so this also shows that the
// settings are checked before the worker connects to anything.
function start(file: string, env: Record<string, string>): Promise<{ code: unknown; stderr: string }> {
  const args = ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL(file, import.meta.url))];
  const options = {
    cwd: tmpdir(), // so that no .env file is read
    env: { PATH: process.env.PATH, NODE_ENV: 'production', REDIS_URL: 'redis://127.0.0.1:1', ...env },
    timeout: 25_000,
  };
  return new Promise((resolve) => {
    execFile(process.execPath, args, options, (err, _stdout, stderr) => resolve({ code: err ? err.code : 0, stderr }));
  });
}

describe('worker startup', { timeout: 30_000 }, () => {
  it.each([...TIME_LIMITS.map(([name]) => name), 'JUDGE_CONCURRENCY'])('exits with one clear line if %s is invalid', async (name) => {
    const { code, stderr } = await start('./index.ts', { [name]: 'abc' });
    expect({ code, stderr }).toEqual({ code: 1, stderr: `worker not started: ${name} must be a positive integer, got "abc"\n` });
  });

  it('exits if COMPILE_TIMEOUT_MS is still set, naming both new variables', async () => {
    const { code, stderr } = await start('./index.ts', { COMPILE_TIMEOUT_MS: '20000' });
    expect(code).toBe(1);
    expect(stderr).toMatch(/^worker not started: COMPILE_TIMEOUT_MS .*COMPILE_CPU_LIMIT_SECONDS.*COMPILE_WALL_LIMIT_MS.*\n$/);
  });

  it('passes the check with valid non-default values', async () => {
    const env = Object.fromEntries(TIME_LIMITS.map(([name]) => [name, '7']));
    expect(await start('./startupCheck.ts', env)).toEqual({ code: 0, stderr: '' });
  });
});

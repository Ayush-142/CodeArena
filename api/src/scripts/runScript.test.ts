import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../logger.js', () => ({ logger: { error: vi.fn(), warn: vi.fn() } }));
import { redisConnected, runScript } from './runScript.js';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  process.exitCode = undefined; // don't let these tests decide vitest's own exit code
});

describe('redisConnected', () => {
  it('passes a successful connection through', async () => {
    await expect(redisConnected(Promise.resolve('client'))).resolves.toBe('client');
  });

  it('rejects when the connection never completes', async () => {
    const result = expect(redisConnected(new Promise(() => {}))).rejects.toThrow('could not connect to Redis');
    await vi.advanceTimersByTimeAsync(10_000);
    await result;
  });
});

describe('runScript', () => {
  it('closes everything after success and leaves exit code 0', async () => {
    const log: string[] = [];
    await runScript(async () => void log.push('body'), [async () => void log.push('close')], vi.fn());
    expect(log).toEqual(['body', 'close']);
    expect(process.exitCode).toBe(0);
  });

  it('still closes everything after a failure, with exit code 1', async () => {
    const close = vi.fn(async () => {});
    const failingClose = async () => Promise.reject(new Error('close failed'));
    await runScript(async () => Promise.reject(new Error('boom')), [failingClose, close], vi.fn());
    expect(close).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  it('forces the exit, keeping the failure code, when a close hangs', async () => {
    const exit = vi.fn();
    void runScript(async () => Promise.reject(new Error('boom')), [() => new Promise(() => {})], exit);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledWith(1);
  });
});

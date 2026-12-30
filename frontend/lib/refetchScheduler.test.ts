import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRefetchScheduler } from './refetchScheduler';

describe('createRefetchScheduler', () => {
  let finish: () => void;
  const refetch = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    refetch.mockReset();
    refetch.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
  });
  afterEach(() => vi.useRealTimers());

  it('joins updates that arrive while it waits into one refetch', async () => {
    const scheduler = createRefetchScheduler(refetch);
    for (let i = 0; i < 10; i++) scheduler.soon();
    expect(refetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('runs one at a time, with exactly one more for updates during a refetch', async () => {
    const scheduler = createRefetchScheduler(refetch);
    scheduler.now();
    for (let i = 0; i < 10; i++) scheduler.soon();
    await vi.advanceTimersByTimeAsync(5000);
    expect(refetch).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(5000);
    expect(refetch).toHaveBeenCalledTimes(2);
    finish();
    await vi.advanceTimersByTimeAsync(5000);
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it('keeps working after a failed refetch', async () => {
    refetch.mockRejectedValueOnce(new Error('offline'));
    const scheduler = createRefetchScheduler(refetch);
    scheduler.now();
    await vi.advanceTimersByTimeAsync(0);
    scheduler.soon();
    await vi.advanceTimersByTimeAsync(1000);
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it('does nothing after stop(), whether waiting or running', async () => {
    const waiting = createRefetchScheduler(refetch);
    waiting.soon();
    waiting.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(refetch).not.toHaveBeenCalled();

    const running = createRefetchScheduler(refetch);
    running.now();
    running.soon();
    running.stop();
    finish();
    await vi.advanceTimersByTimeAsync(5000);
    expect(refetch).toHaveBeenCalledTimes(1);
  });
});

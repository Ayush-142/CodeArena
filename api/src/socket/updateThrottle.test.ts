import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUpdateThrottle } from './updateThrottle.js';

describe('createUpdateThrottle', () => {
  const emit = vi.fn();
  let update: ReturnType<typeof createUpdateThrottle>;
  beforeEach(() => {
    vi.useFakeTimers();
    emit.mockReset();
    update = createUpdateThrottle(1000, emit);
  });
  afterEach(() => vi.useRealTimers());

  it('sends the first update at once and one more at the end of a burst', () => {
    for (let i = 0; i < 20; i++) update('a', false);
    expect(emit).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(emit).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(5000);
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it('keeps to one per interval while updates continue', () => {
    for (let ms = 0; ms < 5000; ms += 100) {
      update('a', false);
      vi.advanceTimersByTime(100);
    }
    expect(emit).toHaveBeenCalledTimes(6);
  });

  it('counts each contest separately', () => {
    update('a', false);
    update('b', false);
    expect(emit.mock.calls).toEqual([['a', false], ['b', false]]);
  });

  it('sends a finalization at once and drops the waiting update', () => {
    update('a', false);
    update('a', false);
    update('a', true);
    expect(emit.mock.calls).toEqual([['a', false], ['a', true]]);
    vi.advanceTimersByTime(5000);
    expect(emit).toHaveBeenCalledTimes(2);
  });
});

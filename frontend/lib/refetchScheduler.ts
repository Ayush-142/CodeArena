/**
 * Spreads the refetches of many viewers who all get the same update. `soon()` waits a random time up
 * to maxDelayMs, and calls while it waits are covered by that one refetch. At most one refetch runs;
 * if more updates arrive during it, one more follows, because its answer may predate them.
 */
export function createRefetchScheduler(refetch: () => Promise<unknown>, maxDelayMs = 1000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let again = false;
  let stopped = false;

  async function run(): Promise<void> {
    timer = undefined;
    running = true;
    try {
      await refetch();
    } catch {
      // The caller handles its own errors; the next update tries again.
    }
    running = false;
    if (again) {
      again = false;
      soon();
    }
  }

  function soon(): void {
    if (stopped || timer !== undefined) return;
    if (running) again = true;
    else timer = setTimeout(run, Math.random() * maxDelayMs);
  }

  return {
    soon,
    /** For the first load: no delay. */
    now(): void {
      if (!stopped && !running && timer === undefined) void run();
    },
    stop(): void {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

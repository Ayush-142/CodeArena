/** Waits for one result at a time (a submission's verdict, a run's outcome) by asking the REST API for it. */
export interface ResultTracker {
  /** Starts following this one, instead of any earlier one. */
  track(id: string): void;
  /** Asks again now. Does nothing if no result is being waited for, or if `id` isn't the current one. */
  check(id?: string): void;
  stop(): void;
}

interface TrackerOptions<T> {
  fetchResult: (id: string) => Promise<T>;
  isFinal: (result: T) => boolean;
  /** Called for every new reply, so exactly once with a final result. */
  onResult: (result: T) => void;
  /** Errors after which asking again is pointless. Any other error is ignored and tried again. */
  isPermanentError?: (err: unknown) => boolean;
  firstCheckMs?: number;
  intervalMs?: number;
}

/**
 * Socket events normally trigger check(), but they can get lost, so it also asks shortly after track()
 * and then every intervalMs, until the result is final. Requests may overlap, so that one that hangs
 * can't hold up the next; a reply is dropped if a newer request has already been answered.
 */
export function createResultTracker<T>({
  fetchResult,
  isFinal,
  onResult,
  isPermanentError = () => false,
  firstCheckMs = 800,
  intervalMs = 10_000,
}: TrackerOptions<T>): ResultTracker {
  // Replaced by every track(), so a request compares it to know whether it is still wanted.
  let current: { id: string; sent: number; answered: number } | null = null;
  let firstCheck: ReturnType<typeof setTimeout> | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;

  function stop(): void {
    current = null;
    clearTimeout(firstCheck);
    clearInterval(interval);
  }

  async function ask(): Promise<void> {
    const tracked = current;
    if (!tracked) return;
    const request = ++tracked.sent;
    try {
      const result = await fetchResult(tracked.id);
      if (tracked !== current || request < tracked.answered) return;
      tracked.answered = request;
      if (isFinal(result)) stop();
      onResult(result);
    } catch (err) {
      if (tracked === current && isPermanentError(err)) stop();
    }
  }

  return {
    track(id) {
      stop();
      current = { id, sent: 0, answered: 0 };
      firstCheck = setTimeout(ask, firstCheckMs);
      interval = setInterval(ask, intervalMs);
    },
    check(id) {
      if (id === undefined || id === current?.id) void ask();
    },
    stop,
  };
}

interface ConnectEvents {
  on(event: 'connect', listener: () => void): unknown;
  off(event: 'connect', listener: () => void): unknown;
}

/** Calls check() at the moments when events may have been missed. Returns a function that ends this. */
export function onMissedEvents(
  check: () => void,
  socket: ConnectEvents | null,
  page: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>,
): () => void {
  const handleConnect = () => check();
  const handleVisibility = () => {
    if (page.visibilityState === 'visible') check();
  };
  socket?.on('connect', handleConnect);
  page.addEventListener('visibilitychange', handleVisibility);
  return () => {
    socket?.off('connect', handleConnect);
    page.removeEventListener('visibilitychange', handleVisibility);
  };
}

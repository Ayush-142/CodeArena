type Emit = (contestId: string, finalized: boolean) => void;

/**
 * Lets at most one update per contest through in each interval: the first at once, and if more
 * arrive, one at the end of the interval. So the last change is always announced. An update that
 * says the contest is final goes out at once and replaces a waiting one.
 */
export function createUpdateThrottle(intervalMs: number, emit: Emit): Emit {
  const contests = new Map<string, { waiting: boolean; timer: NodeJS.Timeout }>();

  function send(contestId: string, finalized: boolean): void {
    clearTimeout(contests.get(contestId)?.timer);
    const timer = setTimeout(() => {
      if (contests.get(contestId)?.waiting) send(contestId, false);
      else contests.delete(contestId);
    }, intervalMs);
    contests.set(contestId, { waiting: false, timer });
    emit(contestId, finalized);
  }

  return (contestId, finalized) => {
    const current = contests.get(contestId);
    if (current && !finalized) current.waiting = true;
    else send(contestId, finalized);
  };
}

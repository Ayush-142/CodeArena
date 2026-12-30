interface Closable {
  close(): Promise<unknown>;
}

export interface ShutdownSteps {
  /** BullMQ workers. close() stops fetching new jobs and resolves once active ones finish. */
  workers: Closable[];
  /** Resolves when work started by job event handlers (e.g. 'failed') has settled. */
  settleHandlers: () => Promise<unknown>;
  /** Run in order, only after every job is done, since jobs need these connections. */
  closeConnections: (() => Promise<unknown>)[];
}

/** Runs every step even if an earlier one fails, then rethrows the failures together. */
export async function gracefulShutdown(steps: ShutdownSteps): Promise<void> {
  const errors: unknown[] = [];
  const closed = await Promise.allSettled(steps.workers.map((worker) => worker.close()));
  for (const result of closed) if (result.status === 'rejected') errors.push(result.reason);

  for (const step of [steps.settleHandlers, ...steps.closeConnections]) {
    try {
      await step();
    } catch (err) {
      errors.push(err);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, 'shutdown finished with errors');
}

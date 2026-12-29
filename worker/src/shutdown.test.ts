import { describe, it, expect } from 'vitest';
import { gracefulShutdown } from './shutdown.js';

describe('gracefulShutdown', () => {
  it('waits for active jobs, then handlers, before closing connections in order', async () => {
    const log: string[] = [];
    let finishJob = () => {};
    const activeJob = new Promise<void>((resolve) => (finishJob = resolve));
    const step = (name: string) => async () => void log.push(name);

    const done = gracefulShutdown({
      workers: [{ close: () => activeJob.then(step('busy worker')) }, { close: step('idle worker') }],
      settleHandlers: step('handlers'),
      closeConnections: [step('redis'), step('mongo')],
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(log).toEqual(['idle worker']);

    finishJob();
    await done;
    expect(log).toEqual(['idle worker', 'busy worker', 'handlers', 'redis', 'mongo']);
  });

  it('still closes everything when a step fails, then reports it', async () => {
    const log: string[] = [];
    await expect(
      gracefulShutdown({
        workers: [{ close: async () => Promise.reject(new Error('boom')) }],
        settleHandlers: async () => {},
        closeConnections: [async () => Promise.reject(new Error('redis')), async () => void log.push('mongo')],
      }),
    ).rejects.toThrow(AggregateError);
    expect(log).toEqual(['mongo']);
  });
});

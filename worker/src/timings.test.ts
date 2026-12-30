import { describe, expect, it, vi } from 'vitest';
import { recordSteps, timeStep } from './timings.js';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('step timings', () => {
  it('records every call of a step, and the total', async () => {
    const onDone = vi.fn();
    const result = await recordSteps(async () => {
      await timeStep('exec', () => sleep(20));
      await timeStep('exec', () => sleep(1));
      return 'AC';
    }, onDone);

    expect(result).toBe('AC');
    const { totalMs, steps } = onDone.mock.calls[0][0];
    expect(steps.exec).toHaveLength(2);
    expect(steps.exec[0]).toBeGreaterThan(15);
    expect(totalMs).toBeGreaterThanOrEqual(steps.exec[0]);
  });

  it('keeps concurrent submissions apart', async () => {
    const seen: unknown[] = [];
    const submission = (calls: number) =>
      recordSteps(
        async () => {
          for (let i = 0; i < calls; i++) await timeStep('exec', () => sleep(2));
        },
        ({ steps }) => seen.push(steps.exec?.length),
      );
    await Promise.all([submission(1), submission(3)]);
    expect(seen.sort()).toEqual([1, 3]);
  });

  it('does not record a step inside another one, so durations never overlap', async () => {
    const onDone = vi.fn();
    await recordSteps(() => timeStep('compile', () => timeStep('exec', () => sleep(1))), onDone);
    expect(Object.keys(onDone.mock.calls[0][0].steps)).toEqual(['compile']);
  });

  it('still reports when a step fails, and lets the error through', async () => {
    const onDone = vi.fn();
    const failing = recordSteps(() => timeStep('runStart', () => Promise.reject(new Error('docker'))), onDone);
    await expect(failing).rejects.toThrow('docker');
    expect(onDone.mock.calls[0][0].steps.runStart).toHaveLength(1);
  });

  it('only runs the function when nothing is being recorded', async () => {
    await expect(timeStep('exec', async () => 1)).resolves.toBe(1);
  });
});

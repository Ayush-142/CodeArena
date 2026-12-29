import { describe, it, expect } from 'vitest';
import { positiveIntEnv } from './env.js';

describe('positiveIntEnv', () => {
  it('uses the fallback when unset or blank', () => {
    expect(positiveIntEnv('X', 7, {})).toBe(7);
    expect(positiveIntEnv('X', 7, { X: ' ' })).toBe(7);
  });

  it('parses a positive integer', () => {
    expect(positiveIntEnv('X', 7, { X: '2' })).toBe(2);
  });

  it.each(['0', '-1', '1.5', '1e3', 'two', '2x', '99999999999999999999'])('rejects %s', (X) => {
    expect(() => positiveIntEnv('X', 7, { X })).toThrow('X must be a positive integer');
  });
});

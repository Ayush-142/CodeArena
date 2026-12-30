import { describe, expect, it } from 'vitest';
import { wholeNumberQuery } from './validation.js';

describe('wholeNumberQuery', () => {
  it('uses the fallback only when the parameter is missing', () => {
    expect(wholeNumberQuery('limit', undefined, 50)).toBe(50);
  });

  it.each([['0', 0], ['7', 7], ['0050', 50]])('reads %s', (value, expected) => {
    expect(wholeNumberQuery('limit', value, 1)).toBe(expected);
  });

  it.each(['', ' ', '1.5', '1.0', '-1', '+1', '1e2', '0x10', 'abc', '5x', 'NaN', 'Infinity', '9'.repeat(20), ['1', '2'], { a: '1' }])(
    'rejects %j with 400', (value) => {
      expect(() => wholeNumberQuery('limit', value, 50)).toThrow(
        expect.objectContaining({ status: 400, message: 'limit must be a whole number' }));
    });
});

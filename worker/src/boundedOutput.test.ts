import { describe, it, expect, vi } from 'vitest';
import { BoundedOutput, truncateUtf8 } from './boundedOutput.js';

describe('BoundedOutput', () => {
  it('accepts output of exactly the cap without overflowing', () => {
    const onOverflow = vi.fn();
    const out = new BoundedOutput(6, onOverflow);
    out.write(Buffer.from('abc'));
    out.write(Buffer.from('def'));
    expect(out.text()).toBe('abcdef');
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it('keeps only the first maxBytes and signals overflow once', () => {
    const onOverflow = vi.fn();
    const out = new BoundedOutput(4, onOverflow);
    for (const chunk of ['abc', 'def', 'ghi']) out.write(Buffer.from(chunk));
    expect(out.text()).toBe('abcd');
    expect(onOverflow).toHaveBeenCalledTimes(1);
  });
});

describe('truncateUtf8', () => {
  it('leaves text that fits alone', () => {
    expect(truncateUtf8('héllo', 6)).toBe('héllo');
  });

  it('never splits a multi-byte character or exceeds the byte limit', () => {
    expect(truncateUtf8('aé', 2)).toBe('a');
    expect(truncateUtf8('ab€', 4)).toBe('ab');
    expect(truncateUtf8('x😀', 4)).toBe('x');
    // Invalid bytes decode to 3-byte U+FFFD, so the cap must apply to the decoded text.
    const decoded = Buffer.alloc(100, 0xff).toString('utf8');
    expect(Buffer.byteLength(truncateUtf8(decoded, 100))).toBeLessThanOrEqual(100);
  });
});

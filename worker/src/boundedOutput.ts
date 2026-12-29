import { Writable } from 'node:stream';

/** Collects at most maxBytes; the rest is discarded as it streams in, never held in memory. */
export class BoundedOutput extends Writable {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  private overflowed = false;

  constructor(
    private readonly maxBytes: number,
    private readonly onOverflow: () => void = () => {},
    private readonly onData: () => void = () => {},
  ) {
    super();
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: () => void): void {
    const kept = chunk.subarray(0, this.maxBytes - this.size);
    if (kept.length > 0) {
      this.chunks.push(kept);
      this.size += kept.length;
      this.onData();
    }
    if (kept.length < chunk.length && !this.overflowed) {
      this.overflowed = true;
      this.onOverflow();
    }
    callback();
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

/** Longest prefix of text that fits in maxBytes of UTF-8 without splitting a character. */
export function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

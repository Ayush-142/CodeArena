import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { send, dir } = vi.hoisted(() => ({ send: vi.fn(), dir: { path: '' } }));
vi.mock('./storage.js', () => ({ s3: { send }, BUCKET: 'b' }));

const stored = { content: '1 2\n', etag: '"v1"' };
const requests = () => send.mock.calls.map(([command]) => command.constructor.name.replace('ObjectCommand', ''));
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

let getTestFile: typeof import('./testcases.js')['getTestFile'];
beforeEach(async () => {
  if (dir.path) rmSync(dir.path, { recursive: true });
  dir.path = mkdtempSync(join(tmpdir(), 'testcases-'));
  vi.spyOn(process, 'cwd').mockReturnValue(dir.path); // read once, when the module is loaded
  vi.resetModules();
  ({ getTestFile } = await import('./testcases.js'));
  Object.assign(stored, { content: '1 2\n', etag: '"v1"' });
  send.mockReset();
  send.mockImplementation(async (command: object) =>
    command.constructor.name === 'HeadObjectCommand' ? { ETag: stored.etag } : { Body: Readable.from([Buffer.from(stored.content)]) });
});
afterAll(() => rmSync(dir.path, { recursive: true, force: true }));

describe('getTestFile with a hash', () => {
  it('downloads once, then never asks storage again', async () => {
    for (let i = 0; i < 3; i++) expect(await getTestFile('p', '01.in', 'k', sha256('1 2\n'))).toBe('1 2\n');
    expect(requests()).toEqual(['Get']);
  });

  it('downloads again when the problem has a new hash', async () => {
    await getTestFile('p', '01.in', 'k', sha256('1 2\n'));
    stored.content = '3 4\n';
    expect(await getTestFile('p', '01.in', 'k', sha256('3 4\n'))).toBe('3 4\n');
  });

  it('rejects a file that does not match, does not cache it, and recovers once it is right', async () => {
    stored.content = 'wrong';
    for (let i = 0; i < 2; i++) {
      await expect(getTestFile('p', '01.in', 'k', sha256('1 2\n'))).rejects.toThrow('test file k has SHA-256');
    }
    expect(requests()).toEqual(['Get', 'Get']);
    stored.content = '1 2\n';
    expect(await getTestFile('p', '01.in', 'k', sha256('1 2\n'))).toBe('1 2\n');
  });

  it('gives simultaneous readers whole files and leaves no temporary ones', async () => {
    const read = await Promise.all(Array.from({ length: 20 }, () => getTestFile('p', '01.in', 'k', sha256('1 2\n'))));
    expect(new Set(read)).toEqual(new Set(['1 2\n']));
    expect(readdirSync(join(dir.path, '.cache/sha256'))).toEqual([sha256('1 2\n')]);
  });
});

describe('getTestFile without a hash', () => {
  it.each([undefined, null])('checks the ETag each time and downloads only a changed file (%s)', async (none) => {
    expect(await getTestFile('p', '01.in', 'k', none)).toBe('1 2\n');
    expect(await getTestFile('p', '01.in', 'k', none)).toBe('1 2\n');
    expect(requests()).toEqual(['Head', 'Get', 'Head']);
    Object.assign(stored, { content: '3 4\n', etag: '"v2"' });
    expect(await getTestFile('p', '01.in', 'k', none)).toBe('3 4\n');
  });
});

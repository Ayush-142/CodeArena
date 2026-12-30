import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { HeadObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { s3, BUCKET } from './storage.js';
import { InfrastructureError } from './wrapper.js';

const CACHE_DIR = join(process.cwd(), '.cache');

function streamToBuffer(body: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    body.on('data', (chunk: Buffer) => chunks.push(chunk));
    body.on('end', () => resolve(Buffer.concat(chunks)));
    body.on('error', reject);
  });
}

async function download(key: string): Promise<Buffer> {
  const obj = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  return streamToBuffer(obj.Body as NodeJS.ReadableStream);
}

/** The file's text, or null if it isn't there. */
async function readCached(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** Renamed into place, so that a crash or a job running at the same time never leaves or sees half a file. */
async function writeCached(path: string, content: Buffer | string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, content);
  await rename(temporary, path);
}

/**
 * A test file's content, downloaded once per worker and then read from its disk. With the hash that
 * seeding stores in the problem, the hash is the cache key and storage isn't asked at all. Problems
 * without hashes ask for the object's ETag each time, to notice a changed file.
 */
export async function getTestFile(slug: string, filename: string, key: string, sha256?: string | null): Promise<string> {
  return sha256 ? getByHash(key, sha256) : getByEtag(slug, filename, key);
}

async function getByHash(key: string, sha256: string): Promise<string> {
  const path = join(CACHE_DIR, 'sha256', sha256);
  const cached = await readCached(path);
  if (cached !== null) return cached;

  const content = await download(key);
  const actual = createHash('sha256').update(content).digest('hex');
  // Judging against the wrong file would give wrong verdicts. The job fails and is retried, which also
  // covers the moment in which seeding has replaced the file but not yet the problem.
  if (actual !== sha256) throw new InfrastructureError(`test file ${key} has SHA-256 ${actual}, but the problem says ${sha256}`);
  await writeCached(path, content);
  return content.toString('utf8');
}

async function getByEtag(slug: string, filename: string, key: string): Promise<string> {
  const path = join(CACHE_DIR, slug, filename);
  const etagPath = `${path}.etag`;
  const { ETag: etag } = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
  if (etag && (await readCached(etagPath)) === etag) {
    const cached = await readCached(path);
    if (cached !== null) return cached;
  }
  const content = await download(key);
  await writeCached(path, content);
  if (etag) await writeCached(etagPath, etag);
  return content.toString('utf8');
}

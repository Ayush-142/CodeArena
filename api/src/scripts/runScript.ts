import { logger } from '../logger.js';

const CLOSE_TIMEOUT_MS = 5_000;

const REDIS_CONNECT_TIMEOUT_MS = 10_000;

type Close = () => Promise<unknown>;

/**
 * Both Redis clients wait forever for a first connection to an unreachable server. A script
 * should fail instead, so wrap whatever establishes its connection in this.
 */
export async function redisConnected<T>(connecting: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('could not connect to Redis')), REDIS_CONNECT_TIMEOUT_MS);
  });
  try {
    return await Promise.race([connecting, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs a one-off script's body, then closes its connections so that the process can exit: an
 * open Redis, BullMQ or Mongo connection otherwise keeps Node running forever. The exit code is
 * 0 if body succeeded and 1 if it threw.
 *
 * Every close is attempted even if another fails. Closing can hang when the server is
 * unreachable, so if the process is still alive CLOSE_TIMEOUT_MS after body ends, it is forced
 * to exit with the same code.
 */
export async function runScript(
  body: () => Promise<void>,
  closers: Close[],
  exit: (code: number) => void = (code) => process.exit(code),
): Promise<void> {
  let code = 0;
  try {
    await body();
  } catch (err) {
    code = 1;
    logger.error({ err }, 'script failed');
  }
  process.exitCode = code;

  // unref: once everything is closed, this timer must not itself keep the process alive.
  setTimeout(() => {
    logger.warn('connections did not close in time, forcing exit');
    exit(code);
  }, CLOSE_TIMEOUT_MS).unref();

  const results = await Promise.allSettled(closers.map(async (close) => close()));
  for (const result of results) {
    if (result.status === 'rejected') logger.warn({ err: result.reason }, 'failed to close a connection');
  }
}

// Queues lost submissions again right away. Not needed in normal operation: every API instance does the
// same once a minute (api/src/reconciler.ts). Useful when no API is running, or to not wait for it.
//
//   npm run recover
import 'dotenv/config'; // MUST be first — same ESM import-hoisting reason as seed.ts.
import mongoose from 'mongoose';
import { redisConnected, runScript } from './runScript.js';

const closers: (() => Promise<unknown>)[] = [() => mongoose.disconnect()];

async function main(): Promise<void> {
  // Not static imports: redis/client.js connects while it is imported, which never settles if Redis is
  // unreachable.
  const { redisClient } = await redisConnected(import('../redis/client.js'));
  closers.push(() => redisClient.quit());
  const { closeQueues, submissionsQueue } = await import('../queue.js');
  closers.push(closeQueues);
  await redisConnected(submissionsQueue.waitUntilReady());
  await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/codearena');

  const { reconcile } = await import('../reconciler.js');
  const requeued = await reconcile();
  if (!requeued) {
    console.log('an API instance is already doing this right now');
    return;
  }
  console.log(`queued ${requeued.length} lost submission(s) again`);
  for (const { submissionId, status } of requeued) console.log(`  ${submissionId} (was ${status})`);
}

await runScript(main, closers);

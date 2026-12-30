// Imported for its effect, before anything that connects: a bad setting must stop the worker with
// one clear line, also when Redis can't be reached.
import { readLimits } from './env.js';

try {
  readLimits();
} catch (err) {
  // Not the logger: its transport writes from another thread, so exiting would lose the message.
  console.error(`worker not started: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}

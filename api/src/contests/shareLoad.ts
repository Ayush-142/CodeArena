const loading = new Map<string, Promise<unknown>>();

/** While a load for this key is running in this process, later callers get its result too. */
export function shareLoad<T>(key: string, load: () => Promise<T>): Promise<T> {
  const running = loading.get(key) as Promise<T> | undefined;
  if (running) return running;
  const started = load().finally(() => loading.delete(key));
  loading.set(key, started);
  return started;
}

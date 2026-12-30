/**
 * Reads an optional positive-integer variable. Throws on anything else, so a typo stops the
 * worker at startup instead of silently becoming NaN or the default.
 */
export function positiveIntEnv(name: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < 1 || !Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

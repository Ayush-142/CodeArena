// The bot-session file shared by scripts/seed-bots.ts (writes it) and simulate-contest.ts
// --load/--ramp (reads it).
export interface BotToken {
  handle: string;
  email: string;
  userId: string;
  token: string;
  /** Origin the token was issued by. Absent in files written before this field existed. */
  baseUrl?: string;
}

// Long enough that a token accepted now can't expire during a load test.
const MIN_REMAINING_MS = 60 * 60 * 1000;

/** Milliseconds since epoch at which the JWT expires, or null if it can't be read. */
function jwtExpiryMs(token: string): number | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * Why a saved token can't be used against baseUrl, or null if it looks usable. Offline check only:
 * the server can still reject it, e.g. if its database or JWT secret has changed since.
 */
export function staleTokenReason(saved: BotToken, baseUrl: string, now = Date.now()): string | null {
  if (!saved.baseUrl) return 'it has no recorded server';
  if (new URL(saved.baseUrl).origin !== new URL(baseUrl).origin) return `it was issued by ${saved.baseUrl}`;
  const expiry = jwtExpiryMs(saved.token);
  if (expiry === null) return 'it is malformed';
  if (expiry - now < MIN_REMAINING_MS) return 'it has expired or is about to';
  return null;
}

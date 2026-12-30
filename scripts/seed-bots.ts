// Registers bot accounts (bot01..botN) against a live deployment's real HTTP API and saves each
// one's raw JWT to scripts/bot-tokens.json. The JWT (not just the session cookie) is what's
// saved because simulate-contest.ts's --load mode needs it twice over: once as a `Cookie: token=`
// header for REST calls, and once as the same header on a Socket.io handshake (socket.io-client
// has no browser cookie jar, so the raw token has to be threaded through by hand).
//
// Resumable: a saved bot is reused if its token is unexpired, was issued by this BASE_URL, and is
// still accepted by the server (GET /api/auth/me, which is not rate-limited). Otherwise the bot
// logs in again, or registers if the server doesn't know it. Reuse matters because rl:auth allows
// only 10 register/login attempts / 15min / IP (api/src/config/rateLimits.ts), so growing a pool
// must not spend that budget on bots that are already fine. Progress is written after every bot,
// so a crash or a long rate-limit wait never loses what's already been registered.
//
//   BASE_URL=https://your-vm npx tsx scripts/seed-bots.ts
//   BASE_URL=https://your-vm BOT_COUNT=45 npx tsx scripts/seed-bots.ts   # grow an existing pool
//
// Env: BASE_URL (default http://localhost:3001), BOT_COUNT (default 15),
// BOT_TOKENS_PATH (default scripts/bot-tokens.json)
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { staleTokenReason, type BotToken } from '../api/src/scripts/botTokens.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUTPUT_PATH = process.env.BOT_TOKENS_PATH || join(__dirname, 'bot-tokens.json');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3001';
const BOT_COUNT = Number(process.env.BOT_COUNT) || 15;
const BOT_PASSWORD = 'BotPass123'; // fixed, same convention as api/src/scripts/simulate-contest.ts's bot accounts
const NETWORK_RETRY_MAX_ATTEMPTS = 8;

function botHandle(i: number): string {
  return `bot${String(i).padStart(2, '0')}`; // bot01..bot99
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface ApiResult {
  status: number;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- generic HTTP response shape, varies per route
  setCookie?: string;
}

// Retries both 429 (server rate limit — sleeps the server's own retryAfterMs) and transport-level
// failures (DNS hiccup, connect timeout — this deployed VM's connectivity has proven flaky enough
// during long sessions that an unretried `fetch` throwing crashes and loses all unsaved progress).
async function apiRequest(method: string, path: string, body?: unknown, token?: string): Promise<ApiResult> {
  let networkAttempt = 0;
  for (;;) {
    let res: Response;
    try {
      res = await fetch(`${BASE_URL}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(token ? { Cookie: `token=${token}` } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      networkAttempt = 0;
    } catch (err) {
      networkAttempt += 1;
      if (networkAttempt > NETWORK_RETRY_MAX_ATTEMPTS) throw err;
      const backoffMs = Math.min(2000 * 2 ** (networkAttempt - 1), 30_000);
      console.log(
        `  [network error] ${method} ${path} — ${err instanceof Error ? err.message : err} — retrying in ${backoffMs}ms (attempt ${networkAttempt}/${NETWORK_RETRY_MAX_ATTEMPTS})`,
      );
      await sleep(backoffMs);
      continue;
    }
    const text = await res.text();
    const parsed = text.length > 0 ? JSON.parse(text) : null;

    if (res.status === 429) {
      const retryAfterMs: number =
        parsed?.error?.details?.retryAfterMs ?? Number(res.headers.get('retry-after') ?? '1') * 1000;
      console.log(`  [rate limited] ${method} ${path} — sleeping ${retryAfterMs}ms`);
      await sleep(retryAfterMs + 250);
      continue;
    }

    return { status: res.status, body: parsed, setCookie: res.headers.get('set-cookie') ?? undefined };
  }
}

// Set-Cookie: "token=<jwt>; Max-Age=...; Path=/; ...; HttpOnly; Secure; SameSite=Strict"
function extractToken(setCookieHeader: string): string {
  const pair = setCookieHeader.split(';')[0]; // "token=<jwt>"
  const eq = pair.indexOf('=');
  return pair.slice(eq + 1);
}

function loadExisting(): Map<string, BotToken> {
  if (!existsSync(OUTPUT_PATH)) return new Map();
  const tokens: BotToken[] = JSON.parse(readFileSync(OUTPUT_PATH, 'utf8'));
  return new Map(tokens.map((t) => [t.handle, t]));
}

function persist(byHandle: Map<string, BotToken>): void {
  writeFileSync(OUTPUT_PATH, JSON.stringify([...byHandle.values()], null, 2));
}

/** Why a saved bot must log in again, or null if its token still works on this server. */
async function whyNotReusable(saved: BotToken): Promise<string | null> {
  const stale = staleTokenReason(saved, BASE_URL);
  if (stale) return stale;
  const me = await apiRequest('GET', '/api/auth/me', undefined, saved.token);
  if (me.status === 200 && me.body.id === saved.userId) return null;
  return `the server rejected it (${me.status})`;
}

async function registerOrLoginBot(i: number, probablyRegistered: boolean): Promise<BotToken> {
  const handle = botHandle(i);
  const email = `${handle}@codearena.dev`;

  // Try the likelier call first: each one costs an rl:auth attempt.
  const calls = [
    { path: '/api/auth/login', body: { handle, password: BOT_PASSWORD }, ok: 200, retryOn: 401 },
    { path: '/api/auth/register', body: { handle, email, password: BOT_PASSWORD }, ok: 201, retryOn: 409 },
  ];
  if (!probablyRegistered) calls.reverse();

  let res: ApiResult = { status: 0, body: null };
  for (const call of calls) {
    res = await apiRequest('POST', call.path, call.body);
    if (res.status === call.ok && res.setCookie) {
      return { handle, email, userId: res.body.id as string, token: extractToken(res.setCookie), baseUrl: BASE_URL };
    }
    if (res.status !== call.retryOn) break;
  }
  throw new Error(`failed to register/login bot ${handle}: ${res.status} ${JSON.stringify(res.body)}`);
}

async function main(): Promise<void> {
  const byHandle = loadExisting();
  console.log(`${byHandle.size} bot(s) already in ${OUTPUT_PATH}`);
  console.log(`ensuring ${BOT_COUNT} bots exist against ${BASE_URL}...`);

  for (let i = 1; i <= BOT_COUNT; i++) {
    const handle = botHandle(i);
    const saved = byHandle.get(handle);
    const reason = saved ? await whyNotReusable(saved) : null;
    if (saved && !reason) continue; // zero rl:auth spend
    if (reason) console.log(`  ${handle}: saved token not usable, ${reason} — logging in again`);

    // A token from this same server means the account very likely exists there.
    const probablyRegistered = saved?.baseUrl === BASE_URL;
    const bot = await registerOrLoginBot(i, probablyRegistered);
    byHandle.set(handle, bot);
    persist(byHandle); // after every new bot — a crash or long 429 wait mid-run loses nothing
    console.log(`  bot ready: ${bot.handle} (${bot.userId})`);
    await sleep(300 + Math.random() * 500); // good-citizen jitter, same as simulate-contest.ts's createBots
  }

  console.log(`\n${byHandle.size} bot tokens present in ${OUTPUT_PATH}`);
}

await main();

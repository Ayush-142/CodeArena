import { describe, expect, it } from 'vitest';
import { staleTokenReason, type BotToken } from './botTokens.js';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const jwt = (payload: object) => `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;
const saved = (overrides: Partial<BotToken> = {}): BotToken => ({
  handle: 'bot01',
  email: 'bot01@codearena.dev',
  userId: 'u1',
  token: jwt({ exp: (NOW + 24 * HOUR) / 1000 }),
  baseUrl: 'http://localhost:3001',
  ...overrides,
});

describe('staleTokenReason', () => {
  it('accepts an unexpired token for the same server', () => {
    expect(staleTokenReason(saved(), 'http://localhost:3001/', NOW)).toBeNull();
  });

  it('rejects a token for another server, or with no recorded server', () => {
    expect(staleTokenReason(saved(), 'http://localhost:13001', NOW)).toContain('issued by');
    expect(staleTokenReason(saved({ baseUrl: undefined }), 'http://localhost:3001', NOW)).toContain('no recorded');
  });

  it('rejects expired, nearly expired and malformed tokens', () => {
    for (const exp of [NOW - HOUR, NOW + HOUR / 2]) {
      expect(staleTokenReason(saved({ token: jwt({ exp: exp / 1000 }) }), 'http://localhost:3001', NOW)).toContain('expired');
    }
    for (const token of ['garbage', jwt({}), '']) {
      expect(staleTokenReason(saved({ token }), 'http://localhost:3001', NOW)).toContain('malformed');
    }
  });
});

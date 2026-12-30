import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { packScore, scoreGroup, scoreUser, unpackScore } from './leaderboard.js';

const startAt = new Date('2026-01-01T00:00:00.000Z');
function at(minutesAfterStart: number): Date {
  return new Date(startAt.getTime() + minutesAfterStart * 60_000);
}

describe('scoreGroup', () => {
  it('solved with zero wrong attempts', () => {
    const result = scoreGroup([{ status: 'AC', createdAt: at(12) }], startAt);
    expect(result).toEqual({ solved: true, solveMinutes: 12, wrongAttempts: 0 });
  });

  it('solved with wrong attempts before the AC', () => {
    const entries = [
      { status: 'WA', createdAt: at(5) },
      { status: 'TLE', createdAt: at(8) },
      { status: 'AC', createdAt: at(15) },
    ];
    const result = scoreGroup(entries, startAt);
    expect(result).toEqual({ solved: true, solveMinutes: 15, wrongAttempts: 2 });
  });

  it('unsolved with wrong attempts only', () => {
    const entries = [
      { status: 'WA', createdAt: at(3) },
      { status: 'RE', createdAt: at(6) },
    ];
    const result = scoreGroup(entries, startAt);
    expect(result).toEqual({ solved: false, wrongAttempts: 2 });
  });

  it('empty entries: unsolved, zero wrong attempts', () => {
    expect(scoreGroup([], startAt)).toEqual({ solved: false, wrongAttempts: 0 });
  });

  it('CE does not count toward wrongAttempts (per SCORED_WRONG_STATUSES)', () => {
    const entries = [
      { status: 'CE', createdAt: at(1) },
      { status: 'CE', createdAt: at(2) },
      { status: 'AC', createdAt: at(4) },
    ];
    const result = scoreGroup(entries, startAt);
    expect(result).toEqual({ solved: true, solveMinutes: 4, wrongAttempts: 0 });
  });

  it('JE is not a wrong attempt, and does not hide a later AC', () => {
    const entries = [
      { status: 'JE', createdAt: at(1) },
      { status: 'WA', createdAt: at(2) },
      { status: 'JE', createdAt: at(3) },
      { status: 'AC', createdAt: at(4) },
    ];
    expect(scoreGroup(entries, startAt)).toEqual({ solved: true, solveMinutes: 4, wrongAttempts: 1 });
    expect(scoreGroup([{ status: 'JE', createdAt: at(1) }], startAt)).toEqual({ solved: false, wrongAttempts: 0 });
  });

  it('queued/running entries are silently skipped, not counted as wrong', () => {
    const entries = [
      { status: 'queued', createdAt: at(1) },
      { status: 'running', createdAt: at(2) },
      { status: 'AC', createdAt: at(3) },
    ];
    expect(scoreGroup(entries, startAt)).toEqual({ solved: true, solveMinutes: 3, wrongAttempts: 0 });
  });
});

describe('packScore / unpackScore', () => {
  it('round-trips zero penalty', () => {
    const score = packScore(3, 0);
    expect(unpackScore(score)).toEqual({ solvedCount: 3, penaltyMinutes: 0 });
  });

  it('round-trips a nonzero penalty', () => {
    const score = packScore(1, 20);
    expect(unpackScore(score)).toEqual({ solvedCount: 1, penaltyMinutes: 20 });
  });

  it('regression: Math.ceil (not Math.floor) recovers solvedCount for a 1-solve/20-penalty score', () => {
    // Documented in unpackScore's own comment: a real score of 9999980 must decode to
    // 1 solve / 20 penalty, not floor to 0 solves.
    const score = 9_999_980;
    expect(unpackScore(score)).toEqual({ solvedCount: 1, penaltyMinutes: 20 });
  });

  it('round-trips solvedCount 0', () => {
    const score = packScore(0, 0);
    expect(unpackScore(score)).toEqual({ solvedCount: 0, penaltyMinutes: 0 });
  });
});

describe('scoreUser', () => {
  let nextId = 0;
  const sub = (problemId: string, status: string, minute: number, _id = String(nextId++)) => ({
    _id,
    problemId,
    status,
    createdAt: at(minute),
  });

  it('adds up problems, with 20 minutes per wrong attempt before the first AC', () => {
    const standing = scoreUser([sub('a', 'WA', 5), sub('a', 'AC', 10), sub('b', 'AC', 30), sub('c', 'RE', 40)], startAt);
    expect(standing).toMatchObject({ solvedCount: 2, penaltyMinutes: 60 });
    expect(standing!.cells).toHaveLength(3);
  });

  it('gives the same result whatever order the submissions come in', () => {
    const subs = [sub('a', 'WA', 5), sub('a', 'AC', 10), sub('a', 'AC', 12), sub('a', 'WA', 11), sub('b', 'TLE', 1)];
    const expected = { solvedCount: 1, penaltyMinutes: 30 };
    expect(scoreUser(subs, startAt)).toMatchObject(expected);
    expect(scoreUser([...subs].reverse(), startAt)).toMatchObject(expected);
  });

  it('settles equal timestamps by _id', () => {
    const subs = [sub('a', 'AC', 5, '2'), sub('a', 'WA', 5, '1')];
    expect(scoreUser(subs, startAt)).toMatchObject({ solvedCount: 1, penaltyMinutes: 25 });
    expect(scoreUser([...subs].reverse(), startAt)).toMatchObject({ solvedCount: 1, penaltyMinutes: 25 });
  });

  it('keeps a user with only wrong attempts, and leaves out one with nothing that counts', () => {
    expect(scoreUser([sub('a', 'WA', 5)], startAt)).toMatchObject({ solvedCount: 0, penaltyMinutes: 0 });
    expect(scoreUser([sub('a', 'CE', 5), sub('b', 'queued', 6), sub('b', 'running', 7)], startAt)).toBeNull();
    expect(scoreUser([sub('a', 'JE', 5), sub('b', 'JE', 6), sub('b', 'CE', 7)], startAt)).toBeNull();
    expect(scoreUser([], startAt)).toBeNull();
  });
});

describe('leaderboard.ts', () => {
  it('is identical in the api and the worker', () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    expect(read('../../../worker/src/leaderboard.ts')).toBe(read('./leaderboard.ts'));
  });
});

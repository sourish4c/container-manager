import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../src/db.js';
import { digestTick, loadDigest, resetDigestState, saveDigest } from '../src/digest.js';
import { getSetting, setSetting } from '../src/db.js';

const at = (hour: number, minute = 0) => new Date(2026, 10, 10, hour, minute, 0);

describe('digest scheduling', () => {
  beforeEach(() => resetDigestState());

  const setup = () => {
    const db = openDb(':memory:');
    saveDigest(db, { enabled: true, hour: 9 });
    return db;
  };

  it('does nothing when disabled or before the hour', async () => {
    const db = setup();
    const send = vi.fn(async () => ({ sent: true, count: 3 }));
    saveDigest(db, { ...loadDigest(db), enabled: false });
    expect(await digestTick(db, at(9), send)).toBe('skipped');
    saveDigest(db, { ...loadDigest(db), enabled: true });
    expect(await digestTick(db, at(8, 59), send)).toBe('skipped');
    expect(send).not.toHaveBeenCalled();
  });

  it('marks the day once sent, and only once', async () => {
    const db = setup();
    const send = vi.fn(async () => ({ sent: true, count: 3 }));
    expect(await digestTick(db, at(9), send)).toBe('sent');
    expect(getSetting<string>(db, 'digestLastDay', '')).toBe(at(9).toDateString());
    expect(await digestTick(db, at(9, 5), send)).toBe('skipped');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('treats "nothing to report" as done for the day', async () => {
    const db = setup();
    const send = vi.fn(async () => ({ sent: false, count: 0 }));
    expect(await digestTick(db, at(9), send)).toBe('empty');
    expect(getSetting<string>(db, 'digestLastDay', '')).toBe(at(9).toDateString());
  });

  it('keeps the day open after a failure and retries a few minutes later', async () => {
    const db = setup();
    const send = vi.fn(async () => ({ sent: false, count: 4, error: 'webhook 401' }));
    expect(await digestTick(db, at(9), send)).toBe('failed');
    expect(getSetting<string>(db, 'digestLastDay', '')).toBe('');

    // Inside the cool-down: skipped, no second attempt.
    expect(await digestTick(db, at(9, 2), send)).toBe('skipped');
    expect(send).toHaveBeenCalledTimes(1);

    // After five minutes it tries again and can succeed.
    send.mockResolvedValueOnce({ sent: true, count: 4 });
    expect(await digestTick(db, at(9, 6), send)).toBe('sent');
    expect(send).toHaveBeenCalledTimes(2);
    expect(getSetting<string>(db, 'digestLastDay', '')).toBe(at(9).toDateString());
  });

  it('counts an exception as a failure instead of crashing the ticker', async () => {
    const db = setup();
    const send = vi.fn(async () => { throw new Error('socket hang up'); });
    expect(await digestTick(db, at(9), send)).toBe('failed');
    expect(getSetting<string>(db, 'digestLastDay', '')).toBe('');
  });

  it('retries after the configured hour instead of losing the day', async () => {
    const db = setup();
    const send = vi.fn(async () => ({ sent: false, count: 2, error: 'webhook 401' }));
    expect(await digestTick(db, at(9, 58), send)).toBe('failed');
    expect(getSetting<string>(db, 'digestLastDay', '')).toBe('');
    send.mockResolvedValueOnce({ sent: true, count: 2 });
    expect(await digestTick(db, at(10, 5), send)).toBe('sent');
    expect(send).toHaveBeenCalledTimes(2);
    expect(getSetting<string>(db, 'digestLastDay', '')).toBe(at(10, 5).toDateString());
  });

  it('does not mark a previous day as done', async () => {
    const db = setup();
    setSetting(db, 'digestLastDay', new Date(2026, 10, 9).toDateString());
    const send = vi.fn(async () => ({ sent: true, count: 1 }));
    expect(await digestTick(db, at(9), send)).toBe('sent');
  });
});

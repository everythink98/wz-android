import { describe, expect, it, vi } from 'vitest';
import type { NodeSeekCreditEntry } from '@/domain/forum/accountData';
import { formatLocalDate } from '@/domain/forum/presentation';
import { summarizeCredits } from './nodeSeekCredits';

const now = new Date(2026, 9, 2, 12);
function entry(day: number, change: number, reason = '回帖奖励'): NodeSeekCreditEntry {
  return { change, balance: 100, reason, createdAt: new Date(2026, 9, day, 9).toISOString() };
}

function dailyCredits(entries: NodeSeekCreditEntry[], hasMore: boolean) {
  return summarizeCredits({ pages: [{ entries }], hasMore, now });
}

describe('chicken-leg daily summaries', () => {
  it('keeps record reads linear as immutable pages accumulate (ACCOUNT-04)', () => {
    let dates = 0;
    let amounts = 0;
    const pages = Array.from({ length: 100 }, (_, page) => ({
      total: 2000,
      entries: Array.from({ length: 20 }, (_, index) => {
        const timestamp = new Date(now.getTime() - (20 * page + index) * 1000).toISOString();
        return {
          get createdAt() {
            dates++;
            return timestamp;
          },
          get change() {
            amounts++;
            return index % 2 ? -1 : 2;
          },
          balance: 100,
          reason: '回帖奖励'
        };
      })
    }));
    let firstQuarter = 0;
    for (let length = 1; length <= pages.length; length++) {
      const summary = summarizeCredits({ pages: pages.slice(0, length), hasMore: length < pages.length, now });
      expect(summary.today.net).toBe(10 * length);
      expect(summary.today.complete).toBe(length === pages.length);
      if (length === 25) firstQuarter = dates + amounts;
    }
    // Quadrupling the ledger should not rescan every prefix of the earlier pages.
    expect(dates + amounts).toBeLessThanOrEqual(5 * firstQuarter);
  });

  it('recalculates boundaries on page replacement, count changes, truncation and out-of-order appends', () => {
    const first = { entries: [entry(2, 5)], total: 3 };
    const tail = { entries: [entry(2, -1), entry(1, 7)], total: 3 };
    const initial = summarizeCredits({ pages: [first, tail], hasMore: true, now });
    expect(initial.today).toMatchObject({ net: 4, complete: true });
    const changed = summarizeCredits({ pages: [first, { ...tail, total: 4 }], hasMore: false, now });
    expect(changed.consistent).toBe(false);
    expect(changed.days.every((day) => !day.complete)).toBe(true);
    const newer = { entries: [entry(1, 8)], total: 3 };
    const reordered = summarizeCredits({ pages: [newer, { entries: [], total: 3 }, tail], hasMore: true, now });
    expect(reordered.ordered).toBe(false);
    expect(reordered.days.map((day) => [day.day, day.net, day.complete])).toEqual([
      ['2026-10-02', -1, false],
      ['2026-10-01', 15, false]
    ]);
    const refreshed = summarizeCredits({ pages: [first], hasMore: true, now });
    expect(refreshed.today).toMatchObject({ net: 5, complete: false });
    expect(refreshed.days).toHaveLength(1);
    expect(initial.today).toMatchObject({ net: 4, complete: true });
    expect(initial.today.entries).toHaveLength(2);
  });

  it('regroups cached records if a different device zone changes an earlier local day', () => {
    const record = entry(2, 3);
    const pages = [{ entries: [record] }];
    const initial = summarizeCredits({ pages, hasMore: false, now });
    const options = Intl.DateTimeFormat().resolvedOptions();
    const readDate = Date.prototype.getDate;
    const instant = Date.parse(record.createdAt);
    // Vitest workers cannot switch the host time zone. Simulate a historical
    // midnight boundary moving while the current date and offset stay the same.
    const zone = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
      ...options,
      timeZone: options.timeZone === 'UTC' ? 'Asia/Shanghai' : 'UTC'
    });
    const date = vi.spyOn(Date.prototype, 'getDate').mockImplementation(function (this: Date) {
      return this.getTime() === instant ? 1 : readDate.call(this);
    });
    try {
      const shifted = summarizeCredits({ pages, hasMore: false, now });
      expect(shifted.today.net).toBe(0);
      expect(shifted.days[0]?.day).toBe('2026-10-01');
      expect(initial.today.net).toBe(3);
    } finally {
      date.mockRestore();
      zone.mockRestore();
    }
  });

  it('never marks changed page sets complete even when the final page is loaded', () => {
    const result = summarizeCredits({
      pages: [
        { entries: [entry(2, 5)], total: 2 },
        { entries: [entry(1, 2)], total: 3 }
      ],
      hasMore: false,
      now
    });
    expect(result.today).toMatchObject({ income: 5, complete: false });
    expect(result.days.every((day) => !day.complete)).toBe(true);
    expect(result.days.flatMap((day) => day.entries)).toHaveLength(2);
  });

  it('keeps unordered amounts but does not claim completeness before the final page', () => {
    const entries = [entry(2, 5), entry(1, 2), entry(2, 3)];
    const partial = dailyCredits(entries, true);
    expect(partial.ordered).toBe(false);
    expect(partial.today).toMatchObject({ income: 8, complete: false });
    expect(partial.days.map(({ net, complete }) => [net, complete])).toEqual([
      [8, false],
      [2, false]
    ]);
    expect(dailyCredits(entries, false).today).toMatchObject({
      income: 8,
      complete: true
    });
  });

  it('sums numeric changes, keeps spending positive, and never parses the amount from a reason', () => {
    const result = dailyCredits([entry(2, 5, '签到收益999个鸡腿'), entry(2, 12), entry(2, -7), entry(2, 0)], false);
    expect(result.today).toMatchObject({
      day: '2026-10-02',
      income: 17,
      expense: 7,
      net: 10,
      attendanceIncome: 5,
      complete: true
    });
  });

  it('withholds the boundary day total until an older day or the end is loaded', () => {
    const incomplete = dailyCredits([entry(2, 5)], true);
    expect(incomplete.today.complete).toBe(false);
    const result = dailyCredits([entry(2, 5), entry(1, -3)], true);
    expect(result.today.complete).toBe(true);
    expect(result.days.map((day) => [day.day, day.complete])).toEqual([
      ['2026-10-02', true],
      ['2026-10-01', false]
    ]);
    expect(dailyCredits([entry(1, -3)], false).days[0].complete).toBe(true);
  });

  it('distinguishes unread data from a fully loaded empty day', () => {
    expect(summarizeCredits({ pages: undefined, hasMore: false, now }).today.complete).toBe(false);
    expect(summarizeCredits({ pages: [{ entries: [] }], hasMore: false, now }).today).toMatchObject({
      income: 0,
      expense: 0,
      net: 0,
      complete: true
    });
    expect(dailyCredits([entry(1, 3)], true).today).toMatchObject({
      income: 0,
      complete: true
    });
  });

  it('groups records by the device calendar boundary rather than their UTC date', () => {
    const before = new Date(2026, 9, 1, 23, 59);
    const after = new Date(2026, 9, 2, 0, 0);
    expect(formatLocalDate(before)).toBe('2026-10-01');
    const result = dailyCredits(
      [
        { ...entry(2, 1), createdAt: after.toISOString() },
        { ...entry(1, 2), createdAt: before.toISOString() }
      ],
      false
    );
    expect(result.days.map((day) => [day.day, day.income])).toEqual([
      ['2026-10-02', 1],
      ['2026-10-01', 2]
    ]);
  });

  it('preserves amounts and day completeness across 100 pages containing 2000 records', () => {
    const pages: NodeSeekCreditEntry[][] = Array.from({ length: 100 }, (_, page) =>
      Array.from({ length: 20 }, (_, position) => {
        const index = page * 20 + position;
        const day = index < 1000 ? 2 : 1;
        const pattern = index % 4;
        const change = [5, -3, 0, 2][pattern]!;
        return {
          ...entry(day, change, pattern === 0 ? '签到收益999个鸡腿' : '回帖奖励'),
          createdAt: new Date(new Date(2026, 9, day, 11).getTime() - (index % 1000) * 1000).toISOString()
        };
      })
    );

    const totals = (pageCount: number, complete: boolean) => ({
      income: pageCount * 35,
      expense: pageCount * 15,
      net: pageCount * 20,
      attendanceIncome: pageCount * 25,
      complete
    });
    const ledger = pages.map((entries) => ({ entries, total: 2000 }));
    for (let loadedPages = 1; loadedPages <= pages.length; loadedPages++) {
      const entries = pages.slice(0, loadedPages).flat();
      const summary = summarizeCredits({
        pages: ledger.slice(0, loadedPages),
        hasMore: loadedPages < pages.length,
        now
      });
      expect(summary.ordered).toBe(true);
      expect(summary.today).toMatchObject(totals(Math.min(loadedPages, 50), loadedPages > 50));
      expect(summary.days).toHaveLength(loadedPages > 50 ? 2 : 1);
      if (loadedPages > 50) {
        expect(summary.days[1]).toMatchObject({
          day: '2026-10-01',
          ...totals(loadedPages - 50, loadedPages === pages.length)
        });
      }
      expect(summary.days.flatMap((day) => day.entries)).toEqual(entries);
    }

    const entries = pages.flat();
    const inconsistent = summarizeCredits({
      pages: [...ledger, { entries: [], total: entries.length + 1 }],
      hasMore: false,
      now
    });
    expect(inconsistent.today).toMatchObject({ income: 1750, expense: 750, net: 1000, complete: false });
    expect(inconsistent.days.every((day) => !day.complete)).toBe(true);
    expect(inconsistent.days.flatMap((day) => day.entries)).toEqual(entries);

    // Observe warmed host JS derivation only; this does not measure Android frames or impose a time limit.
    const timings: number[] = [];
    for (let sample = 0; sample < 8; sample++) {
      const started = performance.now();
      summarizeCredits({ pages: ledger, hasMore: false, now });
      if (sample > 0) timings.push(performance.now() - started);
    }
    timings.sort((left, right) => left - right);
    process.stdout.write(
      `PERF ${JSON.stringify({ name: 'credits.daily-summary.2000', pages: pages.length, records: entries.length, samples: timings.length, medianMs: Number(timings[3]!.toFixed(3)), p95Ms: Number(timings[6]!.toFixed(3)) })}\n`
    );
  });
});

import { describe, expect, it } from 'vitest';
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
    expect(partial.days.every((day) => !day.complete)).toBe(true);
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
    expect(entries.filter((item) => item.change === 0)).toHaveLength(500);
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

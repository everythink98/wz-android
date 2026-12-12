import type { NodeSeekCreditEntry } from '@/domain/forum/accountData';
import { formatLocalDate } from '@/domain/forum/presentation';

export type CreditDay = {
  day: string;
  income: number;
  expense: number;
  net: number;
  attendanceIncome: number;
  complete: boolean;
  entries: NodeSeekCreditEntry[];
};

function emptyDay(day: string): CreditDay {
  return { day, income: 0, expense: 0, net: 0, attendanceIncome: 0, complete: false, entries: [] };
}

export function summarizeCredits({
  pages,
  hasMore,
  now = new Date()
}: {
  pages: readonly { entries: readonly NodeSeekCreditEntry[]; total?: number }[] | undefined;
  hasMore: boolean;
  now?: Date;
}) {
  const groups = new Map<string, CreditDay>();
  const first = pages?.[0];
  let consistent = true;
  let ordered = true;
  let previousTime: number | undefined;
  for (const page of pages ?? []) {
    if ('total' in page && (!first || !('total' in first) || page.total !== first.total)) consistent = false;
    for (const entry of page.entries) {
      const date = new Date(entry.createdAt);
      const time = date.getTime();
      if (previousTime !== undefined) ordered = ordered && previousTime >= time;
      previousTime = time;

      const day = formatLocalDate(date);
      let group = groups.get(day);
      if (!group) {
        group = emptyDay(day);
        groups.set(day, group);
      }
      group.entries.push(entry);
      group.income += Math.max(0, entry.change);
      group.expense += Math.max(0, -entry.change);
      group.net += entry.change;
      if (entry.change > 0 && entry.reason.startsWith('签到收益')) group.attendanceIncome += entry.change;
    }
  }

  const days = [...groups.values()].sort((a, b) => b.day.localeCompare(a.day));
  const oldestDay = days.at(-1)?.day;
  const loaded = pages !== undefined && consistent;
  for (const day of days) day.complete = loaded && (!hasMore || (ordered && day.day !== oldestDay));
  const todayKey = formatLocalDate(now);
  const today = groups.get(todayKey) ?? emptyDay(todayKey);
  today.complete = loaded && (!hasMore || (ordered && oldestDay !== undefined && oldestDay < todayKey));
  return { today, days, ordered, consistent };
}

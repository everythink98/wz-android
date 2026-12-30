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

type PageSummary = {
  timeZone: string | null;
  preceding?: object;
  revision: object;
  ordered: boolean;
  lastTime?: number;
  days: Map<string, CreditDay>;
};

// Query pages are immutable. A page retains its own rows and the running totals
// for the days it touches. A revision identifies the prefix without retaining it.
const summaries = new WeakMap<readonly NodeSeekCreditEntry[], PageSummary>();

export function creditTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

function summarizePage(
  entries: readonly NodeSeekCreditEntry[],
  timeZone: string | null,
  previous: PageSummary | undefined,
  groups: ReadonlyMap<string, CreditDay>
): PageSummary {
  const preceding = previous?.revision;
  const saved = summaries.get(entries);
  if (timeZone && saved?.timeZone === timeZone && saved.preceding === preceding) return saved;

  const days = new Map<string, CreditDay>();
  let ordered = previous?.ordered ?? true;
  let lastTime = previous?.lastTime;
  for (const entry of entries) {
    const date = new Date(entry.createdAt);
    const time = date.getTime();
    if (lastTime !== undefined) ordered = ordered && lastTime >= time;
    lastTime = time;
    const day = formatLocalDate(date);
    let group = days.get(day);
    if (!group) {
      const prior = groups.get(day);
      group = prior ? { ...prior, entries: [] } : emptyDay(day);
      days.set(day, group);
    }
    const { change } = entry;
    group.entries.push(entry);
    group.income += Math.max(0, change);
    group.expense += Math.max(0, -change);
    group.net += change;
    if (change > 0 && entry.reason.startsWith('签到收益')) group.attendanceIncome += change;
  }
  const result = { timeZone, preceding, revision: {}, ordered, lastTime, days };
  if (timeZone) summaries.set(entries, result);
  return result;
}

export function summarizeCredits({
  pages,
  hasMore,
  now = new Date(),
  localTimeZone = creditTimeZone()
}: {
  pages: readonly { entries: readonly NodeSeekCreditEntry[]; total?: number }[] | undefined;
  hasMore: boolean;
  now?: Date;
  localTimeZone?: string | null;
}) {
  const groups = new Map<string, CreditDay>();
  const first = pages?.[0];
  let consistent = true;
  let previous: PageSummary | undefined;
  for (const page of pages ?? []) {
    if ('total' in page && (!first || !('total' in first) || page.total !== first.total)) consistent = false;
    previous = summarizePage(page.entries, localTimeZone, previous, groups);
    for (const [day, update] of previous.days) {
      const entries = groups.get(day)?.entries ?? [];
      entries.push(...update.entries);
      groups.set(day, { ...update, entries });
    }
  }

  const ordered = previous?.ordered ?? true;
  const days = [...groups.values()];
  if (days.some((day, index) => index > 0 && day.day > days[index - 1]!.day))
    days.sort((a, b) => b.day.localeCompare(a.day));
  const oldestDay = days.at(-1)?.day;
  const loaded = pages !== undefined && consistent;
  for (const day of days) day.complete = loaded && (!hasMore || (ordered && day.day !== oldestDay));
  const todayKey = formatLocalDate(now);
  const today = groups.get(todayKey) ?? emptyDay(todayKey);
  today.complete = loaded && (!hasMore || (ordered && oldestDay !== undefined && oldestDay < todayKey));
  return { today, days, ordered, consistent };
}

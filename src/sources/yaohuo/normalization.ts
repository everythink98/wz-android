import { elementText, parseHtml } from '@/domain/forum/html';
import { yaohuoProfileName } from '@/domain/forum/userNavigation';
import { YAOHUO_CATEGORIES } from '@/domain/forum/yaohuoCategories';

export const categoryNames = new Map(YAOHUO_CATEGORIES.map((category) => [category.id, category.name]));

export function yaohuoCount(value: string | undefined): number | undefined {
  const text = value?.trim() || '';
  if (!/^\d+$/.test(text)) return;
  const count = Number(text);
  return Number.isSafeInteger(count) ? count : undefined;
}

const BEIJING_OFFSET_MS = 8 * 3600 * 1000;

type YaohuoClock = { year: number; month: number; day: number; nowMs: number };

export function currentYaohuoClock(): YaohuoClock {
  const nowMs = Date.now();
  const beijingNow = new Date(nowMs + BEIJING_OFFSET_MS);
  return {
    year: beijingNow.getUTCFullYear(),
    month: beijingNow.getUTCMonth() + 1,
    day: beijingNow.getUTCDate(),
    nowMs
  };
}

export function parseYaohuoDate(value: unknown, now = currentYaohuoClock()) {
  const text = String(value || '').trim();
  const full = text.match(fullDatePattern);
  if (full) return beijingDateToIso(+full[1], +full[2], +full[3], +full[4], +full[5]);
  const partial = text.match(partialDatePattern);
  if (!partial) return parseYaohuoRelativeDate(text, now);
  const [, month, day, hour, minute] = partial.map(Number);
  const year = month > now.month || (month === now.month && day > now.day) ? now.year - 1 : now.year;
  return beijingDateToIso(year, month, day, hour, minute);
}

const fullDatePattern = /(\d{4})[-/](\d{1,2})[-/](\d{1,2})\s+(\d{1,2}):(\d{1,2})/;
const partialDatePattern = /(\d{1,2})[-/](\d{1,2})\s+(\d{1,2}):(\d{1,2})/;
const relativeDatePattern =
  /(?:刚刚|刚才|\d{1,4}\s*(?:分钟|小时|天)前|(?:今天|昨天|前天)\s*(?:(?:午夜|凌晨|上午|中午|下午|晚上)\s*)?\d{1,2}:\d{1,2}|(?:今天|昨天|前天)\s*(?:午夜|凌晨|上午|中午|下午|晚上))/;
const trailingDatePattern = new RegExp(
  `(?:${fullDatePattern.source}|${partialDatePattern.source}|${relativeDatePattern.source})$`
);

export function yaohuoDisplayTimeText(text: string) {
  return (text.match(fullDatePattern) || text.match(partialDatePattern) || text.match(relativeDatePattern))?.[0] || '';
}

export function yaohuoTrailingTimeText(text: string) {
  return text.trimEnd().match(trailingDatePattern)?.[0] || '';
}

function beijingDateToIso(year: number, month: number, day: number, hour: number, minute: number) {
  const local = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (
    local.getUTCFullYear() !== year ||
    local.getUTCMonth() + 1 !== month ||
    local.getUTCDate() !== day ||
    local.getUTCHours() !== hour ||
    local.getUTCMinutes() !== minute
  )
    return '';
  return new Date(local.getTime() - BEIJING_OFFSET_MS).toISOString();
}

function parseYaohuoRelativeDate(text: string, now: YaohuoClock) {
  if (/^(刚刚|刚才)$/.test(text)) return new Date(now.nowMs).toISOString();
  const numericRelative = text.match(/^(\d{1,4})\s*(分钟|小时|天)前$/);
  if (numericRelative) {
    const [, value, unit] = numericRelative;
    const unitMs = unit === '分钟' ? 60_000 : unit === '小时' ? 3_600_000 : 86_400_000;
    return new Date(now.nowMs - Number(value) * unitMs).toISOString();
  }
  const match =
    text.match(/^(今天|昨天|前天)\s*(?:(午夜|凌晨|上午|中午|下午|晚上)\s*)?(\d{1,2}):(\d{1,2})$/) ||
    text.match(/^(?:(今天|昨天|前天)\s*)?(午夜|凌晨|上午|中午|下午|晚上)(?:\s*(\d{1,2}):(\d{1,2}))?$/);
  if (!match) return '';
  const [, dayWord, period, hourText, minuteText] = match;
  if (!hourText && period !== '午夜' && period !== '中午') return '';
  let hour = Number(hourText ?? (period === '中午' ? 12 : 0));
  const minute = Number(minuteText ?? 0);
  if (hour > 23 || minute > 59) return '';
  if ((period === '下午' || period === '晚上') && hour < 12) hour += 12;
  if (period === '中午' && hour < 11) hour += 12;
  if ((period === '午夜' || period === '凌晨' || period === '上午') && hour === 12) hour = 0;
  const dayOffset = dayWord === '前天' ? 2 : dayWord === '昨天' ? 1 : 0;
  const beijingDay = new Date(Date.UTC(now.year, now.month - 1, now.day - dayOffset, 0, 0));
  return beijingDateToIso(
    beijingDay.getUTCFullYear(),
    beijingDay.getUTCMonth() + 1,
    beijingDay.getUTCDate(),
    hour,
    minute
  );
}

export function profileStats(root: ReturnType<typeof parseHtml>, text: string) {
  const topicCount = profileStructuredStatValue(root, 'posts') ?? profileStatValue(text, '主题|帖子|贴子|发帖');
  const replyCount = profileStructuredStatValue(root, 'replies') ?? profileStatValue(text, '回复|回帖');
  const postCount = topicCount !== undefined && replyCount !== undefined ? topicCount + replyCount : undefined;
  return {
    topicCount,
    replyCount,
    postCount: Number.isSafeInteger(postCount) ? postCount : undefined
  };
}

function profileStatNumber(value: string | undefined) {
  const text = value?.trim() || '';
  return yaohuoCount(/^\d{1,3}(?:,\d{3})+$/.test(text) ? text.replace(/,/g, '') : text);
}

function profileStructuredStatValue(root: ReturnType<typeof parseHtml>, className: string) {
  const stat = root.querySelector('.uinfo-stat.' + className);
  return profileStatNumber(elementText(stat?.querySelector('.value')));
}

function profileStatValue(text: string, labels: string) {
  const match = text.match(
    new RegExp(`(?:^|[^\\d])(?:${labels})\\s*(?:[:：]?\\s*|[（(]\\s*)([\\d,]+)(?![\\d,]|\\.\\d)`)
  );
  return profileStatNumber(match?.[1]);
}

function cleanYaohuoLevelLabel(value: unknown) {
  const text = String(value || '').replace(/\s+/g, '');
  return /^\d{1,3}级/.test(text) && text.length <= 32 ? text : '';
}

export function yaohuoProfileLevelLabel(text: string) {
  return (
    cleanYaohuoLevelLabel(text.match(/【等级】\s*([^【\s]+)/)?.[1]) ||
    cleanYaohuoLevelLabel(text.match(/(\d{1,3}\s*级)\s*等级/)?.[1]) ||
    cleanYaohuoLevelLabel(text.match(/经验值\s*[:：]\s*[\d,]+\s*(\d{1,3}\s*级)/)?.[1]) ||
    undefined
  );
}

export function yaohuoAuthorLevelLabel(text: string) {
  for (const match of text.matchAll(/[（(]([^（）()]{0,32}\d{1,3}\s*级[^（）()]{0,32})[)）]/g)) {
    const levelLabel = cleanYaohuoLevelLabel(match[1]);
    if (levelLabel) {
      return levelLabel;
    }
  }
  return undefined;
}

export function safeYaohuoCurrentUserName(value: unknown) {
  const text = yaohuoProfileName(value);
  return text && !/^(我的|个人|空间|资料|消息|退出|用户中心|个人中心|我的地盘)$/.test(text) ? text : '';
}

export function yaohuoFallbackProfileName(value: unknown) {
  const text = safeYaohuoCurrentUserName(value);
  return /正在论坛|查看更多|动态|人气|留言板|我的地盘|小时前|分钟前|今天|昨天/.test(text) ? '' : text;
}

function markedTitle(content: string) {
  const titles = /\[标题\]\s*/g;
  const boundary = /\(阅|[\r\n\u2028\u2029]/g;
  const nextLine = /\s*\(阅/y;
  let failedThrough = -1;
  while (titles.exec(content)) {
    const start = titles.lastIndex;
    // Later markers on a failed line share its end, unless padding skips to a new line.
    if (start <= failedThrough) continue;
    boundary.lastIndex = start;
    const end = boundary.exec(content);
    if (!end) break;
    nextLine.lastIndex = end.index;
    if (end[0] === '(阅' || nextLine.test(content)) return content.slice(start, end.index).trim();
    failedThrough = end.index;
  }
  return '';
}

export function topicTitle(root: ReturnType<typeof parseHtml>, content: string) {
  return (
    markedTitle(content) ||
    elementText(root.querySelector('title'))
      .replace(/\s*[-_|]\s*妖火(?:网|论坛)?\s*$/i, '')
      .trim()
  );
}

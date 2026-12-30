import { isRecord } from '@/domain/shared/record';
import type { StorePage } from '@/domain/store/catalog';
import { normalizeStoreId, StoreError } from '@/domain/store/store';

export function invalid(): never {
  throw new StoreError('LD 士多返回的信息不完整，请重试', 'INVALID_RESPONSE');
}

export function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : invalid();
}

export function list<T>(rows: unknown, parse: (row: Record<string, unknown>) => T) {
  if (!Array.isArray(rows)) return invalid();
  return rows.map((row) => parse(record(row)));
}

export function text(value: unknown) {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

export function requiredText(value: unknown) {
  return text(value) ?? invalid();
}

export function id(value: unknown): string {
  return normalizeStoreId(value) ?? invalid();
}

export function decimal(value: unknown, min = 0): number | undefined {
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value)) value = Number(value);
  if (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= Number.MAX_SAFE_INTEGER)
    return value;
}

export function count(value: unknown, min = 0): number | undefined {
  const number = decimal(value, min);
  if (Number.isSafeInteger(number)) return number;
}

export function flag(value: unknown): boolean | undefined {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
}

export function httpsUrl(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw || !/^https:\/\//i.test(raw) || /[\s\\]/.test(raw)) return;
  try {
    const url = new URL(raw);
    if (!url.username && !url.password && url.hostname) return url.toString();
  } catch {
    return;
  }
}

export function pageNumber(page: number): number {
  return Number.isSafeInteger(page) && page >= 1 ? page : invalid();
}

// Merchant profiles return only hasMore. Other lists can provide totalPages or total as a decimal string.
export function page<T>(items: T[], pagination: unknown, requestedPage?: number): StorePage<T> {
  const info = record(pagination);
  const page = count(info.page, 1);
  if (page === undefined || (requestedPage !== undefined && page !== requestedPage)) return invalid();
  const total = count(info.total);
  const pages = count(info.totalPages ?? info.total_pages);
  const size = count(info.pageSize ?? info.page_size, 1);
  let hasMore = flag(info.hasMore ?? info.has_more);
  if (hasMore === undefined) {
    if (pages !== undefined) hasMore = page < pages;
    else if (size !== undefined && total !== undefined) hasMore = page * size < total;
    else return invalid();
  }
  return { items, total, nextPage: hasMore ? page + 1 : undefined };
}

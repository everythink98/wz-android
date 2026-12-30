import type { StoreMerchantRef } from './catalog';

export type StoreDestination =
  | { kind: 'catalog'; categoryName?: string; query?: string }
  | { kind: 'product'; productId: string }
  | { kind: 'merchant'; merchant: StoreMerchantRef }
  | { kind: 'checkout'; productId: string }
  | { kind: 'order'; orderNo: string }
  | { kind: 'coupon'; token: string }
  | { kind: 'orders' | 'personal' | 'messages' | 'favorites' | 'coupons' };

export type StoreEntry = Exclude<StoreDestination, { kind: 'order' }>;

export class StoreError extends Error {
  constructor(
    message: string,
    readonly code = '',
    readonly status = 0,
    readonly mayHaveSent = false
  ) {
    super(message);
    this.name = 'StoreError';
  }
}

export const STORE_ORIGIN = 'https://ldcstore.com';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
export function normalizeStoreId(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const text = String(value);
  if (uuid.test(text)) return text.toLowerCase();
  if (/^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text))) return text;
}

export function formatStorePrice(value?: number) {
  return value === undefined || !Number.isFinite(value) || value < 0 ? '—' : value.toFixed(2).replace(/\.00$/, '');
}

function trustedAddress(input: unknown, origin: string) {
  if (typeof input !== 'string' || !/^https:\/\//i.test(input) || /[\s\\\p{Cc}]/u.test(input)) return;
  try {
    const url = new URL(input);
    if (url.origin === origin && !url.username && !url.password) return url;
  } catch {
    return;
  }
}

export function isStorePaymentUrl(value: unknown): value is string {
  return Boolean(trustedAddress(value, 'https://credit.linux.do'));
}

// Only passive destinations can be opened from forum content.
export function parseStoreLink(input: string): StoreEntry | undefined {
  const url = trustedAddress(input, STORE_ORIGIN);
  if (!url) return;
  if (url.pathname === '/') return { kind: 'catalog' };
  if (url.pathname === '/search') return { kind: 'catalog', query: url.searchParams.get('q')?.trim() || undefined };
  const parts = /^\/(product|category|merchant|coupon)\/([^/]+)\/?$/.exec(url.pathname);
  if (!parts) return;
  let value: string;
  try {
    value = decodeURIComponent(parts[2]);
  } catch {
    return;
  }
  if (!value.trim() || /[\\/\p{Cc}?#]/u.test(value)) return;
  switch (parts[1]) {
    case 'product': {
      const productId = normalizeStoreId(value);
      if (productId) return { kind: 'product', productId };
      return;
    }
    case 'category':
      return { kind: 'catalog', categoryName: value };
    case 'merchant': {
      const site = url.searchParams.get('site')?.toLowerCase();
      const userId = url.searchParams.get('userId');
      if (
        (site !== undefined && site !== 'linux.do' && site !== 'idcflare.com') ||
        (userId !== null && !/^[1-9]\d*$/.test(userId))
      )
        return;
      return { kind: 'merchant', merchant: { username: value, site, userId: userId ?? undefined } };
    }
    case 'coupon':
      return /^[a-zA-Z0-9_-]+$/.test(value) ? { kind: 'coupon', token: value } : undefined;
  }
}

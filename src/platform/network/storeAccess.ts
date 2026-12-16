import type { Fetcher } from './request';

export type StoreSession = Readonly<{
  uid: string;
  username: string;
  trustLevel?: number;
  validUntil?: number;
  isAttached: () => boolean;
  isCurrent: () => boolean;
  fetcher: Fetcher;
}>;

export type StoreAccess = Readonly<{
  restore: (signal: AbortSignal) => Promise<StoreSession | null>;
  connect: (signal: AbortSignal) => Promise<StoreSession | null>;
  disconnect: () => Promise<void>;
  pay: (url: string, signal: AbortSignal, onMounted?: () => void) => Promise<void>;
}>;

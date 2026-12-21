import type { Fetcher } from '@/platform/network/request';

export const unexpectedFetch: Fetcher = async () => {
  throw new Error('Unexpected network request');
};

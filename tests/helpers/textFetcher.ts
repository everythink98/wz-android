import { vi } from 'vitest';
import type { Fetcher } from '@/platform/network/request';

// A response body is single-use. Each read gets a new Response, including retries.
export function textFetcher(body: string | null, init?: ResponseInit) {
  return vi.fn<Fetcher>(async () => new Response(body, init));
}

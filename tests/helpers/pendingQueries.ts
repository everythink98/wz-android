import { isCancelledError, type QueryKey } from '@tanstack/react-query';
import { onTestFinished, vi } from 'vitest';
import { sourceQueryClient } from './contentSourceQueries';

function pendingRead(onAbort: () => void) {
  return ({ signal }: { signal: AbortSignal }) =>
    new Promise<string>((_resolve, reject) => {
      signal.addEventListener(
        'abort',
        () => {
          onAbort();
          reject(new DOMException('aborted', 'AbortError'));
        },
        { once: true }
      );
    });
}

export function createQueryScope() {
  const client = sourceQueryClient();
  const pending: Promise<unknown>[] = [];
  function start(queryKey: QueryKey, staleTime?: number) {
    const abort = vi.fn();
    pending.push(
      client.query({ queryKey, queryFn: pendingRead(abort), staleTime }).catch((error: unknown) => {
        if (!isCancelledError(error)) throw error;
      })
    );
    return abort;
  }
  async function cancelAll() {
    await client.cancelQueries();
    await Promise.all(pending.splice(0));
  }
  onTestFinished(async () => {
    try {
      await cancelAll();
    } finally {
      client.clear();
    }
  });
  return { client, start, cancelAll };
}

import { vi } from 'vitest';

export function pendingFetch(nativeAbort = true) {
  if (!nativeAbort) return vi.fn(() => new Promise<Response>(() => {}));
  return vi.fn(
    (_input: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        );
      })
  );
}

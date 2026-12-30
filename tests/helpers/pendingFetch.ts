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

export function deferredTextResponse(init?: ResponseInit) {
  const response = new Response(null, init);
  const reading = Promise.withResolvers<void>();
  const body = Promise.withResolvers<string>();
  vi.spyOn(response, 'text').mockImplementation(() => {
    reading.resolve();
    return body.promise;
  });
  return { response, reading: reading.promise, release: body.resolve };
}

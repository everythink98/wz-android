import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';

import { getDefaultAndroidWebViewUserAgent } from '@/platform/android/androidWebViewUserAgent';
import { loadRemoteAvatarSvgText, setDefaultAvatarFetcher } from './avatarImages';
import * as svgPosterRenderer from './svgPosterRenderer';
import { pendingFetch } from '../../../tests/helpers/pendingFetch';
import { textFetcher } from '../../../tests/helpers/textFetcher';

const nodeSeekMediaContext = {
  contentSource: 'nodeseek',
  readLane: 'authenticated' as const,
  sessionIdentity: 'nodeseek:4'
} as const;

const sampleSvg = '<svg viewBox="0 0 32 32"></svg>';
const svgHeaders = { 'content-type': 'image/svg+xml' };
const pngHeaders = { 'content-type': 'image/png' };
const avatarUrl = (id: number) => 'https://www.nodeseek.com/avatar/' + id + '.png';
const avatarOptions = { mediaContext: nodeSeekMediaContext };

function svgFetcher(body = sampleSvg) {
  return vi.fn(
    async (_input: string, init?: RequestInit) =>
      new Response(init?.method === 'HEAD' ? null : body, { headers: svgHeaders })
  );
}

describe('Android remote avatar images', () => {
  it.each(['HEAD', 'GET', 'native'] as const)('reacquires an avatar when %s reports no-store', async (noStoreAt) => {
    const uri = 'https://www.nodeseek.com/avatar/62022.png';
    const options = { mediaContext: { ...nodeSeekMediaContext, sessionIdentity: `avatar-no-store-${noStoreAt}` } };
    let revision = 0;
    const nextSvg = () => `<svg><desc>${++revision}</desc></svg>`;
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      const method = init?.method || 'GET';
      return new Response(method === 'HEAD' ? null : nextSvg(), {
        headers: {
          'content-type': 'image/svg+xml',
          'cache-control': method === noStoreAt ? 'private, No-Store' : 'public'
        }
      });
    });
    const reset = setDefaultAvatarFetcher(fetcher);
    const native = vi.spyOn(svgPosterRenderer, 'fetchBoundedSvgDocument');
    if (noStoreAt === 'native')
      native.mockImplementation(async () => ({ bytes: Buffer.from(nextSvg()), noStore: true }));
    try {
      expect(await loadRemoteAvatarSvgText(uri, fetcher, options)).toBe('<svg><desc>1</desc></svg>');
      expect(await loadRemoteAvatarSvgText(uri, fetcher, options)).toBe('<svg><desc>2</desc></svg>');
    } finally {
      native.mockRestore();
      reset();
    }
  });

  it('recovers an avatar with generic binary MIME and keeps explicit non-image responses out', async () => {
    const uri = 'https://www.nodeseek.com/avatar/62023.png';
    const svg = '\uFEFF<?xml version="1.0"?><!--avatar--><svg viewBox="0 0 1 1"/>';
    const responses = [
      new Response(svg, { headers: { 'content-type': 'text/html' } }),
      new Response('<html><svg viewBox="0 0 1 1"></svg></html>', {
        headers: { 'content-type': 'application/octet-stream' }
      }),
      new Response(svg, { headers: { 'content-type': 'Application/Octet-Stream; charset=utf-8' } })
    ];
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'HEAD'
        ? new Response(null, { headers: { 'content-type': 'application/octet-stream' } })
        : responses.shift()!
    );
    expect(await loadRemoteAvatarSvgText(uri, fetcher, { mediaContext: nodeSeekMediaContext })).toBeNull();
    expect(await loadRemoteAvatarSvgText(uri, fetcher, { mediaContext: nodeSeekMediaContext })).toBeNull();
    expect(await loadRemoteAvatarSvgText(uri, fetcher, { mediaContext: nodeSeekMediaContext })).toBe(svg);
    expect(fetcher).toHaveBeenCalledTimes(6);
  });

  it('loads NodeSeek default avatars when the avatar endpoint returns SVG', async () => {
    const fetcher = svgFetcher();
    const uri = avatarUrl(58159);
    await expect(loadRemoteAvatarSvgText(uri, fetcher, avatarOptions)).resolves.toBe(sampleSvg);
    const source = { 'X-WZ-Forum-Media-Source': 'nodeseek' };
    expect(fetcher).toHaveBeenCalledWith(
      uri,
      expect.objectContaining({
        method: 'HEAD',
        headers: expect.objectContaining(source)
      })
    );
    expect(fetcher).toHaveBeenLastCalledWith(
      uri,
      expect.objectContaining({
        headers: expect.objectContaining({ ...source, Accept: 'image/svg+xml,image/*,*/*;q=0.8' })
      })
    );
    expect(getDefaultAndroidWebViewUserAgent).not.toHaveBeenCalled();
  });

  it('uses the configured default fetcher for NodeSeek SVG avatar probes', async () => {
    const fetcher = svgFetcher('<svg></svg>');
    const resetFetcher = setDefaultAvatarFetcher(fetcher);
    try {
      await expect(loadRemoteAvatarSvgText(avatarUrl(63000), undefined, avatarOptions)).resolves.toBe('<svg></svg>');
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      resetFetcher();
    }
  });

  it('reuses one pending request for the same NodeSeek SVG avatar', async () => {
    const fetcher = svgFetcher();
    const load = () => loadRemoteAvatarSvgText(avatarUrl(62001), fetcher, avatarOptions);
    await expect(Promise.all([load(), load()])).resolves.toEqual([sampleSvg, sampleSvg]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls.filter((call) => call[1]?.method === 'HEAD')).toHaveLength(1);
  });

  it('evicts the oldest inserted avatar even after a cache hit', async () => {
    const fetcher = vi.fn(async (_url: string) => new Response(null, { headers: pngHeaders }));
    const options = { mediaContext: { ...nodeSeekMediaContext, sessionIdentity: 'avatar-insertion-order' } };
    const url = (index: number) => `https://www.nodeseek.com/avatar/${950000 + index}.png`;
    await Promise.all(Array.from({ length: 200 }, (_, i) => loadRemoteAvatarSvgText(url(i), fetcher, options)));
    await loadRemoteAvatarSvgText(url(0), fetcher, options);
    expect(fetcher).toHaveBeenCalledTimes(200);
    await loadRemoteAvatarSvgText(url(200), fetcher, options);
    await loadRemoteAvatarSvgText(url(0), fetcher, options);
    expect(fetcher.mock.calls.filter(([input]) => input === url(0))).toHaveLength(2);
  });

  it.each(['http', 'network'] as const)(
    'retains a replacement avatar request after an evicted request fails (%s)',
    async (failure) => {
      const pending: { resolve: (response: Response) => void; reject: (error: Error) => void }[] = [];
      const url = 'https://www.nodeseek.com/avatar/910001.png';
      const options = { mediaContext: { ...nodeSeekMediaContext, sessionIdentity: `avatar-ownership-${failure}` } };
      const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
        if (init?.method !== 'HEAD') return new Response('<svg></svg>', { headers: svgHeaders });
        if (input !== url) return new Response(null, { headers: pngHeaders });
        if (pending.length >= 2) return new Response(null, { headers: svgHeaders });
        return new Promise<Response>((resolve, reject) => pending.push({ resolve, reject }));
      });
      const retired = loadRemoteAvatarSvgText(url, fetcher, options);
      await Promise.all(
        Array.from({ length: 200 }, (_, index) =>
          loadRemoteAvatarSvgText(`https://www.nodeseek.com/avatar/${920000 + index}.png`, fetcher, options)
        )
      );
      const replacement = loadRemoteAvatarSvgText(url, fetcher, options);
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      if (failure === 'http') pending[0].resolve(new Response(null, { status: 503 }));
      else pending[0].reject(new Error('Retired request failed'));
      await expect(retired).resolves.toBeNull();
      const joined = loadRemoteAvatarSvgText(url, fetcher, options);
      pending[1].resolve(new Response(null, { headers: svgHeaders }));
      await expect(Promise.all([replacement, joined])).resolves.toEqual(['<svg></svg>', '<svg></svg>']);
      expect(fetcher.mock.calls.filter(([input, init]) => input === url && init?.method === 'HEAD')).toHaveLength(2);
      expect(fetcher.mock.calls.filter(([input, init]) => input === url && init?.method !== 'HEAD')).toHaveLength(1);
    }
  );

  it.each([
    { id: 55849, reads: 1 },
    { id: 62002, reads: 2 }
  ])('keeps bitmap avatar $id on the native path with one probe for $reads reads', async ({ id, reads }) => {
    const fetcher = textFetcher(null, { headers: pngHeaders });
    for (let index = 0; index < reads; index++) {
      await expect(loadRemoteAvatarSvgText(avatarUrl(id), fetcher, avatarOptions)).resolves.toBeNull();
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('loads SVG avatars when HEAD cannot identify the image type', async () => {
    const fetcher = svgFetcher().mockResolvedValueOnce(new Response(null));
    await expect(loadRemoteAvatarSvgText(avatarUrl(62004), fetcher, avatarOptions)).resolves.toBe(sampleSvg);
    expect(fetcher.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['HEAD', 'GET']);
  });

  it.each([
    { reason: 'network failure', id: 62003, first: new Error('network') },
    {
      reason: 'oversized SVG',
      id: 62006,
      first: new Response(null, { headers: { ...svgHeaders, 'content-length': String(65 * 1024) } })
    }
  ])('retries the bitmap probe after $reason', async ({ id, first }) => {
    const fetcher = textFetcher(null, { headers: pngHeaders });
    if (first instanceof Error) fetcher.mockRejectedValueOnce(first);
    else fetcher.mockResolvedValueOnce(first);
    const load = () => loadRemoteAvatarSvgText(avatarUrl(id), fetcher, avatarOptions);
    await expect(load()).resolves.toBeNull();
    await expect(load()).resolves.toBeNull();
    expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['HEAD', 'HEAD']);
  });

  it('does not cache temporary SVG avatar HTTP failures as bitmap results', async () => {
    const fetcher = svgFetcher()
      .mockResolvedValueOnce(new Response(null, { headers: svgHeaders }))
      .mockResolvedValueOnce(new Response('temporarily unavailable', { status: 503 }));
    const load = () => loadRemoteAvatarSvgText(avatarUrl(62005), fetcher, avatarOptions);
    await expect(load()).resolves.toBeNull();
    await expect(load()).resolves.toBe(sampleSvg);
    expect(fetcher.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['HEAD', 'GET', 'HEAD', 'GET']);
  });

  it('finishes and releases a shared avatar request when its response body stalls', async () => {
    vi.useFakeTimers();
    const body = vi.fn();
    const cancelBody = vi.fn();
    let closeBody: (() => void) | undefined;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          closeBody = () => controller.close();
        },
        pull() {
          body();
        },
        cancel() {
          closeBody = undefined;
          cancelBody();
        }
      }),
      { headers: svgHeaders }
    );
    const fetcher = vi.fn(async (_input: string, init?: RequestInit) =>
      init?.method === 'HEAD' ? new Response(null, { headers: response.headers }) : response
    );
    const uri = 'https://www.nodeseek.com/avatar/62012.png';
    const options = { mediaContext: nodeSeekMediaContext };
    const first = loadRemoteAvatarSvgText(uri, fetcher, options);
    const joined = loadRemoteAvatarSvgText(uri, fetcher, options);
    let completed = false;
    void first.then(() => {
      completed = true;
    });
    try {
      await vi.advanceTimersByTimeAsync(4_000);
      expect(body).toHaveBeenCalled();
      expect(completed).toBe(true);
      expect(cancelBody).toHaveBeenCalled();
      await expect(Promise.all([first, joined])).resolves.toEqual([null, null]);
      expect(fetcher).toHaveBeenCalledTimes(2);
      const retry = textFetcher(null, { headers: pngHeaders });
      await loadRemoteAvatarSvgText(uri, retry, options);
      expect(retry).toHaveBeenCalledOnce();
    } finally {
      closeBody?.();
      await first;
      vi.useRealTimers();
    }
  });

  it('stops reading a headerless-size SVG body once it exceeds the byte allowance', async () => {
    const cancel = vi.fn();
    const bytes = new Uint8Array(64 * 1024 + 1);
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
        },
        cancel
      }),
      { headers: svgHeaders }
    );
    const fetcher = vi.fn(async (_input: string, init?: RequestInit) =>
      init?.method === 'HEAD' ? new Response(null, { headers: response.headers }) : response
    );
    const reading = loadRemoteAvatarSvgText('https://www.nodeseek.com/avatar/62013.png', fetcher, {
      mediaContext: nodeSeekMediaContext
    });
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled(), { timeout: 250 });
    await expect(reading).resolves.toBeNull();
  });

  it('keeps the shared native avatar read for other consumers and cancels it on final exit', async () => {
    const uri = 'https://www.nodeseek.com/avatar/62008.png';
    const fetcher = vi.fn(async () => new Response(null, { headers: svgHeaders }));
    const reset = setDefaultAvatarFetcher(fetcher);
    const pending = Promise.withResolvers<null>();
    const next = '<svg><desc>new</desc></svg>';
    const native = vi
      .spyOn(svgPosterRenderer, 'fetchBoundedSvgDocument')
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ bytes: Buffer.from(next) });
    const first = new AbortController();
    const second = new AbortController();
    const read = (signal?: AbortSignal) =>
      loadRemoteAvatarSvgText(uri, fetcher, { mediaContext: nodeSeekMediaContext, signal });
    try {
      const a = read(first.signal);
      const b = read(second.signal);
      await vi.waitFor(() => expect(native).toHaveBeenCalledTimes(1));
      const work = native.mock.calls[0][3];
      first.abort();
      await expect(a).resolves.toBeNull();
      expect(work.aborted).toBe(false);
      second.abort();
      await expect(b).resolves.toBeNull();
      expect(work.aborted).toBe(true);
      await expect(read()).resolves.toBe(next);
      pending.resolve(null);
      await expect(read()).resolves.toBe(next);
      expect(native).toHaveBeenCalledTimes(2);
    } finally {
      pending.resolve(null);
      native.mockRestore();
      reset();
    }
  });

  it('settles canceled SVG avatar probes without throwing', async () => {
    const controller = new AbortController();
    const fetcher = pendingFetch();

    const request = loadRemoteAvatarSvgText('https://www.nodeseek.com/avatar/62007.png', fetcher, {
      mediaContext: nodeSeekMediaContext,
      signal: controller.signal
    });
    controller.abort();

    await expect(request).resolves.toBeNull();
  });

  it('does not fetch SVG text for non-NodeSeek avatar URLs', async () => {
    const fetcher = vi.fn();

    await expect(
      loadRemoteAvatarSvgText('https://cdn.example.com/avatar.svg', fetcher, { mediaContext: nodeSeekMediaContext })
    ).resolves.toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
});

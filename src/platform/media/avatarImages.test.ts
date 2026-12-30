import { Buffer } from 'node:buffer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { loadRemoteAvatarSvgText, setDefaultAvatarFetcher } from './avatarImages';
import type { SvgRendererNativeModule } from './svgPosterRenderer';
import { pendingFetch } from '../../../tests/helpers/pendingFetch';
import { textFetcher } from '../../../tests/helpers/textFetcher';

const { fetchAvatarSvgDocument, cancelSvgRequest } = vi.hoisted(() => ({
  fetchAvatarSvgDocument: vi.fn<SvgRendererNativeModule['fetchAvatarSvgDocument']>(),
  cancelSvgRequest: vi.fn<SvgRendererNativeModule['cancelSvgRequest']>()
}));
vi.mock('react-native', () => ({
  NativeModules: { SvgRendererModule: { fetchAvatarSvgDocument, cancelSvgRequest } }
}));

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

const svgBody = (svg = sampleSvg, noStore = false) => ({ base64: Buffer.from(svg).toString('base64'), noStore });

describe('Android remote avatar images', () => {
  beforeEach(() => {
    fetchAvatarSvgDocument.mockReset().mockResolvedValue(svgBody());
    cancelSvgRequest.mockClear();
  });
  it.each([
    ['image/png', false, 1],
    ['image/png', true, 2],
    ['text/html', false, 2]
  ] as const)(
    'probes a headerless avatar again only when needed for %s with no-store %s',
    async (contentType, noStore, reads) => {
      const fetcher = vi.fn(async () => new Response(null));
      fetchAvatarSvgDocument.mockResolvedValue({ contentType, noStore });
      const mediaContext = { ...nodeSeekMediaContext, sessionIdentity: `native:${contentType}:${noStore}` };
      const read = () => loadRemoteAvatarSvgText(avatarUrl(62101), fetcher, { mediaContext });
      await expect(read()).resolves.toBeNull();
      await expect(read()).resolves.toBeNull();
      expect(fetcher).toHaveBeenCalledTimes(reads);
      expect(fetchAvatarSvgDocument).toHaveBeenCalledTimes(reads);
    }
  );

  it.each(['HEAD', 'GET'] as const)('reacquires an avatar when %s reports no-store', async (noStoreAt) => {
    const options = { mediaContext: { ...nodeSeekMediaContext, sessionIdentity: `avatar-no-store-${noStoreAt}` } };
    const head = textFetcher(null, {
      headers: {
        ...svgHeaders,
        'cache-control': noStoreAt === 'HEAD' ? 'private, No-Store' : 'public'
      }
    });
    const reset = setDefaultAvatarFetcher(head);
    const read = () => loadRemoteAvatarSvgText(avatarUrl(62022), undefined, options);
    const first = '<svg><desc>1</desc></svg>';
    fetchAvatarSvgDocument.mockResolvedValueOnce(svgBody(first, noStoreAt === 'GET'));
    try {
      await expect(read()).resolves.toBe(first);
      await expect(read()).resolves.toBe(sampleSvg);
      expect(head).toHaveBeenCalledTimes(2);
    } finally {
      reset();
    }
  });

  it('rejects a false SVG root before accepting a generic binary avatar', async () => {
    const svg = '\uFEFF<?xml version="1.0"?><!--avatar--><svg viewBox="0 0 1 1"/>';
    const head = textFetcher(null, { headers: { 'content-type': 'Application/Octet-Stream; charset=utf-8' } });
    fetchAvatarSvgDocument
      .mockResolvedValueOnce(svgBody('<html><svg viewBox="0 0 1 1"></svg></html>'))
      .mockResolvedValueOnce(svgBody(svg));
    const read = () => loadRemoteAvatarSvgText(avatarUrl(62023), head, avatarOptions);
    await expect(read()).resolves.toBeNull();
    await expect(read()).resolves.toBe(svg);
    expect(head).toHaveBeenCalledTimes(2);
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
      const fetcher = vi.fn(async (input: string) => {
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
      await expect(Promise.all([replacement, joined])).resolves.toEqual([sampleSvg, sampleSvg]);
      expect(fetcher.mock.calls.filter(([input]) => input === url)).toHaveLength(2);
      expect(fetchAvatarSvgDocument).toHaveBeenCalledOnce();
    }
  );

  it('loads SVG avatars when HEAD cannot identify the image type', async () => {
    const head = textFetcher(null);
    const uri = avatarUrl(62004);
    await expect(loadRemoteAvatarSvgText(uri, head, avatarOptions)).resolves.toBe(sampleSvg);
    expect(head).toHaveBeenCalledWith(uri, expect.objectContaining({ method: 'HEAD' }));
    expect(fetchAvatarSvgDocument).toHaveBeenCalledWith(
      uri,
      expect.objectContaining({
        Accept: 'image/svg+xml,image/*,*/*;q=0.8',
        'X-WZ-Forum-Media-Identity': nodeSeekMediaContext.sessionIdentity
      }),
      expect.any(Number),
      expect.any(String)
    );
  });

  it('does not cache temporary SVG avatar HTTP failures as bitmap results', async () => {
    const head = textFetcher(null, { headers: svgHeaders });
    fetchAvatarSvgDocument.mockResolvedValueOnce(null);
    const load = () => loadRemoteAvatarSvgText(avatarUrl(62005), head, avatarOptions);
    await expect(load()).resolves.toBeNull();
    await expect(load()).resolves.toBe(sampleSvg);
    expect(head).toHaveBeenCalledTimes(2);
    expect(fetchAvatarSvgDocument).toHaveBeenCalledTimes(2);
  });

  it('checks both the advertised and decoded avatar size at 64 KiB', async () => {
    const svg = sampleSvg.padEnd(64 * 1024);
    const head = textFetcher(null, { headers: svgHeaders }).mockResolvedValueOnce(
      new Response(null, { headers: { ...svgHeaders, 'content-length': String(svg.length + 1) } })
    );
    const read = () => loadRemoteAvatarSvgText(avatarUrl(62013), head, avatarOptions);
    await expect(read()).resolves.toBeNull();
    expect(fetchAvatarSvgDocument).not.toHaveBeenCalled();
    // These two payloads have the same base64 length.
    fetchAvatarSvgDocument.mockResolvedValueOnce(svgBody(svg + ' ')).mockResolvedValueOnce(svgBody(svg));
    await expect(read()).resolves.toBeNull();
    await expect(read()).resolves.toBe(svg);
  });

  it.each(['timeout', 'last consumer'])(
    'releases a shared native avatar read on %s and accepts a retry',
    async (cause) => {
      vi.useFakeTimers();
      const head = textFetcher(null, { headers: svgHeaders });
      const pending = Promise.withResolvers<null>();
      fetchAvatarSvgDocument.mockReturnValueOnce(pending.promise);
      const first = new AbortController();
      const second = new AbortController();
      const options = { ...nodeSeekMediaContext, sessionIdentity: `avatar-retry-${cause}` };
      const read = (signal?: AbortSignal) =>
        loadRemoteAvatarSvgText(avatarUrl(62008), head, { mediaContext: options, signal });
      try {
        const a = read(first.signal);
        const b = read(second.signal);
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchAvatarSvgDocument).toHaveBeenCalledOnce();
        const id = fetchAvatarSvgDocument.mock.calls[0][3];
        if (cause === 'timeout') {
          await vi.advanceTimersByTimeAsync(3_999);
          expect(cancelSvgRequest).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
        } else {
          first.abort();
          await expect(a).resolves.toBeNull();
          expect(cancelSvgRequest).not.toHaveBeenCalled();
          second.abort();
        }
        await expect(Promise.all([a, b])).resolves.toEqual([null, null]);
        expect(cancelSvgRequest.mock.calls).toEqual([[id]]);
        await expect(read()).resolves.toBe(sampleSvg);
        pending.resolve(null);
        await expect(read()).resolves.toBe(sampleSvg);
        expect(fetchAvatarSvgDocument).toHaveBeenCalledTimes(2);
        expect(head).toHaveBeenCalledTimes(2);
      } finally {
        pending.resolve(null);
        vi.useRealTimers();
      }
    }
  );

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
});

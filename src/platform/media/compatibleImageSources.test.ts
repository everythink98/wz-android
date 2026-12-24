import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  cachedCompatibleSvgArtifact,
  compatibleImageRequestIdentity,
  nativeSvgAnimationUri,
  recoverCompatibleSvgArtifact,
  refreshCompatibleSvgPoster
} from './compatibleImageSources';
import type { Fetcher } from '@/platform/network/request';
import { decodeSvgDocument } from './svgPosterRendererResult';
import * as svgPosterRenderer from './svgPosterRenderer';
import { expectCalledOnce, expectNoCalls } from '../../../tests/unit/checks';
import { textFetcher } from '../../../tests/helpers/textFetcher';

const svgResponse = { headers: { 'content-type': 'image/svg+xml' } };
const smallSvg = '<svg width="10" height="5"></svg>';
const complexSvg = readFileSync('tests/fixtures/complex-svg-document.svg', 'utf8');

function poster(width: number, height: number, uri: string, documentWidth = width, documentHeight = height) {
  return { documentHeight, documentWidth, height, uri, width };
}

describe('compatible remote image sources', () => {
  it('fetches a fresh no-store SVG on the next visit and keeps its poster out of the disk cache', async () => {
    const source = { uri: 'https://images.example.com/packet-status.svg' };
    let reads = 0;
    const fetcher = async () =>
      new Response(`<svg><desc>${++reads}</desc></svg>`, {
        headers: { 'content-type': 'image/svg+xml', 'cache-control': 'private, No-Store, max-age=0' }
      });
    const renderPoster = vi.fn(async () => poster(10, 10, 'data:image/png;base64,AA=='));
    const first = await recoverCompatibleSvgArtifact(source, { fetcher, renderPoster });
    expect(first).toBeTruthy();
    const second = await recoverCompatibleSvgArtifact(source, { fetcher, renderPoster });
    expect(reads).toBe(2);
    expect(second?.documentDataUri).not.toBe(first?.documentDataUri);
    expect(cachedCompatibleSvgArtifact(source)).toBeNull();
    expect(renderPoster).toHaveBeenCalledWith(expect.any(String), null, expect.any(Number), expect.any(AbortSignal));
    await refreshCompatibleSvgPoster(second!, { renderPoster });
    expect(cachedCompatibleSvgArtifact(source)).toBeNull();
  });

  it.each([false, true])(
    'keeps a newer SVG acquisition when an old poster refreshes (no-store=%s)',
    async (noStore) => {
      const source = { uri: `https://images.example.com/changed-representation-${noStore}.svg` };
      const renderPoster = vi.fn(async () => poster(10, 10, 'file:///cache/rebuilt.png'));
      const acquire = (uri: string, text: string, transient = false) =>
        recoverCompatibleSvgArtifact(
          { uri },
          {
            fetcher: async () =>
              new Response(`<svg><desc>${text}</desc></svg>`, {
                headers: { 'content-type': 'image/svg+xml', 'cache-control': transient ? 'no-store' : 'public' }
              }),
            renderPoster
          }
        );
      const old = await acquire(source.uri, 'old', noStore);
      if (!noStore) {
        for (let i = 0; i < 32; i++) await acquire(`https://images.example.com/displace-${i}.svg`, 'filler');
      }
      const current = await acquire(source.uri, 'current');
      if (!old || !current) throw new Error('Missing SVG fixture');
      expect(old.documentDataUri).not.toBe(current.documentDataUri);
      const [oldRefresh, currentRefresh] = await Promise.all([
        refreshCompatibleSvgPoster(old, { renderPoster }),
        refreshCompatibleSvgPoster(current, { renderPoster })
      ]);
      expect(oldRefresh.documentDataUri).toBe(old.documentDataUri);
      expect(currentRefresh.documentDataUri).toBe(current.documentDataUri);
      await refreshCompatibleSvgPoster(old, { renderPoster });
      expect(cachedCompatibleSvgArtifact(source)).toBe(currentRefresh);
    }
  );

  it('preserves the original complex SVG document while producing a poster artifact', async () => {
    const source = { uri: 'https://images.example.com/report.svg' };
    const fetcher = textFetcher(complexSvg, { headers: { 'content-type': 'image/svg+xml; charset=utf-8' } });
    const renderPoster = vi.fn(async () => poster(640, 360, 'file:///cache/report.png', 320, 180));

    const artifact = await recoverCompatibleSvgArtifact(source, { fetcher, renderPoster });

    expect(artifact).toMatchObject({
      animated: true,
      dimensions: { height: 180, width: 320 },
      posterSource: { height: 360, uri: 'file:///cache/report.png', width: 640 }
    });
    expect(Buffer.from(String(artifact?.documentDataUri).split(',')[1] || '', 'base64').toString('utf8')).toBe(
      complexSvg
    );
    expect(renderPoster).toHaveBeenCalledWith(
      Buffer.from(complexSvg, 'utf8').toString('base64'),
      expect.any(String),
      expect.any(Number),
      expect.any(AbortSignal)
    );
    expect(cachedCompatibleSvgArtifact(source)).toEqual(artifact);
  });

  it('normalizes loose native base64 while preserving the original SVG bytes', async () => {
    const bytes = Buffer.concat([
      Buffer.from('<svg><desc>'),
      Buffer.from([0xfb, 0xff, 0xe2, 0x82]),
      Buffer.from('</desc></svg>')
    ]);
    const base64 = bytes.toString('base64');
    const loose = base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const fetchDocument = vi.spyOn(svgPosterRenderer, 'fetchBoundedSvgDocument').mockResolvedValueOnce(
      decodeSvgDocument({
        base64: `${loose.substring(0, 4)}!\n${loose.substring(4)}=ignored`
      })
    );
    try {
      const artifact = await recoverCompatibleSvgArtifact(
        { uri: 'https://images.example.com/loose-native.svg' },
        { renderPoster: async () => poster(1, 1, 'file:///cache/loose-native.png') }
      );
      expect(artifact?.documentDataUri).toBe(`data:image/svg+xml;base64,${base64}`);
    } finally {
      fetchDocument.mockRestore();
    }
  });

  it('does not strip link elements or otherwise rewrite accepted SVG bytes', async () => {
    const svg =
      '\uFEFF<svg width="10" height="5"><a href="https://example.com/?value=1&gt;0"><text>linked</text></a></svg>\n';
    const artifact = await recoverCompatibleSvgArtifact(
      { uri: 'https://images.example.com/linked.svg' },
      {
        fetcher: async () => new Response(Buffer.from(svg, 'utf8'), svgResponse),
        renderPoster: async () => poster(10, 5, 'file:///cache/linked.png')
      }
    );

    expect(Buffer.from(String(artifact?.documentDataUri).split(',')[1] || '', 'base64')).toEqual(
      Buffer.from(svg, 'utf8')
    );
  });

  it('passes a namespace-qualified SVG to the native XML validator with its bytes intact', async () => {
    const svg =
      '\uFEFF<?xml version="1.0"?><s:svg xmlns:s="http://www.w3.org/2000/svg"><s:rect width="3" height="2"/></s:svg>';
    const renderPoster = vi.fn(async () => poster(3, 2, 'file:///cache/qualified.png'));
    const artifact = await recoverCompatibleSvgArtifact(
      { uri: 'https://images.example.com/qualified.svg' },
      { fetcher: async () => new Response(svg, svgResponse), renderPoster }
    );
    const encoded = Buffer.from(svg).toString('base64');
    expect(renderPoster).toHaveBeenCalledWith(encoded, expect.any(String), expect.any(Number), expect.any(AbortSignal));
    expect(artifact?.documentDataUri).toBe(`data:image/svg+xml;base64,${encoded}`);
  });

  it('single-flights poster rendering and reuses the cached artifact with managed request headers intact', async () => {
    const source = {
      headers: {
        'X-WZ-Forum-Media-Source': 'nodeseek',
        Referer: 'https://www.nodeseek.com/'
      },
      uri: 'https://images.example.com/cache.svg'
    };
    const fetcher = textFetcher(smallSvg, svgResponse);
    const renderPoster = vi.fn(async () => poster(10, 5, 'file:///cache/cache.png'));

    const [first, concurrent] = await Promise.all([
      recoverCompatibleSvgArtifact(source, { fetcher, renderPoster }),
      recoverCompatibleSvgArtifact(source, { fetcher, renderPoster })
    ]);
    const cached = await recoverCompatibleSvgArtifact(source, { fetcher, renderPoster });

    expect(concurrent).toBe(first);
    expect(cached).toBe(first);
    expectCalledOnce({ fetcher, renderPoster });
    expect(fetcher).toHaveBeenCalledWith(
      source.uri,
      expect.objectContaining({
        headers: expect.objectContaining({
          ...source.headers,
          Accept: 'image/svg+xml,image/*,*/*;q=0.8'
        }),
        signal: expect.any(AbortSignal)
      })
    );
  });

  it('keeps shared SVG work alive while another body consumer still owns it', async () => {
    const source = { uri: 'https://images.example.com/shared-body-consumers.svg' };
    const firstController = new AbortController();
    const secondController = new AbortController();
    const response = Promise.withResolvers<Response>();
    const fetcher = vi.fn<Fetcher>(() => response.promise);
    const renderPoster = vi.fn(async () => poster(10, 5, 'file:///cache/shared-body-consumers.png'));

    const recover = (signal: AbortSignal) => recoverCompatibleSvgArtifact(source, { fetcher, renderPoster, signal });
    const first = recover(firstController.signal);
    const second = recover(secondController.signal);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));

    firstController.abort();

    await expect(first).resolves.toBeNull();
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(false);
    response.resolve(new Response(smallSvg, svgResponse));
    await expect(second).resolves.toMatchObject({
      dimensions: { height: 5, width: 10 },
      requestIdentity: compatibleImageRequestIdentity(source)
    });
    expectCalledOnce({ fetcher, renderPoster });
  });

  it('aborts an abortable SVG fetch after its final body consumer releases', async () => {
    const controller = new AbortController();
    let workSignal: AbortSignal | undefined;
    const fetcher = vi.fn<Fetcher>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          workSignal = init?.signal || undefined;
          workSignal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
            once: true
          });
        })
    );
    const renderPoster = vi.fn(async () => poster(10, 5, 'file:///cache/canceled-body-consumer.png'));
    const recovery = recoverCompatibleSvgArtifact(
      { uri: 'https://images.example.com/canceled-body-consumer.svg' },
      { fetcher, renderPoster, signal: controller.signal }
    );
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));

    controller.abort();

    await expect(recovery).resolves.toBeNull();
    expect(workSignal?.aborted).toBe(true);
    await vi.waitFor(() => expect(renderPoster).not.toHaveBeenCalled());
  });

  it('never starts queued SVG work after its only body consumer releases', async () => {
    const posterResolvers: ((value: ReturnType<typeof poster>) => void)[] = [];
    const blockingRenderPoster = vi.fn(
      () => new Promise<ReturnType<typeof poster>>((resolve) => posterResolvers.push(resolve))
    );
    const fetcher = textFetcher(smallSvg, svgResponse);
    const first = recoverCompatibleSvgArtifact(
      { uri: 'https://images.example.com/queued-cancel-blocker-1.svg' },
      { fetcher, renderPoster: blockingRenderPoster }
    );
    const second = recoverCompatibleSvgArtifact(
      { uri: 'https://images.example.com/queued-cancel-blocker-2.svg' },
      { fetcher, renderPoster: blockingRenderPoster }
    );
    await vi.waitFor(() => expect(posterResolvers).toHaveLength(2));
    const queuedController = new AbortController();
    const queuedFetcher = textFetcher(smallSvg, svgResponse);
    const queuedRenderPoster = vi.fn(async () => poster(10, 5, 'file:///cache/queued-canceled.png'));
    const queued = recoverCompatibleSvgArtifact(
      { uri: 'https://images.example.com/queued-canceled.svg' },
      { fetcher: queuedFetcher, renderPoster: queuedRenderPoster, signal: queuedController.signal }
    );

    queuedController.abort();

    await expect(queued).resolves.toBeNull();
    posterResolvers.forEach((resolve, index) => resolve(poster(10, 5, `file:///cache/queue-blocker-${index}.png`)));
    await Promise.all([first, second]);
    expectNoCalls({ queuedFetcher, queuedRenderPoster });
  });

  it('rebuilds an evicted poster from the preserved SVG without another network request', async () => {
    const source = { uri: 'https://images.example.com/evicted-poster.svg' };
    const fetcher = textFetcher(complexSvg, svgResponse);
    const renderPoster = vi
      .fn()
      .mockResolvedValueOnce(poster(320, 180, 'file:///cache/evicted.png'))
      .mockResolvedValueOnce(poster(320, 180, 'file:///cache/evicted.png'));
    const original = await recoverCompatibleSvgArtifact(source, { fetcher, renderPoster });
    expect(original).not.toBeNull();

    const controller = new AbortController();
    const canceled = refreshCompatibleSvgPoster(original!, { renderPoster, signal: controller.signal });
    const shared = Promise.all([
      refreshCompatibleSvgPoster(original!, { renderPoster }),
      refreshCompatibleSvgPoster(original!, { renderPoster })
    ]);
    controller.abort();

    await expect(canceled).rejects.toThrow('SVG 海报重建已取消');
    const [first, concurrent] = await shared;
    expect(concurrent).toBe(first);
    expect(first.documentDataUri).toBe(original?.documentDataUri);
    expect(first.posterRevision).toBeGreaterThan(original?.posterRevision || 0);
    expect((first.posterSource as ImageURISourceWithCacheKey).cacheKey).not.toBe(
      (original?.posterSource as ImageURISourceWithCacheKey).cacheKey
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(renderPoster).toHaveBeenCalledTimes(2);
    expect(cachedCompatibleSvgArtifact(source)).toBe(first);
  });

  it.each([
    ['SMIL animate', '<svg><animate attributeName="opacity" from="0" to="1" /></svg>', true],
    ['SMIL animateTransform', '<svg><animateTransform attributeName="transform" type="rotate" /></svg>', true],
    ['SMIL animateMotion', '<svg><animateMotion path="M0,0 L1,1" /></svg>', true],
    ['SMIL set', '<svg><set attributeName="opacity" to="1" begin="1s" /></svg>', true],
    ['inline CSS animation', '<svg><rect style="animation: reveal 1s linear" /></svg>', true],
    [
      'CSS animation property',
      '<svg><style>@keyframes reveal { from { opacity: 0 } to { opacity: 1 } }.panel { animation-name: reveal; }</style></svg>',
      true
    ],
    ...['呼吸', '"pulse"', "'pulse'"].map(
      (name) =>
        [
          `CSS shorthand name ${name}`,
          `<svg><style>@keyframes ${name} {from{opacity:0}to{opacity:1}}rect{animation: ${name} 2s ease infinite}</style><rect width="80" height="80"/></svg>`,
          true
        ] as const
    ),
    [
      'quoted name at the end of an inline shorthand',
      '<svg><rect style=\'animation: 2s ease infinite "pulse"\' /></svg>',
      true
    ],
    ['quoted keyword used as a name', '<svg><style>.x{animation: "none" 1s infinite}</style></svg>', true],
    [
      'disabled inline shorthand before another attribute',
      '<svg><rect style="animation: 1s none" width="80"/></svg>',
      false
    ],
    ['plain markup', '<svg><rect width="1" height="1" /></svg>', false],
    ['disabled animation', '<svg><rect style="animation: none" /></svg>', false],
    ['disabled shorthand animation', '<svg><rect style="animation: 1s none" /></svg>', false],
    ['duration-only animation', '<svg><rect style="animation: 0s" /></svg>', false],
    ['disabled animation-name list', '<svg><style>.x { animation-name: none, none }</style></svg>', false],
    [
      'global animation-name resets',
      '<svg><style>.x { animation-name: initial }.y { animation-name: unset }</style></svg>',
      false
    ],
    [
      'unused keyframes',
      '<svg><style>@keyframes reveal { from { opacity: 0 } to { opacity: 1 } }</style></svg>',
      false
    ],
    [
      'commented animation',
      '<svg><!-- <animate attributeName="opacity" /> --><style>/* .x { animation: reveal 1s } */</style></svg>',
      false
    ]
  ] as const)('detects animation in SVGs with %s', async (label, svg, animated) => {
    const kind = animated ? 'animated' : 'static';
    const source = { uri: `https://images.example.com/${kind}-${encodeURIComponent(label)}.svg` };
    const artifact = await recoverCompatibleSvgArtifact(source, {
      fetcher: async () => new Response(svg, svgResponse),
      renderPoster: async () => poster(1, 1, `file:///cache/${kind}.png`)
    });
    expect(artifact?.animated).toBe(animated);
    expect(nativeSvgAnimationUri({ mediaType: 'image/svg+xml', svgAnimation: svg })).toBe(
      animated ? artifact?.documentDataUri : undefined
    );
  });

  it('keeps other image formats and oversized animation documents on the bitmap path', () => {
    expect(nativeSvgAnimationUri({ mediaType: 'image/webp', svgAnimation: '<svg><animate/></svg>' })).toBeUndefined();
    expect(
      nativeSvgAnimationUri({
        mediaType: 'image/svg+xml',
        svgAnimation: '<svg><animate/>' + '动'.repeat(350000) + '</svg>'
      })
    ).toBeUndefined();
  });

  it.each([
    ['no-dimensions', '<svg><rect width="10" height="5" /></svg>', 90, 45, 90, 45],
    ['one-dimension', '<svg width="100" viewBox="0 0 200 100"></svg>', 999, 999, 100, 50],
    ['root-comment', '<!-- <svg viewBox="0 0 1 100"> --><svg viewBox="0 0 2 1"></svg>', 500, 500, 2, 1],
    ['entity-dimensions', '<svg width="100" height="&#50;00" viewBox="0 0 1 1"></svg>', 100, 200, 100, 200]
  ] as const)(
    'uses native document dimensions and preserves poster size for %s',
    async (name, svg, pw, ph, width, height) => {
      const uri = 'file:///cache/' + name + '.png';
      const artifact = await recoverCompatibleSvgArtifact(
        { uri: 'https://images.example.com/' + name + '.svg' },
        {
          fetcher: async () => new Response(svg, svgResponse),
          renderPoster: async () => poster(pw, ph, uri, width, height)
        }
      );
      expect(artifact?.dimensions).toEqual({ width, height });
      expect(artifact?.posterSource).toMatchObject({ height: ph, uri, width: pw });
    }
  );

  async function expectRejectedSvg(uri: string, posterUri: string, fetcher: Fetcher) {
    const source = { uri };
    const renderPoster = vi.fn(async () => poster(1, 1, posterUri));
    await expect(recoverCompatibleSvgArtifact(source, { fetcher, renderPoster })).resolves.toBeNull();
    expect(renderPoster).not.toHaveBeenCalled();
    expect(cachedCompatibleSvgArtifact(source)).toBeNull();
  }

  it('rejects a non-SVG response without invoking the poster renderer', async () => {
    await expectRejectedSvg(
      'https://images.example.com/not-svg.png',
      'file:///cache/not-svg.png',
      async () => new Response('<svg></svg>', { headers: { 'content-type': 'image/png' } })
    );
  });

  it('keeps render-safe reads pure while recovery promotes the 32-entry LRU', async () => {
    const renderPoster = async (_svgBase64: string, cacheKey: string | null) =>
      poster(1, 1, `file:///cache/${cacheKey}.png`);
    const recover = (uri: string) =>
      recoverCompatibleSvgArtifact(
        { uri },
        {
          fetcher: async () => new Response('<svg></svg>', svgResponse),
          renderPoster
        }
      );
    for (let index = 0; index < 40; index += 1) {
      await recover(`https://images.example.com/lru-warmup-${index}.svg`);
    }
    const anchor = { uri: 'https://images.example.com/lru-anchor.svg' };
    await recover(anchor.uri);
    for (let index = 0; index < 31; index += 1) {
      await recover(`https://images.example.com/lru-filler-${index}.svg`);
    }
    expect(cachedCompatibleSvgArtifact(anchor)).not.toBeNull();

    await recover('https://images.example.com/lru-overflow.svg');

    expect(cachedCompatibleSvgArtifact(anchor)).toBeNull();
    expect(cachedCompatibleSvgArtifact({ uri: 'https://images.example.com/lru-filler-0.svg' })).not.toBeNull();

    const promotedAnchor = { uri: 'https://images.example.com/lru-promoted-anchor.svg' };
    await recover(promotedAnchor.uri);
    for (let index = 0; index < 31; index += 1) {
      await recover(`https://images.example.com/lru-promoted-filler-${index}.svg`);
    }
    await recover(promotedAnchor.uri);
    await recover('https://images.example.com/lru-promoted-overflow.svg');

    expect(cachedCompatibleSvgArtifact(promotedAnchor)).not.toBeNull();
    expect(cachedCompatibleSvgArtifact({ uri: 'https://images.example.com/lru-promoted-filler-0.svg' })).toBeNull();
  });

  it('bounds the complete recovery pipeline before downloads or base64 poster payloads accumulate', async () => {
    let activeFetches = 0;
    let maxActiveFetches = 0;
    const gate = new Promise<void>((resolve) => setTimeout(resolve, 25));
    const fetcher = vi.fn<Fetcher>(async () => {
      activeFetches += 1;
      maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
      await gate;
      activeFetches -= 1;
      return new Response('<svg width="1" height="1"></svg>', svgResponse);
    });
    const recoveries = Array.from({ length: 32 }, (_, index) =>
      recoverCompatibleSvgArtifact(
        {
          uri: `https://images.example.com/bounded-${index}.svg`
        },
        {
          fetcher,
          renderPoster: async () => poster(1, 1, `file:///cache/bounded-${index}.png`)
        }
      )
    );
    const overflow = recoverCompatibleSvgArtifact(
      { uri: 'https://images.example.com/bounded-overflow.svg' },
      {
        fetcher,
        renderPoster: async () => poster(1, 1, 'file:///cache/bounded-overflow.png')
      }
    ).then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    );

    const [artifacts, overflowResult] = await Promise.all([Promise.all(recoveries), overflow]);

    expect(artifacts.every(Boolean)).toBe(true);
    expect(maxActiveFetches).toBeLessThanOrEqual(2);
    expect(overflowResult).toEqual({ error: expect.objectContaining({ message: 'SVG 兼容队列已满' }) });
    expect(fetcher).toHaveBeenCalledTimes(32);
  });

  it('gives a late download only the recovery deadline that remains', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    const posterResolvers: ((value: ReturnType<typeof poster>) => void)[] = [];
    const recoveries: Promise<unknown>[] = [];
    let renderCalls = 0;
    let lateFetchStartedAt = -1;
    let settleLateFetch: ((response: Response) => void) | undefined;
    const renderPoster = vi.fn(() => {
      renderCalls += 1;
      if (renderCalls <= 2) {
        return new Promise<ReturnType<typeof poster>>((resolve) => posterResolvers.push(resolve));
      }
      return Promise.resolve(poster(1, 1, 'file:///cache/unexpected-late-poster.png'));
    });
    const fetcher = vi.fn<Fetcher>(async (input, init) => {
      if (String(input).includes('late-download')) {
        lateFetchStartedAt = Date.now();
        return await new Promise<Response>((resolve, reject) => {
          settleLateFetch = resolve;
          init?.signal?.addEventListener(
            'abort',
            () => {
              reject(new DOMException('aborted', 'AbortError'));
            },
            { once: true }
          );
        });
      }
      return new Response('<svg width="1" height="1"></svg>', svgResponse);
    });

    try {
      const first = recoverCompatibleSvgArtifact(
        { uri: 'https://images.example.com/deadline-first.svg' },
        {
          fetcher,
          renderPoster
        }
      );
      const second = recoverCompatibleSvgArtifact(
        { uri: 'https://images.example.com/deadline-second.svg' },
        {
          fetcher,
          renderPoster
        }
      );
      const late = recoverCompatibleSvgArtifact(
        { uri: 'https://images.example.com/late-download.svg' },
        {
          fetcher,
          renderPoster
        }
      );
      recoveries.push(first, second, late);
      const lateOutcome = late.then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      for (let attempt = 0; attempt < 20 && posterResolvers.length < 2; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      expect(posterResolvers).toHaveLength(2);

      now.mockReturnValue(29_990);
      posterResolvers[0](poster(1, 1, 'file:///cache/deadline-first.png'));
      await first;
      for (let attempt = 0; attempt < 20 && lateFetchStartedAt < 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }

      expect(lateFetchStartedAt).toBe(29_990);
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        lateOutcome,
        new Promise<{ watchdog: true }>((resolve) => {
          watchdog = setTimeout(() => resolve({ watchdog: true }), 200);
        })
      ]);
      if (watchdog) {
        clearTimeout(watchdog);
      }
      expect(outcome).toEqual({
        error: expect.objectContaining({ message: '请求超时，请稍后重试' })
      });

      posterResolvers[1](poster(1, 1, 'file:///cache/deadline-second.png'));
      await second;
    } finally {
      posterResolvers.forEach((resolve, index) => {
        resolve(poster(1, 1, `file:///cache/deadline-cleanup-${index}.png`));
      });
      for (let attempt = 0; attempt < 20 && !settleLateFetch; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      settleLateFetch?.(new Response('', { headers: { 'content-type': 'text/plain' } }));
      await Promise.allSettled(recoveries);
      now.mockRestore();
    }
  });

  it('refreshes an existing poster without shrinking a full artifact LRU', async () => {
    const recover = (uri: string) =>
      recoverCompatibleSvgArtifact(
        { uri },
        {
          fetcher: async () => new Response('<svg></svg>', svgResponse),
          renderPoster: async () => poster(1, 1, `file:///cache/${encodeURIComponent(uri)}.png`)
        }
      );
    for (let index = 0; index < 40; index += 1) {
      await recover(`https://images.example.com/refresh-warmup-${index}.svg`);
    }
    const oldest = { uri: 'https://images.example.com/refresh-oldest.svg' };
    const current = { uri: 'https://images.example.com/refresh-current.svg' };
    await recover(oldest.uri);
    for (let index = 0; index < 30; index += 1) {
      await recover(`https://images.example.com/refresh-filler-${index}.svg`);
    }
    const artifact = await recover(current.uri);

    await refreshCompatibleSvgPoster(artifact!, {
      renderPoster: async () => poster(1, 1, 'file:///cache/refreshed.png')
    });

    expect(cachedCompatibleSvgArtifact(oldest)).not.toBeNull();
  });

  it.each([
    [
      'advertised content length',
      new Response('', {
        headers: {
          'content-length': String(1024 * 1024 + 1),
          'content-type': 'image/svg+xml'
        }
      })
    ],
    ['actual response bytes', new Response(`<svg>${'x'.repeat(1024 * 1024)}</svg>`, svgResponse)]
  ])('rejects an SVG over the 1 MiB limit by %s', async (label, response) => {
    const uri = `https://images.example.com/oversize-${encodeURIComponent(label)}.svg`;
    await expectRejectedSvg(uri, 'file:///cache/oversize.png', async () => response.clone());
  });

  it('accepts an exact 1 MiB SVG without rewriting or rescanning its body', async () => {
    const svg = complexSvg.replace('</svg>', `${' '.repeat(1024 * 1024 - Buffer.byteLength(complexSvg))}</svg>`);
    const renderPoster = vi.fn(async () => poster(1, 1, 'file:///cache/max.svg.png'));

    const artifact = await recoverCompatibleSvgArtifact(
      { uri: 'https://images.example.com/max.svg' },
      {
        fetcher: async () => new Response(svg, svgResponse),
        renderPoster
      }
    );

    expect(Buffer.byteLength(svg)).toBe(1024 * 1024);
    expect(Buffer.from(String(artifact?.documentDataUri).split(',')[1] || '', 'base64').toString()).toBe(svg);
    expect(renderPoster).toHaveBeenCalledTimes(1);
  });

  it('cancels a stalled document body at the transport deadline while the enclosing render is still live', async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const render = new AbortController();
      const body = new ReadableStream<Uint8Array>({ cancel });
      const response = new Response(body, svgResponse);
      const read = svgPosterRenderer.fetchBoundedSvgDocument(
        'https://images.example.com/stalled.svg',
        {},
        500,
        render.signal,
        'image',
        async () => response
      );
      const result = expect(read).rejects.toMatchObject({ name: 'RequestTimeoutError' });
      await vi.advanceTimersByTimeAsync(499);
      expect(body.locked).toBe(true);
      expect(cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(render.signal.aborted).toBe(false);
      expect(cancel).toHaveBeenCalledOnce();
      expect(body.locked).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops a lengthless document at the byte budget and cancels the stream before rendering', async () => {
    const cancel = vi.fn();
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(1024 * 1024));
          controller.enqueue(new Uint8Array([1]));
        },
        cancel
      }),
      svgResponse
    );
    const renderPoster = vi.fn();
    const result = await recoverCompatibleSvgArtifact(
      { uri: 'https://images.example.com/oversize-stream.svg' },
      { fetcher: async () => response, renderPoster }
    );
    expect(result).toBeNull();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(renderPoster).not.toHaveBeenCalled();
  });

  it('rejects an oversized Blob before copying it into a JS ArrayBuffer', async () => {
    const close = vi.fn();
    const arrayBuffer = vi.fn(async () => new ArrayBuffer(0));
    const response = {
      blob: vi.fn(async () => ({ arrayBuffer, close, size: 1024 * 1024 + 1 })),
      headers: new Headers({ 'content-type': 'image/svg+xml' }),
      ok: true
    } as unknown as Response;

    await expect(
      recoverCompatibleSvgArtifact(
        { uri: 'https://images.example.com/oversize-blob.svg' },
        {
          fetcher: async () => response,
          renderPoster: vi.fn()
        }
      )
    ).resolves.toBeNull();

    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

type ImageURISourceWithCacheKey = { cacheKey?: string };

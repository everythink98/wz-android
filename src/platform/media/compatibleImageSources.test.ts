import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cachedCompatibleSvgArtifact,
  compatibleImageRequestIdentity,
  nativeSvgAnimationUri,
  recoverCompatibleSvgArtifact,
  refreshCompatibleSvgPoster
} from './compatibleImageSources';
import type { SvgPosterRenderResult, SvgRendererNativeModule } from './svgPosterRenderer';
import { expectCalledOnce } from '../../../tests/unit/checks';

const { fetchSvgDocument, renderPoster, cancelSvgRequest } = vi.hoisted(() => ({
  fetchSvgDocument: vi.fn<SvgRendererNativeModule['fetchSvgDocument']>(),
  renderPoster: vi.fn<SvgRendererNativeModule['renderPoster']>(),
  cancelSvgRequest: vi.fn<SvgRendererNativeModule['cancelSvgRequest']>()
}));
vi.mock('react-native', () => ({
  NativeModules: { SvgRendererModule: { fetchSvgDocument, renderPoster, cancelSvgRequest } }
}));

function document(svg: string, noStore = false) {
  return { base64: Buffer.from(svg).toString('base64'), noStore };
}

const smallSvg = '<svg width="10" height="5"></svg>';
const complexSvg = readFileSync('tests/fixtures/complex-svg-document.svg', 'utf8');

function poster(width: number, height: number, uri: string, documentWidth = width, documentHeight = height) {
  return { documentHeight, documentWidth, height, uri, width };
}

describe('compatible remote image sources', () => {
  beforeEach(() => {
    cancelSvgRequest.mockClear();
    fetchSvgDocument.mockReset().mockResolvedValue(document(smallSvg));
    renderPoster.mockReset().mockResolvedValue(poster(10, 5, 'file:///cache/cache.png'));
  });

  it.each([false, true])(
    'keeps a newer SVG acquisition when an old poster refreshes (no-store=%s)',
    async (noStore) => {
      const source = { uri: `https://images.example.com/changed-representation-${noStore}.svg` };
      const acquire = (uri: string, text: string, transient = false) => {
        fetchSvgDocument.mockResolvedValueOnce(document(`<svg><desc>${text}</desc></svg>`, transient));
        return recoverCompatibleSvgArtifact({ uri });
      };
      const old = await acquire(source.uri, 'old', noStore);
      if (!noStore) {
        for (let i = 0; i < 32; i++) await acquire(`https://images.example.com/displace-${i}.svg`, 'filler');
      }
      const current = await acquire(source.uri, 'current');
      if (!old || !current) throw new Error('Missing SVG fixture');
      expect(old.documentDataUri).not.toBe(current.documentDataUri);
      const [oldRefresh, currentRefresh] = await Promise.all([
        refreshCompatibleSvgPoster(old),
        refreshCompatibleSvgPoster(current)
      ]);
      expect(oldRefresh.documentDataUri).toBe(old.documentDataUri);
      expect(currentRefresh.documentDataUri).toBe(current.documentDataUri);
      await refreshCompatibleSvgPoster(old);
      expect(cachedCompatibleSvgArtifact(source)).toBe(currentRefresh);
    }
  );

  it('preserves the original complex SVG document while producing a poster artifact', async () => {
    const source = { uri: 'https://images.example.com/report.svg' };
    fetchSvgDocument.mockResolvedValue(document(complexSvg));
    renderPoster.mockResolvedValue(poster(640, 360, 'file:///cache/report.png', 320, 180));

    const artifact = await recoverCompatibleSvgArtifact(source);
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
      expect.any(String)
    );
    expect(cachedCompatibleSvgArtifact(source)).toEqual(artifact);
  });

  it('single-flights poster rendering and reuses the cached artifact with managed request headers intact', async () => {
    const source = {
      headers: {
        'X-WZ-Forum-Media-Source': 'nodeseek',
        Referer: 'https://www.nodeseek.com/'
      },
      uri: 'https://images.example.com/cache.svg'
    };
    const [first, concurrent] = await Promise.all([
      recoverCompatibleSvgArtifact(source),
      recoverCompatibleSvgArtifact(source)
    ]);
    const cached = await recoverCompatibleSvgArtifact(source);

    expect(first?.posterSource).toMatchObject({ height: 5, uri: 'file:///cache/cache.png', width: 10 });
    expect(concurrent).toEqual(first);
    expect(cached).toEqual(first);
    expectCalledOnce({ fetchSvgDocument, renderPoster });
    expect(fetchSvgDocument).toHaveBeenCalledWith(
      source.uri,
      { ...source.headers, Accept: 'image/svg+xml,image/*,*/*;q=0.8' },
      expect.any(Number),
      expect.any(String)
    );
  });

  it('keeps shared SVG work alive while another body consumer still owns it', async () => {
    const source = { uri: 'https://images.example.com/shared-body-consumers.svg' };
    const controller = new AbortController();
    const response = Promise.withResolvers<ReturnType<typeof document>>();
    fetchSvgDocument.mockReturnValue(response.promise);
    const first = recoverCompatibleSvgArtifact(source, { signal: controller.signal });
    const second = recoverCompatibleSvgArtifact(source);
    await vi.waitFor(() => expect(fetchSvgDocument).toHaveBeenCalledOnce());

    controller.abort();
    await expect(first).resolves.toBeNull();
    expect(cancelSvgRequest).not.toHaveBeenCalled();
    response.resolve(document(smallSvg));
    await expect(second).resolves.toMatchObject({
      dimensions: { height: 5, width: 10 },
      requestIdentity: compatibleImageRequestIdentity(source)
    });
    expectCalledOnce({ fetchSvgDocument, renderPoster });
  });

  it('never starts queued SVG work after its only body consumer releases', async () => {
    const gate = Promise.withResolvers<SvgPosterRenderResult>();
    renderPoster.mockReturnValue(gate.promise);
    const running = [1, 2].map((i) =>
      recoverCompatibleSvgArtifact({ uri: `https://images.example.com/queued-cancel-blocker-${i}.svg` })
    );
    await vi.waitFor(() => expect(renderPoster).toHaveBeenCalledTimes(2));
    const queuedController = new AbortController();
    const queued = recoverCompatibleSvgArtifact(
      { uri: 'https://images.example.com/queued-canceled.svg' },
      { signal: queuedController.signal }
    );
    queuedController.abort();
    await expect(queued).resolves.toBeNull();
    gate.resolve(poster(10, 5, 'file:///cache/queue-blocker.png'));
    await Promise.all(running);
    expect(fetchSvgDocument).toHaveBeenCalledTimes(2);
    expect(renderPoster).toHaveBeenCalledTimes(2);
  });

  it('rebuilds an evicted poster from the preserved SVG without another network request', async () => {
    const source = { uri: 'https://images.example.com/evicted-poster.svg' };
    fetchSvgDocument.mockResolvedValue(document(complexSvg));
    renderPoster
      .mockResolvedValueOnce(poster(320, 180, 'file:///cache/evicted.png'))
      .mockResolvedValueOnce(poster(320, 180, 'file:///cache/evicted.png', 640, 360));
    const original = await recoverCompatibleSvgArtifact(source);
    expect(original).not.toBeNull();

    const controller = new AbortController();
    const canceled = refreshCompatibleSvgPoster(original!, { signal: controller.signal });
    const shared = Promise.all([refreshCompatibleSvgPoster(original!), refreshCompatibleSvgPoster(original!)]);
    controller.abort();

    await expect(canceled).rejects.toThrow('SVG 海报重建已取消');
    const [first, concurrent] = await shared;
    expect(concurrent).toEqual(first);
    expect(first.documentDataUri).toBe(original?.documentDataUri);
    expect(first.dimensions).toEqual({ width: 640, height: 360 });
    expect(first.posterRevision).toBeGreaterThan(original?.posterRevision || 0);
    expect((first.posterSource as ImageURISourceWithCacheKey).cacheKey).not.toBe(
      (original?.posterSource as ImageURISourceWithCacheKey).cacheKey
    );
    expect(fetchSvgDocument).toHaveBeenCalledTimes(1);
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
    fetchSvgDocument.mockResolvedValue(document(svg));
    const artifact = await recoverCompatibleSvgArtifact(source);
    expect(artifact?.animated).toBe(animated);
    expect(nativeSvgAnimationUri({ mediaType: 'image/svg+xml', svgAnimation: svg })).toBe(
      animated ? artifact?.documentDataUri : undefined
    );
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
      fetchSvgDocument.mockResolvedValue(document(svg));
      renderPoster.mockResolvedValue(poster(pw, ph, uri, width, height));
      const artifact = await recoverCompatibleSvgArtifact({ uri: 'https://images.example.com/' + name + '.svg' });
      expect(artifact?.dimensions).toEqual({ width, height });
      expect(artifact?.posterSource).toMatchObject({ height: ph, uri, width: pw });
    }
  );

  it.each([null, document('x'.repeat(1024 * 1024 + 1))])(
    'does not render or cache an absent or oversized SVG (case %#)',
    async (result) => {
      const source = { uri: 'https://images.example.com/rejected.svg' };
      fetchSvgDocument.mockResolvedValue(result);
      await expect(recoverCompatibleSvgArtifact(source)).resolves.toBeNull();
      expect(renderPoster).not.toHaveBeenCalled();
      expect(cachedCompatibleSvgArtifact(source)).toBeNull();
    }
  );

  it('accepts an exact 1 MiB SVG without rewriting its body', async () => {
    const svg = complexSvg.replace('</svg>', `${' '.repeat(1024 * 1024 - Buffer.byteLength(complexSvg))}</svg>`);
    fetchSvgDocument.mockResolvedValue(document(svg));
    const artifact = await recoverCompatibleSvgArtifact({ uri: 'https://images.example.com/max.svg' });

    expect(Buffer.byteLength(svg)).toBe(1024 * 1024);
    expect(Buffer.from(String(artifact?.documentDataUri).split(',')[1] || '', 'base64').toString()).toBe(svg);
    expect(renderPoster).toHaveBeenCalledOnce();
  });

  it('bounds the complete recovery pipeline before downloads or base64 poster payloads accumulate', async () => {
    const gate = Promise.withResolvers<ReturnType<typeof document>>();
    fetchSvgDocument.mockReturnValue(gate.promise);
    const recoveries = Array.from({ length: 32 }, (_, index) =>
      recoverCompatibleSvgArtifact({ uri: `https://images.example.com/bounded-${index}.svg` })
    );
    await expect(
      recoverCompatibleSvgArtifact({ uri: 'https://images.example.com/bounded-overflow.svg' })
    ).rejects.toThrow('SVG 兼容队列已满');
    expect(fetchSvgDocument).toHaveBeenCalledTimes(2);
    gate.resolve(document(smallSvg));
    expect((await Promise.all(recoveries)).every(Boolean)).toBe(true);
    expect(fetchSvgDocument).toHaveBeenCalledTimes(32);
  });

  it('gives a late download only the recovery deadline that remains', async () => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<SvgPosterRenderResult>();
    const download = Promise.withResolvers<null>();
    renderPoster.mockReturnValue(gate.promise);
    fetchSvgDocument
      .mockResolvedValueOnce(document(smallSvg))
      .mockResolvedValueOnce(document(smallSvg))
      .mockReturnValueOnce(download.promise);
    const start = (name: string) =>
      recoverCompatibleSvgArtifact({ uri: `https://images.example.com/deadline-${name}.svg` });
    const running = [start('first'), start('second')];
    const late = start('late');
    try {
      await vi.advanceTimersByTimeAsync(29_990);
      expect(fetchSvgDocument).toHaveBeenCalledTimes(2);
      gate.resolve(poster(10, 5, 'file:///cache/deadline.png'));
      await Promise.all(running);
      const [, , remaining, id] = fetchSvgDocument.mock.calls[2];
      expect(remaining).toBe(10);
      await vi.advanceTimersByTimeAsync(9);
      expect(cancelSvgRequest).not.toHaveBeenCalled();
      const outcome = expect(late).rejects.toMatchObject({ name: 'RequestTimeoutError' });
      await vi.advanceTimersByTimeAsync(1);
      await outcome;
      expect(cancelSvgRequest.mock.calls).toEqual([[id]]);
      expect(renderPoster).toHaveBeenCalledTimes(2);
    } finally {
      gate.resolve(poster(10, 5, 'file:///cache/deadline.png'));
      download.resolve(null);
      await Promise.allSettled([...running, late]);
      vi.useRealTimers();
    }
  });
});

type ImageURISourceWithCacheKey = { cacheKey?: string };

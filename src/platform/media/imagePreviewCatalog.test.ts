import { describe, expect, it, vi } from 'vitest';

import {
  normalizeForumContentMediaNodes,
  selectImageOriginalSource,
  type ForumImagePreviewDescriptor
} from '@/domain/forum/forumContentMedia';
import { parseHtml } from '@/domain/forum/html';
import { diagnosticRef } from '@/platform/diagnostics/diagnosticPolicy';
import * as imageRequestSource from './imageRequestSource';
import {
  imagePreviewItemAt,
  imagePreviewListFromCatalog,
  isPreviewableImageUrl,
  prepareImagePreviewCatalog,
  projectImagePreviewCatalog,
  selectImageDisplaySource
} from './imagePreviewCatalog';

function catalog(
  descriptors: readonly ForumImagePreviewDescriptor[],
  contentWidth = 300,
  pixelRatio = 2,
  mediaContext?: Parameters<typeof projectImagePreviewCatalog>[1]
) {
  return projectImagePreviewCatalog(prepareImagePreviewCatalog(descriptors, contentWidth, pixelRatio), mediaContext);
}

describe('image preview catalog', () => {
  it('matches a tap to the same absolute original when a larger unresolvable relative candidate is present', () => {
    const source = 'https://img.invalid/thumb.jpg';
    const original = 'https://img.invalid/detail.jpg';
    const sourceSet = original + ' 500w, /unresolved.jpg 1000w';
    const tapped = selectImageOriginalSource({ src: source, srcset: sourceSet });
    const prepared = catalog([{ source, sourceSet }]);
    expect(tapped).toBe(original);
    expect(prepared.items.map((item) => item.originalUri)).toEqual([tapped]);
    expect(prepared.indexForUrl(source, undefined, tapped)).toBe(0);
  });
  it('keeps the archived original when a thumbnail also has a lower resolution lazy source', () => {
    const full = 'https://images.invalid/full.webp';
    const lazy = 'https://images.invalid/medium.webp';
    const thumb = 'https://images.invalid/thumb.webp';
    const root = parseHtml(
      `<img alt="原帖封面" src="${thumb}" data-original="${lazy}" data-forum-original-src="${full}">`
    );
    const preview = catalog(normalizeForumContentMediaNodes(root).previewImages);
    expect(preview.items).toEqual([{ displayUri: thumb, originalUri: full, alt: '原帖封面' }]);
    for (const url of [thumb, lazy, full]) expect(preview.indexForUrl(url)).toBe(0);
  });

  it('reuses only retained descriptors at the same display size and density', () => {
    const first = { source: 'https://images.invalid/first.webp' };
    const second = { source: 'https://images.invalid/second.webp' };
    const added = { source: 'https://images.invalid/added.webp' };
    const placeholder = { source: 'https://images.invalid/transparent.gif' };
    const original = prepareImagePreviewCatalog([first, second, placeholder], 300, 2);
    const extended = prepareImagePreviewCatalog([added, first, second, placeholder], 300, 2, original);
    expect(extended.entries[1]).toBe(original.entries[0]);
    expect(extended.entries[2]).toBe(original.entries[1]);
    expect(original.entries[2].entry).toBeNull();
    expect(extended.entries[3]).toBe(original.entries[2]);
    const resized = prepareImagePreviewCatalog([first, second], 700, 2, extended);
    expect(resized.entries[0]).not.toBe(original.entries[0]);
    const scaled = prepareImagePreviewCatalog([first, second], 300, 3, extended);
    expect(scaled.entries[0]).not.toBe(original.entries[0]);
    const reduced = prepareImagePreviewCatalog([first], 300, 2, extended);
    const restored = prepareImagePreviewCatalog([first, second], 300, 2, reduced);
    expect(restored.entries[0]).toBe(original.entries[0]);
    expect(restored.entries[1]).not.toBe(original.entries[1]);
  });

  it('reconciles duplicate reading origins without mutating reused preparation', () => {
    const source = 'https://images.invalid/shared.webp';
    const first = { source, readingOrigin: { topicId: '42', floor: 2 } };
    const second = { source, readingOrigin: { topicId: '42', floor: 3 } };
    const original = prepareImagePreviewCatalog([first], 300, 2);
    const extended = prepareImagePreviewCatalog([second, first], 300, 2, original);
    expect(projectImagePreviewCatalog(extended).items[0].readingOrigin).toBeUndefined();
    expect(projectImagePreviewCatalog(original).items[0].readingOrigin).toEqual(first.readingOrigin);
    const reduced = prepareImagePreviewCatalog([first], 300, 2, extended);
    expect(reduced.entries[0]).toBe(original.entries[0]);
    expect(projectImagePreviewCatalog(reduced).items[0].readingOrigin).toEqual(first.readingOrigin);
  });

  it('reuses prepared image aliases when registering a long topic for a new document', () => {
    const descriptors = Array.from({ length: 2_000 }, (_, index) => ({
      source: `https://cdn.example.com/${index}.jpg`,
      sourceSet: `https://cdn.example.com/${index}-640.jpg 640w, https://cdn.example.com/${index}-1280.jpg 1280w`
    }));
    const prepared = prepareImagePreviewCatalog(descriptors, 300, 2);
    const normalize = vi.spyOn(imageRequestSource, 'normalizeImagePreviewUrl');
    try {
      const catalog = projectImagePreviewCatalog(prepared, {
        contentSource: 'linuxdo',
        readLane: 'authenticated' as const,
        referrer: { documentUrl: 'https://linux.do/t/42' },
        sessionIdentity: 'linuxdo:1'
      });
      expect(normalize).toHaveBeenCalledTimes(0);
      for (const suffix of ['', '-640', '-1280']) {
        const preview = imagePreviewListFromCatalog(catalog, 'linuxdo', `https://cdn.example.com/1999${suffix}.jpg`);
        expect(preview.index).toBe(1_999);
        expect(preview.items[preview.index].originalUri).toBe('https://cdn.example.com/1999-1280.jpg');
      }
    } finally {
      normalize.mockRestore();
    }
  });

  it('keeps prepared placeholder-only descriptors out of the preview catalog', () => {
    const placeholder = 'https://cdn.example.com/transparent.gif';

    expect(catalog([{ source: placeholder }]).items).toEqual([]);
    expect(catalog([{ dataOriginal: placeholder, source: 'https://cdn.example.com/real.jpg' }]).items).toEqual([
      {
        displayUri: 'https://cdn.example.com/real.jpg',
        originalUri: 'https://cdn.example.com/real.jpg'
      }
    ]);
  });

  it.each(['origin', undefined] as const)('keeps a tap with %s policy separate from no-referrer', (policy) => {
    const source = 'https://i.imgur.com/shared.png';
    const referrer = { documentUrl: 'https://www.v2ex.com/t/1233346' };
    const mediaContext = {
      contentSource: 'v2ex',
      readLane: 'public' as const,
      referrer: { ...referrer },
      sessionIdentity: 'v2ex:7'
    } as const;
    const descriptor = { source, referrerPolicy: 'no-referrer' } as const;
    const result = catalog(
      policy ? [descriptor, { source, referrerPolicy: policy }] : [descriptor],
      300,
      2,
      mediaContext
    );
    const item = { displayUri: source, originalUri: source };
    const items = [{ ...item, referrerPolicy: 'no-referrer' }, policy ? { ...item, referrerPolicy: policy } : item];
    if (policy) expect(result.items).toEqual(items);
    const tapped = policy
      ? imagePreviewListFromCatalog(result, 'v2ex', source, undefined, undefined, policy)
      : imagePreviewListFromCatalog(result, 'v2ex', source);
    expect(tapped).toEqual({ contentSource: 'v2ex', index: 1, items, referrer });
  });

  function v2exContext(documentUrl = 'https://www.v2ex.com/t/42') {
    return {
      contentSource: 'v2ex',
      readLane: 'public' as const,
      referrer: { documentUrl },
      sessionIdentity: 'v2ex:1'
    } as const;
  }

  it('keeps two same-origin originals separate if only one may send a Referer after a redirect', () => {
    const source = 'https://www.v2ex.com/full.jpg';
    const context = v2exContext();
    const result = catalog([{ source }, { source, referrerPolicy: 'same-origin' }], 300, 2, context);
    expect(result.items).toHaveLength(2);
    expect(result.indexForUrl(source)).toBe(0);
    expect(result.indexForUrl(source, 'same-origin')).toBe(1);
  });

  it('compares the effective Referer of the requested original or its thumbnail', () => {
    const source = 'https://images.invalid/thumb.jpg';
    const originalSource = 'https://www.v2ex.com/full.jpg';
    const context = v2exContext();
    const first = { source, originalSource, referrerPolicy: 'strict-origin' } as const;
    const result = catalog([first], 300, 2, context);
    expect(result.indexForUrl(source)).toBe(0);
    expect(result.indexForUrl(source, undefined, originalSource)).toBeUndefined();
    expect(result.indexForUrl(source, 'strict-origin', originalSource)).toBe(0);
    // With origin, even the external thumbnail could send a Referer on an HTTPS to HTTP redirect.
    expect(result.indexForUrl(source, 'origin')).toBeUndefined();

    const mixed = catalog([first, { source, originalSource }], 300, 2, context);
    expect(mixed.items).toHaveLength(2);
    expect(mixed.indexForUrl(source, 'strict-origin')).toBe(1);
    expect(mixed.indexForUrl(source, 'strict-origin', originalSource)).toBe(0);
    expect(mixed.indexForUrl(source, undefined, originalSource)).toBe(1);
  });

  it.each(['https://cdn.invalid/a.jpg', 'https://cdn.invalid/b.jpg'])(
    'uses the tapped thumbnail policy for %s when two policies agree only on the original',
    (thumbnail) => {
      const documentUrl = 'https://forum.invalid/t/42?q=page';
      const mediaContext = v2exContext(documentUrl);
      const originalSource = 'http://original.invalid/full.jpg';
      const explicit = {
        source: 'https://cdn.invalid/a.jpg',
        originalSource,
        referrerPolicy: 'no-referrer-when-downgrade'
      } as const;
      const implicit = { source: thumbnail, originalSource };
      for (const descriptors of [
        [explicit, implicit],
        [implicit, explicit]
      ]) {
        const result = catalog(descriptors, 300, 2, mediaContext);
        expect(result.items).toHaveLength(1);
        for (const [source, policy, expected] of [
          [implicit.source, undefined, 'https://forum.invalid/'],
          [explicit.source, explicit.referrerPolicy, documentUrl]
        ] as const) {
          const preview = imagePreviewListFromCatalog(
            result,
            'v2ex',
            source,
            undefined,
            undefined,
            policy,
            originalSource
          );
          expect(preview.items).toBe(result.items);
          const item = imagePreviewItemAt(preview, preview.index);
          expect(item.displayUri).toBe(source);
          expect(item.originalUri).toBe(originalSource);
          const options = { mediaContext, referrerPolicy: item.referrerPolicy };
          expect(imageRequestSource.imageRequestHeadersForUrl(item.displayUri, options)?.Referer).toBe(expected);
          expect(imageRequestSource.imageRequestHeadersForUrl(item.originalUri, options)?.Referer).toBeUndefined();
        }
      }
    }
  );

  it('links the responsive body URL and lightbox original to one media diagnostic ref', () => {
    const displayUrl = 'https://cdn.example.com/diagnostic-display-640.webp';
    const originalUrl = 'https://cdn.example.com/diagnostic-original.png';
    const bodyRef = diagnosticRef('media', displayUrl);

    catalog([
      {
        lightboxOriginal: originalUrl,
        source: 'https://cdn.example.com/fallback.png',
        sourceSet: `${displayUrl} 640w, ${originalUrl} 1600w`
      }
    ]);

    expect(diagnosticRef('media', originalUrl)).toBe(bodyRef);
  });

  it('does not merge different lazy images through a shared placeholder alias', () => {
    const firstOriginal = 'https://cdn.example.com/lazy-original-one.png';
    const secondOriginal = 'https://cdn.example.com/lazy-original-two.png';
    const placeholder = 'https://cdn.example.com/transparent.gif';
    const result = catalog([
      { source: placeholder, dataOriginal: firstOriginal },
      { source: placeholder, dataOriginal: secondOriginal }
    ]);

    expect(result.items).toHaveLength(2);
    expect(result.indexForUrl(placeholder)).toBeUndefined();
    expect(diagnosticRef('media', firstOriginal)).not.toBe(diagnosticRef('media', secondOriginal));
  });

  const cdn = (name: string) => 'https://cdn.example.com/' + name;
  const widthCandidates = (prefix: string, widths: number[]) =>
    widths.map((w) => cdn(prefix + w + '.jpg') + ' ' + w + 'w').join(', ');

  it('keeps the responsive body image separate from the lightbox original', () => {
    const image = { source: cdn('optimized.png'), lightboxOriginal: cdn('original.png') };
    expect(catalog([image]).items).toEqual([{ displayUri: cdn('optimized.png'), originalUri: cdn('original.png') }]);
  });

  it('rejects an unsafe original and keeps the sharpest safe source', () => {
    expect(
      selectImageOriginalSource({
        'data-original': 'javascript:alert(1)',
        src: 'https://cdn.example.com/display.png',
        srcset: 'https://cdn.example.com/display-640.png 640w, https://cdn.example.com/display-1280.png 1280w'
      })
    ).toBe('https://cdn.example.com/display-1280.png');
  });

  it('resolves body candidates at content width and keeps explicit originals', () => {
    const result = catalog([
      {
        source: cdn('a-fallback.jpg'),
        dataOriginal: cdn('a-original.jpg'),
        sourceSet: widthCandidates('a-', [320, 640, 1280])
      },
      { source: cdn('b-fallback.jpg'), sourceSet: widthCandidates('b-', [360, 720, 1440]) }
    ]);
    expect(result.items).toEqual([
      { displayUri: cdn('a-640.jpg'), originalUri: cdn('a-original.jpg') },
      { displayUri: cdn('b-720.jpg'), originalUri: cdn('b-1440.jpg') }
    ]);
  });

  it('selects the smallest responsive candidate that covers the rendered pixel width', () => {
    const attributes = {
      src: 'https://cdn.example.com/fallback.jpg',
      srcset: widthCandidates('', [320, 640, 1280]),
      width: '1280',
      height: '720'
    };

    expect(selectImageDisplaySource(attributes, 300, 2)).toEqual({
      uri: 'https://cdn.example.com/640.jpg',
      candidateKind: 'srcset',
      displaySize: { width: 1280, height: 720 }
    });
    expect(selectImageDisplaySource(attributes, 800, 2)?.uri).toBe('https://cdn.example.com/1280.jpg');
  });

  it('preserves tied responsive sources and rejects an invalid trailing candidate', () => {
    const attributes = {
      src: 'https://cdn.example.com/fallback.jpg',
      srcset: [
        'https://cdn.example.com/large-first.jpg 1280w',
        'https://cdn.example.com/small-first.jpg 640w',
        'https://cdn.example.com/small-last.jpg 640w',
        'https://cdn.example.com/large-last.jpg 1280w'
      ].join(', ')
    };

    expect(selectImageDisplaySource(attributes, 300, 2)?.uri).toBe('https://cdn.example.com/small-first.jpg');
    expect(selectImageDisplaySource(attributes, 1500, 1)?.uri).toBe('https://cdn.example.com/large-last.jpg');
    expect(
      selectImageDisplaySource({ ...attributes, srcset: attributes.srcset.replaceAll('w', 'x') }, NaN, 700)?.uri
    ).toBe('https://cdn.example.com/large-first.jpg');
    for (const tail of [
      'https://cdn.example.com/mixed.jpg 2x',
      'https://cdn.example.com:99999/large.jpg 1600w',
      'javascript:alert(1) 1600w',
      'broken'
    ]) {
      expect(selectImageDisplaySource({ ...attributes, srcset: `${attributes.srcset}, ${tail}` }, 300, 2)).toEqual({
        uri: attributes.src,
        candidateKind: 'src'
      });
    }
  });

  it.each([
    ['caps width at 2048px', 1400, 2, widthCandidates('', [1024, 2048, 4096]), cdn('2048.jpg')],
    ['rounds density up', 300, 2.5, [1, 2, 3].map((x) => cdn(x + 'x.jpg') + ' ' + x + 'x').join(', '), cdn('3x.jpg')],
    ['rejects mixed descriptors', 300, 2, cdn('wide.jpg 1200w') + ', ' + cdn('retina.jpg 2x'), cdn('fallback.jpg')]
  ] as const)('%s', (_case, width, density, srcset, uri) => {
    const src = 'https://cdn.example.com/fallback.jpg';
    const selected = selectImageDisplaySource({ src, srcset }, width, density);
    if (uri === src) expect(selected).toEqual({ uri, candidateKind: 'src' });
    else expect(selected?.uri).toBe(uri);
  });

  it.each([
    ['thumb.jpg', 'https://cdn.example.com/thumb.jpg', 'src'],
    ['transparent.gif', 'https://cdn.example.com/lazy.jpg', 'data-src']
  ] as const)('uses lazy attributes only for a known placeholder (%s)', (file, uri, candidateKind) => {
    const selected = selectImageDisplaySource(
      {
        src: 'https://cdn.example.com/' + file,
        'data-src': 'https://cdn.example.com/lazy.jpg',
        'data-original': 'https://cdn.example.com/original.jpg'
      },
      300,
      2
    );
    expect(selected).toEqual({ uri, candidateKind });
  });

  it('refuses unsafe or relative tapped URLs as active preview requests', () => {
    const result = catalog([]);

    expect(imagePreviewListFromCatalog(result, 'linuxdo', 'javascript:x.png').items).toEqual([]);
    expect(imagePreviewListFromCatalog(result, 'linuxdo', '/api/image-proxy?id=1').items).toEqual([]);
  });

  it('recognizes direct image links and proxied image links only', () => {
    expect(isPreviewableImageUrl('https://cdn.example.com/a.webp?x=1')).toBe(true);
    expect(
      isPreviewableImageUrl('https://legacy.example.com/api/image-proxy?url=https%3A%2F%2Fcdn.example.com%2Fa')
    ).toBe(true);
    expect(isPreviewableImageUrl('https://linux.do/images/emoji/twitter/slight_smile.png?v=12')).toBe(false);
    expect(isPreviewableImageUrl('https://example.com/topic/1')).toBe(false);
  });

  it('builds a de-duplicated preview list and keeps tapped image position', () => {
    const result = imagePreviewListFromCatalog(
      catalog([
        { source: 'https://cdn.example.com/a.jpg' },
        { source: 'https://cdn.example.com/b.png' },
        { source: 'https://cdn.example.com/a.jpg' }
      ]),
      'linuxdo',
      'https://cdn.example.com/b.png'
    );

    expect(result).toEqual({
      contentSource: 'linuxdo',
      items: [
        { displayUri: 'https://cdn.example.com/a.jpg', originalUri: 'https://cdn.example.com/a.jpg' },
        { displayUri: 'https://cdn.example.com/b.png', originalUri: 'https://cdn.example.com/b.png' }
      ],
      index: 1
    });
  });

  it('reuses the tapped responsive body candidate as the preview placeholder', () => {
    const result = catalog(
      [
        {
          source: 'https://cdn.example.com/fallback.png',
          sourceSet: 'https://cdn.example.com/320.png 320w, https://cdn.example.com/640.png 640w',
          lightboxOriginal: 'https://cdn.example.com/original.png'
        }
      ],
      300,
      2
    );
    const preview = imagePreviewListFromCatalog(result, null, 'https://cdn.example.com/640.png', {
      width: 640,
      height: 360
    });

    expect(preview.items).toBe(result.items);
    expect(imagePreviewItemAt(preview, 0)).toEqual({
      displayUri: 'https://cdn.example.com/640.png',
      originalUri: 'https://cdn.example.com/original.png',
      displaySize: { width: 640, height: 360 }
    });
  });

  it('scopes a rendered poster to the tapped item and keeps the original and reading floor for subsequent opens', () => {
    const source = 'https://img.invalid/a.svg';
    const poster = 'file:///cache/posters/a.png';
    const readingOrigin = { topicId: '42', floor: 3 };
    const result = catalog([{ source, readingOrigin }, { source: 'https://img.invalid/b.svg' }]);
    const opened = imagePreviewListFromCatalog(result, 'linuxdo', source, undefined, poster);
    expect(imagePreviewItemAt(opened, 0)).toMatchObject({ displayUri: poster, originalUri: source, readingOrigin });
    expect(imagePreviewItemAt(opened, 1)).toBe(result.items[1]);
    const reopened = imagePreviewListFromCatalog(result, 'linuxdo', source, undefined, 'https://img.invalid/x.png');
    expect(imagePreviewItemAt(reopened, 0)).toMatchObject({ displayUri: source, originalUri: source, readingOrigin });
    expect(imagePreviewItemAt(opened, 0)?.displayUri).toBe(poster);
  });

  it('keeps generic tiny images previewable regardless of decoded size', () => {
    const descriptors = [
      { source: 'https://i.imgur.com/agAJ0Rd.png', width: '20', height: '20' },
      { source: 'https://i.imgur.com/2ejt2Q6.png', width: '2198', height: '912' }
    ];
    const result = catalog(descriptors);

    expect(result.items).toEqual([
      {
        displayUri: 'https://i.imgur.com/agAJ0Rd.png',
        originalUri: 'https://i.imgur.com/agAJ0Rd.png',
        displaySize: { width: 20, height: 20 }
      },
      {
        displayUri: 'https://i.imgur.com/2ejt2Q6.png',
        originalUri: 'https://i.imgur.com/2ejt2Q6.png',
        displaySize: { width: 2198, height: 912 }
      }
    ]);
  });

  it('keeps descriptor images previewable when their URLs have no file extension', () => {
    const url = 'https://www.nodeseek.com/api/attachments/123';
    const result = imagePreviewListFromCatalog(catalog([{ source: url }]), 'nodeseek', url);

    expect(result).toEqual({
      contentSource: 'nodeseek',
      items: [{ displayUri: url, originalUri: url }],
      index: 0
    });
  });
});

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
        referrer: { documentUrl: 'https://linux.do/t/42' },
        sessionIdentity: 'linuxdo:1'
      });
      expect(normalize).toHaveBeenCalledTimes(0);
      for (const suffix of ['', '-640', '-1280']) {
        const preview = imagePreviewListFromCatalog(catalog, `https://cdn.example.com/1999${suffix}.jpg`, 'linuxdo');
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

  it('separates one URL when its final Referer differs', () => {
    const imageUrl = 'https://i.imgur.com/shared.png';
    const referrer = { documentUrl: 'https://www.v2ex.com/t/1233346' } as const;
    const mediaContext = { contentSource: 'v2ex', referrer, sessionIdentity: 'v2ex:7' } as const;
    const result = catalog(
      [
        { source: imageUrl, referrerPolicy: 'no-referrer' },
        { source: imageUrl, referrerPolicy: 'origin' }
      ],
      300,
      2,
      mediaContext
    );

    expect(result.items).toEqual([
      { displayUri: imageUrl, originalUri: imageUrl, referrerPolicy: 'no-referrer' },
      { displayUri: imageUrl, originalUri: imageUrl, referrerPolicy: 'origin' }
    ]);
    expect(imagePreviewListFromCatalog(result, imageUrl, 'v2ex', undefined, 'origin')).toEqual({
      contentSource: 'v2ex',
      index: 1,
      items: result.items,
      referrer
    });
  });

  it('keeps two same-origin originals separate if only one may send a Referer after a redirect', () => {
    const source = 'https://www.v2ex.com/full.jpg';
    const context = {
      contentSource: 'v2ex',
      referrer: { documentUrl: 'https://www.v2ex.com/t/42' },
      sessionIdentity: 'v2ex:1'
    } as const;
    const result = catalog([{ source }, { source, referrerPolicy: 'same-origin' }], 300, 2, context);
    expect(result.items).toHaveLength(2);
    expect(result.indexForUrl(source)).toBe(0);
    expect(result.indexForUrl(source, 'same-origin')).toBe(1);
  });

  it('does not reuse an explicit policy when the tapped image uses the document policy', () => {
    const imageUrl = 'https://i.imgur.com/shared.png';
    const referrer = { documentUrl: 'https://www.v2ex.com/t/1233346' } as const;
    const mediaContext = { contentSource: 'v2ex', referrer, sessionIdentity: 'v2ex:7' } as const;
    const result = catalog([{ source: imageUrl, referrerPolicy: 'no-referrer' }], 300, 2, mediaContext);

    expect(imagePreviewListFromCatalog(result, imageUrl, 'v2ex')).toEqual({
      contentSource: 'v2ex',
      index: 1,
      items: [
        { displayUri: imageUrl, originalUri: imageUrl, referrerPolicy: 'no-referrer' },
        { displayUri: imageUrl, originalUri: imageUrl }
      ],
      referrer
    });
  });

  it('compares the effective Referer of the requested original or its thumbnail', () => {
    const source = 'https://images.invalid/thumb.jpg';
    const originalSource = 'https://www.v2ex.com/full.jpg';
    const context = {
      contentSource: 'v2ex',
      referrer: { documentUrl: 'https://www.v2ex.com/t/42' },
      sessionIdentity: 'v2ex:1'
    } as const;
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

  it('keeps the responsive body image separate from the lightbox original', () => {
    expect(
      catalog([
        {
          source: 'https://cdn.example.com/optimized.png',
          lightboxOriginal: 'https://cdn.example.com/original.png'
        }
      ]).items
    ).toEqual([
      {
        displayUri: 'https://cdn.example.com/optimized.png',
        originalUri: 'https://cdn.example.com/original.png'
      }
    ]);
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
    expect(
      catalog([
        {
          source: 'https://cdn.example.com/a-fallback.jpg',
          dataOriginal: 'https://cdn.example.com/a-original.jpg',
          sourceSet:
            'https://cdn.example.com/a-320.jpg 320w, https://cdn.example.com/a-640.jpg 640w, https://cdn.example.com/a-1280.jpg 1280w'
        },
        {
          source: 'https://cdn.example.com/b-fallback.jpg',
          sourceSet:
            'https://cdn.example.com/b-360.jpg 360w, https://cdn.example.com/b-720.jpg 720w, https://cdn.example.com/b-1440.jpg 1440w'
        }
      ]).items
    ).toEqual([
      {
        displayUri: 'https://cdn.example.com/a-640.jpg',
        originalUri: 'https://cdn.example.com/a-original.jpg'
      },
      {
        displayUri: 'https://cdn.example.com/b-720.jpg',
        originalUri: 'https://cdn.example.com/b-1440.jpg'
      }
    ]);
  });

  it('selects the smallest responsive candidate that covers the rendered pixel width', () => {
    const attributes = {
      src: 'https://cdn.example.com/fallback.jpg',
      srcset: [
        'https://cdn.example.com/320.jpg 320w',
        'https://cdn.example.com/640.jpg 640w',
        'https://cdn.example.com/1280.jpg 1280w'
      ].join(', '),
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

  it('caps a body candidate at 2048 physical pixels', () => {
    expect(
      selectImageDisplaySource(
        {
          src: 'https://cdn.example.com/fallback.jpg',
          srcset:
            'https://cdn.example.com/1024.jpg 1024w, https://cdn.example.com/2048.jpg 2048w, https://cdn.example.com/4096.jpg 4096w'
        },
        1_400,
        2
      )?.uri
    ).toBe('https://cdn.example.com/2048.jpg');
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

  it('selects density candidates and falls back from unreliable candidate sets', () => {
    expect(
      selectImageDisplaySource(
        {
          src: 'https://cdn.example.com/fallback.jpg',
          srcset:
            'https://cdn.example.com/1x.jpg 1x, https://cdn.example.com/2x.jpg 2x, https://cdn.example.com/3x.jpg 3x'
        },
        300,
        2.5
      )?.uri
    ).toBe('https://cdn.example.com/3x.jpg');
    expect(
      selectImageDisplaySource(
        {
          src: 'https://cdn.example.com/fallback.jpg',
          srcset: 'https://cdn.example.com/wide.jpg 1200w, https://cdn.example.com/retina.jpg 2x'
        },
        300,
        2
      )
    ).toEqual({ uri: 'https://cdn.example.com/fallback.jpg', candidateKind: 'src' });
  });

  it('uses lazy attributes only when src is absent or a known placeholder', () => {
    expect(
      selectImageDisplaySource(
        {
          src: 'https://cdn.example.com/thumb.jpg',
          'data-src': 'https://cdn.example.com/lazy.jpg',
          'data-original': 'https://cdn.example.com/original.jpg'
        },
        300,
        2
      )?.uri
    ).toBe('https://cdn.example.com/thumb.jpg');
    expect(
      selectImageDisplaySource(
        {
          src: 'https://cdn.example.com/transparent.gif',
          'data-src': 'https://cdn.example.com/lazy.jpg',
          'data-original': 'https://cdn.example.com/original.jpg'
        },
        300,
        2
      )
    ).toEqual({ uri: 'https://cdn.example.com/lazy.jpg', candidateKind: 'data-src' });
  });

  it('refuses unsafe or relative tapped URLs as active preview requests', () => {
    const result = catalog([]);

    expect(imagePreviewListFromCatalog(result, 'javascript:x.png', 'linuxdo').items).toEqual([]);
    expect(imagePreviewListFromCatalog(result, '/api/image-proxy?id=1', 'linuxdo').items).toEqual([]);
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
      'https://cdn.example.com/b.png',
      'linuxdo'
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
    const preview = imagePreviewListFromCatalog(result, 'https://cdn.example.com/640.png', null, {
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
    const result = imagePreviewListFromCatalog(catalog([{ source: url }]), url, 'nodeseek');

    expect(result).toEqual({
      contentSource: 'nodeseek',
      items: [{ displayUri: url, originalUri: url }],
      index: 0
    });
  });
});

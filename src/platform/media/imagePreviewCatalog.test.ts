import { describe, expect, it } from 'vitest';

import {
  forumImagePreviewDescriptorsFromHtmlFallback,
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
  it.each(['/unresolved.jpg', 'https://img.invalid:99999/large.jpg'])(
    'matches the tapped original in archived HTML with a larger invalid candidate %s',
    (invalid) => {
      const source = 'https://img.invalid/thumb.jpg';
      const original = 'https://img.invalid/detail.jpg';
      const sourceSet = original + ' 500w, ' + invalid + ' 1000w';
      const tapped = selectImageOriginalSource({ src: source, srcset: sourceSet });
      const html = `<img src="${source}" srcset="${sourceSet}">`;
      const prepared = catalog(forumImagePreviewDescriptorsFromHtmlFallback(html));
      expect(tapped).toBe(original);
      expect(prepared.items.map((item) => item.originalUri)).toEqual([tapped]);
      expect(prepared.indexForUrl(invalid)).toBeUndefined();
      expect(
        catalog(normalizeForumContentMediaNodes(parseHtml(html)).previewImages).indexForUrl(invalid)
      ).toBeUndefined();
      expect(prepared.indexForUrl(source, undefined, tapped)).toBe(0);
    }
  );

  it('reconciles duplicate reading origins without mutating reused preparation', () => {
    const source = 'https://images.invalid/shared.webp';
    const first = { source, readingOrigin: { topicId: '42', floor: 2 } };
    const second = { source, readingOrigin: { topicId: '42', floor: 3 } };
    const original = prepareImagePreviewCatalog([first], 300, 2);
    const extended = prepareImagePreviewCatalog([second, first], 300, 2, original);
    expect(projectImagePreviewCatalog(extended).items[0].readingOrigin).toBeUndefined();
    expect(projectImagePreviewCatalog(original).items[0].readingOrigin).toEqual(first.readingOrigin);
    const reduced = prepareImagePreviewCatalog([first], 300, 2, extended);
    expect(projectImagePreviewCatalog(reduced).items[0].readingOrigin).toEqual(first.readingOrigin);
  });

  it('reuses prepared image aliases when registering a long topic for a new document', () => {
    let sourceSetReads = 0;
    const descriptors = Array.from({ length: 2_000 }, (_, index) => ({
      source: `https://cdn.example.com/${index}.jpg`,
      get sourceSet() {
        sourceSetReads += 1;
        return `https://cdn.example.com/${index}-640.jpg 640w, https://cdn.example.com/${index}-1280.jpg 1280w`;
      }
    }));
    const prepared = prepareImagePreviewCatalog(descriptors, 300, 2);
    sourceSetReads = 0;
    const added = { source: 'https://cdn.example.com/added.jpg' };
    const extended = prepareImagePreviewCatalog([added, ...descriptors], 300, 2, prepared);
    const catalog = projectImagePreviewCatalog(extended, {
      contentSource: 'linuxdo',
      readLane: 'authenticated' as const,
      referrer: { documentUrl: 'https://linux.do/t/42' },
      sessionIdentity: 'linuxdo:1'
    });
    expect(sourceSetReads).toBeLessThan(descriptors.length);
    expect(catalog.items[0].displayUri).toBe(added.source);
    for (const suffix of ['', '-640', '-1280']) {
      const preview = imagePreviewListFromCatalog(catalog, 'linuxdo', `https://cdn.example.com/1999${suffix}.jpg`);
      expect(preview.index).toBe(2_000);
      expect(preview.items[preview.index].originalUri).toBe('https://cdn.example.com/1999-1280.jpg');
    }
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

  it.each([
    [cdn('transparent.gif') + ' 1x', cdn('fallback.jpg')],
    [cdn('transparent.gif') + ' 640w, ' + cdn('large.jpg') + ' 1200w', cdn('large.jpg')]
  ])('正文和消息跳过占位候选，并与预览使用同一张可用图片 %s', (srcset, expected) => {
    const src = cdn('fallback.jpg');
    const { previewImages } = normalizeForumContentMediaNodes(parseHtml(`<img src="${src}" srcset="${srcset}">`));
    expect(selectImageDisplaySource({ src, srcset }, 300, 2)?.uri).toBe(expected);
    expect(catalog(previewImages).items).toEqual([{ displayUri: expected, originalUri: expected }]);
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

  it.each([
    ['caps width at 2048px', 1400, 2, widthCandidates('', [1024, 2048, 4096]), cdn('2048.jpg')],
    ['rounds density up', 300, 2.5, [1, 2, 3].map((x) => cdn(x + 'x.jpg') + ' ' + x + 'x').join(', '), cdn('3x.jpg')]
  ] as const)('%s', (_case, width, density, srcset, uri) => {
    const src = 'https://cdn.example.com/fallback.jpg';
    const selected = selectImageDisplaySource({ src, srcset }, width, density);
    expect(selected?.uri).toBe(uri);
  });

  it('refuses unsafe or relative tapped URLs as active preview requests', () => {
    const result = catalog([]);

    expect(imagePreviewListFromCatalog(result, 'linuxdo', 'javascript:x.png').items).toEqual([]);
    expect(imagePreviewListFromCatalog(result, 'linuxdo', '/api/image-proxy?id=1').items).toEqual([]);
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

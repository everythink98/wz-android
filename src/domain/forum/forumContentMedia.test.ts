import { describe, expect, it } from 'vitest';
import { HTMLElement } from 'node-html-parser';

import { withHtmlWorkBudget } from '../../../tests/helpers/htmlWorkBudget';
import { htmlElementAttributes, parseHtml } from './html';
import {
  FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE,
  forumImagePreviewDescriptorFromAttributes,
  forumImagePreviewDescriptorsFromHtmlFallback,
  isBoundedInlineForumImage,
  normalizeForumContentMediaNodes,
  parseSrcsetCandidates,
  normalizeForumStickerMediaHtml
} from './forumContentMedia';
import { expectExcludes, expectIncludes } from '../../../tests/unit/checks';

function normalizeForumContentMediaHtml(html: string) {
  const root = parseHtml(html);
  normalizeForumContentMediaNodes(root);
  return root.toString();
}

describe('forum content media normalization', () => {
  it('keeps linked and formatted text around an extracted large sticker', () => {
    const root = parseHtml(
      normalizeForumContentMediaHtml(
        '<p>before <a href="/post"><strong>left <em>middle</em> <img class="sticker" src="https://img.example/big.png" width="100" alt="sticker"> right</strong></a> after</p>'
      )
    );
    expect(root.querySelectorAll('p')).toHaveLength(1);
    expect(root.querySelector('p')?.text).toBe('before left middle sticker right after');
    expect(root.querySelectorAll('p a[href="/post"] strong').map((node) => node.text.trim())).toEqual([
      'left middle',
      'sticker',
      'right'
    ]);
    expect(root.querySelector('forum-sticker-row forum-sticker')?.getAttribute('alt')).toBe('sticker');
  });

  it('keeps commas inside descriptors and strips only the final delimiters of a URL token', () => {
    const url = '/image/' + ','.repeat(8_192) + 'a';
    expect(parseSrcsetCandidates(`${url},,, /b\tf(1, 2), /c 3x, /d f(4, 5`)).toEqual([
      url,
      '/b f(1, 2)',
      '/c 3x',
      '/d f(4, 5'
    ]);
  });

  const bigSticker =
    '<img class="sticker" width="100" height="100" src="https://www.nodeseek.com/static/image/sticker/ac/01.png" alt="large">';
  const smallEmoji = '<img class="emoji" width="20" src="https://img.example/emoji/joy.png" alt="joy">';

  it('preserves inline image identity alongside a sticker and inside a quote title', () => {
    const html = `<p>alone ${smallEmoji}</p><p>${bigSticker} emoji ${smallEmoji}</p><aside class="quote" data-username="reader"><div class="title">named ${smallEmoji}</div></aside>`;
    const result = parseHtml(normalizeForumContentMediaHtml(html));
    expect(result.querySelectorAll('forum-inline-image[alt="joy"]')).toHaveLength(3);
    expect(result.querySelector('aside forum-inline-image')).toBeTruthy();
  });

  it('keeps the clickable sticker inside its link and following video outside the sticker row', () => {
    const input = `<p>before <a href="https://example.org/original"><em>${bigSticker}</em></a> after</p><p>${bigSticker}<video src="https://img.example/movie.mp4"></video></p>`;
    const result = parseHtml(normalizeForumContentMediaHtml(input));
    expect(result.querySelector('a[href="https://example.org/original"] em forum-sticker')).toBeTruthy();
    expect(result.querySelector('forum-sticker-row video')).toBeNull();
    expect(result.querySelector('video')?.parentNode).toBe(result);
  });

  it('normalizes wide sticker paragraphs without copying the siblings for each replacement', () => {
    const count = 512;
    const html =
      '<section>' +
      '<p><img class="sticker" src="https://www.nodeseek.com/static/image/sticker/1.png"></p>'.repeat(count) +
      '</section>';
    const root = parseHtml(html);
    withHtmlWorkBudget(count * 256, () => normalizeForumContentMediaNodes(root), root);
    expect(root.querySelectorAll('forum-sticker')).toHaveLength(count);
  });
  it('keeps deeply nested media in authored order and recomputes each image line', () => {
    const root = parseHtml(
      '<p>before<img src="https://img.invalid/first.jpg"><br>' +
        '<span>'.repeat(8192) +
        '<img src="https://img.invalid/deep.jpg">' +
        '</span>'.repeat(8192) +
        '<br><a class="lightbox" href="https://img.invalid/original.jpg"><img src="https://img.invalid/thumb.jpg"></a>' +
        '<br><img src="https://img.invalid/last.jpg"></p>'
    );
    const pending = [...root.childNodes].reverse();
    const images: HTMLElement[] = [];
    while (pending.length) {
      const node = pending.pop()!;
      if (node instanceof HTMLElement && node.rawTagName === 'img') images.push(node);
      for (let index = node.childNodes.length - 1; index >= 0; index--) pending.push(node.childNodes[index]!);
    }

    const result = normalizeForumContentMediaNodes(root);

    expect(result.previewImages.map((image) => image.source)).toEqual([
      'https://img.invalid/first.jpg',
      'https://img.invalid/deep.jpg',
      'https://img.invalid/thumb.jpg',
      'https://img.invalid/last.jpg'
    ]);
    expect(result.previewImages[2]?.lightboxOriginal).toBe('https://img.invalid/original.jpg');
    expect(images.map((image) => image.rawTagName)).toEqual(['forum-inline-image', 'img', 'img', 'img']);
    expect(images.map((image) => image.getAttribute('data-forum-flow-image-context'))).toEqual([
      undefined,
      'standalone',
      undefined,
      'standalone'
    ]);
  });

  it('scans nested image containers with linear work while preserving their authored anchors', () => {
    const normalizeNested = (count: number) => {
      const root = parseHtml(
        Array.from(
          { length: count },
          (_, index) => `<div><img src="https://img.invalid/${index}.jpg"><div>text ${index}</div>`
        ).join('') + '</div>'.repeat(count)
      );
      let tagReads = 0;
      for (const node of root.querySelectorAll('*')) {
        let tagName = node.rawTagName;
        Object.defineProperty(node, 'rawTagName', {
          configurable: true,
          get() {
            tagReads++;
            return tagName;
          },
          set(value: string) {
            tagName = value;
          }
        });
      }
      const result = normalizeForumContentMediaNodes(root);
      const work = tagReads;
      expect(result.previewImages.map((image) => image.source)).toEqual(
        Array.from({ length: count }, (_, index) => `https://img.invalid/${index}.jpg`)
      );
      const images = root.querySelectorAll('img');
      expect(images).toHaveLength(count);
      expect(images.every((image) => image.getAttribute('data-forum-flow-image-context') === 'standalone')).toBe(true);
      expect(root.textContent).toBe(Array.from({ length: count }, (_, index) => `text ${index}`).join(''));
      return work;
    };
    expect(normalizeNested(60)).toBeLessThanOrEqual(normalizeNested(30) * 2.5);
  });

  it('upgrades private-message stickers without taking over ordinary Markdown images', () => {
    const html =
      '<p><strong>私信正文</strong> <img class="sticker" src="https://www.nodeseek.com/static/image/sticker/ac/04.png" alt="ac04"> <img src="https://example.com/ordinary.png" alt="ordinary"></p>';
    const result = normalizeForumStickerMediaHtml(html);

    expect(result).toContain('<strong>私信正文</strong>');
    expect(result).toContain('<forum-sticker class="sticker"');
    expect(result).toContain('src="https://www.nodeseek.com/static/image/sticker/ac/04.png"');
    expect(result).toContain('<img src="https://example.com/ordinary.png" alt="ordinary">');
    expect(result).not.toContain('<forum-inline-image');
  });

  it('keeps ordinary images at their authored inline anchors', () => {
    const mixed = '<p>hello 😟<img alt="image" src="https://cdn.example.com/sticker.png"></p>';
    const afterBreak = '<p>hello 😟<br><img alt="image" src="https://cdn.example.com/broken.png"></p>';
    const standalone = '<p><img alt="image" src="https://cdn.example.com/photo.jpg"></p>';
    const adjacent =
      '<p><img alt="first" src="https://cdn.example.com/first.jpg"><img alt="second" src="https://cdn.example.com/second.jpg"></p>';
    const withCustomMedia =
      '<p><img alt="photo" src="https://cdn.example.com/photo-with-sticker.jpg"><forum-sticker src="https://cdn.example.com/sticker.webp"></forum-sticker></p>';
    const besideExplicitFigure =
      '<img alt="root" src="https://cdn.example.com/root.jpg"><figure><img alt="figure" src="https://cdn.example.com/figure.jpg"></figure>';

    const mixedImage = parseHtml(normalizeForumContentMediaHtml(mixed)).querySelector('forum-inline-image');
    const afterBreakImage = parseHtml(normalizeForumContentMediaHtml(afterBreak)).querySelector('img');
    const standaloneImage = parseHtml(normalizeForumContentMediaHtml(standalone)).querySelector('img');
    const adjacentImages = parseHtml(normalizeForumContentMediaHtml(adjacent)).querySelectorAll('forum-inline-image');
    const customMediaImage = parseHtml(normalizeForumContentMediaHtml(withCustomMedia)).querySelector(
      'forum-inline-image'
    );
    const explicitRoot = parseHtml(normalizeForumContentMediaHtml(besideExplicitFigure));
    const figureImage = explicitRoot.querySelector('figure img');

    expect(mixedImage?.getAttribute('src')).toBe('https://cdn.example.com/sticker.png');
    expect(mixedImage?.getAttribute('data-forum-flow-image-context')).toBeUndefined();
    expect(afterBreakImage?.getAttribute('data-forum-flow-image-context')).toBe('standalone');
    expect(standaloneImage?.getAttribute('data-forum-flow-image-context')).toBe('standalone');
    expect(adjacentImages).toHaveLength(2);
    expect(adjacentImages.every((image) => !image.getAttribute('data-forum-flow-image-context'))).toBe(true);
    expect(customMediaImage?.getAttribute('src')).toBe('https://cdn.example.com/photo-with-sticker.jpg');
    expect(customMediaImage?.getAttribute('data-forum-flow-image-context')).toBeUndefined();
    expect(explicitRoot.querySelectorAll('img')[0]?.getAttribute('data-forum-flow-image-context')).toBe('standalone');
    expect(figureImage?.getAttribute('src')).toBe('https://cdn.example.com/figure.jpg');
    expect(figureImage?.getAttribute('data-forum-flow-image-context')).toBeUndefined();
  });

  it.each(['alt', 'title'] as const)(
    'keeps decoded image %s fallback labels as text instead of reparsing them as nodes',
    (attribute) => {
      const result = normalizeForumContentMediaHtml(
        `<p>prefix <img src="https://cdn.example.com/photo.jpg" ${attribute}="&lt;img src=x onerror=boom&gt;"></p>`
      );

      expect(result.match(/<forum-inline-image/g)).toHaveLength(1);
      expect(result).toContain('&lt;img src=x onerror=boom&gt;');
      expect(result).not.toContain('<img src=x');
    }
  );

  it('requires a trusted marker for bounded inline images', () => {
    expect(isBoundedInlineForumImage({ src: 'https://cdn.example.com/face/photo.jpg' })).toBe(false);
    expect(
      isBoundedInlineForumImage({
        [FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE]: 'true',
        src: 'https://yaohuo.me/bbs/face/face.gif'
      })
    ).toBe(true);
  });

  it('renders forum emoji in mixed paragraphs through the inline image path', () => {
    const html =
      '<p>hello <img class="emoji" src="https://cdn.ldstatic.com/images/emoji/twemoji/joy.png?v=15" alt=":joy:" title=":joy:" width="20" height="20"></p>';

    expect(normalizeForumContentMediaHtml(html)).toContain('<forum-inline-image class="emoji"');
    expect(normalizeForumContentMediaHtml(html)).not.toContain('<img class="emoji"');
  });

  it.each([
    [
      'V2EX',
      '<p><img src="https://www.v2ex.com/static/img/emoji/smile.png" alt=":smile:" width="20" height="20"></p>',
      '<forum-inline-image'
    ],
    [
      'linux.do',
      '<p><img class="emoji" src="https://linux.do/images/emoji/twemoji/grinning_face.png" alt=":grinning_face:" width="20" height="20"></p>',
      '<forum-inline-image class="emoji"'
    ]
  ])('renders a standalone %s emoji inline', (_site, html, tag) => {
    const result = normalizeForumContentMediaHtml(html);
    expect(result).toContain(tag);
    expectExcludes(result, '<forum-sticker-row>', '<img');
  });

  it('keeps linux.do topic and reply emoji on the inline image path', () => {
    const html =
      '<p>哈喽，各位<img src="https://linux.do/images/emoji/twitter/waving_hand.png?v=15" title=":waving_hand:" class="emoji" alt=":waving_hand:" width="20" height="20"></p>';
    const result = normalizeForumContentMediaHtml(html);

    expect(result).toContain('<forum-inline-image src="https://linux.do/images/emoji/twitter/waving_hand.png?v=15"');
    expect(result).toContain('class="emoji"');
    expect(result).not.toContain('<img');
  });

  it.each(['红包可能不一样 ', ''])('keeps Yaohuo faces inline after %j', (prefix) => {
    const result = normalizeForumContentMediaHtml(
      `<p>${prefix}<img data-forum-bounded-inline-image="true" src="https://yaohuo.me/bbs/face/淡定.gif" class="ubbimg" alt="淡定"></p>`
    );
    expect(result).toContain('<forum-inline-image data-forum-bounded-inline-image="true"');
    expect(result).toContain('src="https://yaohuo.me/bbs/face/淡定.gif" class="ubbimg"');
    expectExcludes(result, '<forum-sticker-row>', '<img');
  });

  it('keeps small text-mixed NodeSeek stickers inline', () => {
    const html =
      '<p>文字 <img class="sticker" width="30" height="26" src="https://www.nodeseek.com/static/image/sticker/ac/01.png" loading="lazy" alt="ac01"></p>';
    const result = normalizeForumContentMediaHtml(html);

    expect(result).not.toContain('<forum-sticker-row>');
    expect(result).toContain('<p>文字 <forum-inline-image class="sticker" width="30" height="26"');
  });

  it('keeps small no-dimension NodeSeek xhj stickers inline with surrounding text', () => {
    const html =
      '<p>应该可以类比成公交车和出租车 <img class="sticker" src="https://www.nodeseek.com/static/image/sticker/xhj/001.png" alt="xhj001"><br>公交车便宜，但是路程不是直达，会绕路</p>';
    const result = normalizeForumContentMediaHtml(html);

    expect(result).toContain('<p>应该可以类比成公交车和出租车 <forum-inline-image class="sticker"');
    expect(result).toContain('</forum-inline-image><br>');
    expect(result).toContain('src="https://www.nodeseek.com/static/image/sticker/xhj/001.png"');
    const paragraphs = parseHtml(result).querySelectorAll('p');
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0].childNodes.at(-1)?.text).toBe('公交车便宜，但是路程不是直达，会绕路');
    expect(result).not.toContain('<forum-sticker-row>');
  });

  it.each([
    [2, '正文'],
    [3, '借楼同收！ 我+99']
  ] as const)('keeps %i NodeSeek stickers on one natural wrapping row after %s', (count, text) => {
    const images = Array.from(
      { length: count },
      (_, i) =>
        `<img class="sticker" src="https://www.nodeseek.com/static/image/sticker/ac/0${i + 1}.png" alt="ac0${i + 1}">`
    );
    const result = normalizeForumContentMediaHtml(`<p>${text}<br>${images.join(' ')}</p>`);
    const root = parseHtml(result);
    expect(root.querySelector('p')?.firstChild?.text).toBe(text);
    expect(root.querySelectorAll('p forum-sticker-row')).toHaveLength(1);
    expect(root.querySelectorAll('forum-sticker-row forum-sticker.sticker')).toHaveLength(count);
  });

  it('keeps video-sticker policy when a small inline fallback becomes an image sticker', () => {
    const result = normalizeForumContentMediaHtml(
      '<p>text <forum-video-sticker class="sticker" src="https://www.nodeseek.com/static/image/sticker/emoji/00.webm" data-fallback-src="https://www.nodeseek.com/static/image/sticker/emoji/00.png" width="50" height="50" referrerpolicy="no-referrer"></forum-video-sticker></p>'
    );

    expect(result).toContain('<forum-inline-image src="https://www.nodeseek.com/static/image/sticker/emoji/00.png"');
    expect(result).toContain('referrerpolicy="no-referrer"');
  });
  it('does not turn lightbox gallery images into inline emoji-sized images', () => {
    const html =
      '<p><div class="lightbox-wrapper"><a class="lightbox" href="https://cdn.example.com/original.png"><img alt="image" src="https://cdn.example.com/optimized.png" width="689" height="411"></a></div><br>text <img class="emoji" src="https://cdn.ldstatic.com/images/emoji/twemoji/joy.png?v=15" alt=":joy:" title=":joy:" width="20" height="20"></p>';
    const result = normalizeForumContentMediaHtml(html);

    expect(result).toContain(
      '<img alt="image" src="https://cdn.example.com/optimized.png" width="689" height="411" data-forum-original-src="https://cdn.example.com/original.png">'
    );
    expect(result).not.toContain('<img alt="image" src="https://cdn.example.com/original.png"');
    expect(result).toContain('<forum-inline-image class="emoji"');
  });

  it.each([
    [
      'metadata',
      'alice',
      '<aside class="quote" data-username="alice"><div class="title"><div class="quote-controls"></div><div class="quote-title__text-content"><a href="https://linux.do/t/topic/1">Quoted topic</a></div></div><blockquote><p>quoted text</p></blockquote></aside>'
    ],
    [
      'avatar URL',
      'haleclipse',
      '<aside class="quote" data-post="913" data-topic="1957183"><div class="title"><div class="quote-controls"></div><img alt="" width="24" height="24" src="https://cdn.ldstatic.com/user_avatar/linux.do/haleclipse/48/1130851_2.png" class="avatar"><div class="quote-title__text-content"><a href="https://linux.do/t/topic/1957183/913">Cursor++ 轻指南 v0.0.10</a></div></div><blockquote><p>quoted text</p></blockquote></aside>'
    ]
  ])('uses the linux.do quote %s for the username', (_source, name, html) => {
    expectIncludes(
      normalizeForumContentMediaHtml(html),
      '<strong class="quote-title__username">' + name + '</strong>',
      '<span class="quote-title__separator"> · </span>'
    );
  });

  it('upgrades a placeholder to the safe lazy body source', () => {
    const result = normalizeForumContentMediaHtml(
      '<img src="https://cdn.example.com/transparent.gif" data-src="https://cdn.example.com/lazy.jpg" data-original="https://cdn.example.com/original.jpg">'
    );

    const image = parseHtml(result).querySelector('img');
    expect(image?.getAttribute('src')).toBe('https://cdn.example.com/lazy.jpg');
    expect(image?.getAttribute('data-forum-display-candidate-kind')).toBe('data-src');
  });

  it('keeps xhj stickers identified by their alt text inline with the preceding text', () => {
    const result = normalizeForumContentMediaHtml(
      '<p>前两天刚买的bugnet，买早了<img alt="xhj032" src="https://cdn.example.com/xhj032.png"></p>'
    );

    expect(result).toContain('<p>前两天刚买的bugnet，买早了<forum-inline-image alt="xhj032"');
    expect(result).not.toContain('<img alt="xhj032"');
  });

  it('routes forum avatar images in quote headers through the inline image path', () => {
    const avatar = 'https://cdn.ldstatic.com/user_avatar/linux.do/alice/48/1.png';
    const result = normalizeForumContentMediaHtml(
      `<aside class="quote"><div class="title"><div class="quote-controls"></div><img alt="" width="24" height="24" src="${avatar}" class="avatar"><div class="quote-title__text-content"><a href="https://linux.do/t/topic/1">Quoted topic</a></div></div><blockquote><p>quoted text</p></blockquote></aside><p><img src="https://cdn.example.com/photo.jpg"></p>`
    );

    expect(result).toContain(`<forum-inline-image alt="" width="24" height="24" src="${avatar}" class="avatar">`);
    expect(result).toContain('<span class="quote-title__text-content">');
    expect(result).not.toContain(`<img alt="" width="24" height="24" src="${avatar}" class="avatar">`);
  });

  it('decodes media attributes once without double-decoding parsed DOM attributes, upgraded lazy URLs, stickers, or fallback tags', () => {
    const html =
      '<p><img src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=" ' +
      'data-src="https://cdn.example.com/lazy.png?label=&amp;copy;" ' +
      'data-original="https://cdn.example.com/full.png?label=&amp;copy;" ' +
      'alt="&amp;copy; &#128; &#0; &#x1F600 &Lt; &Gt; &unknownref;"></p>' +
      '<p><img src="https://cdn.example.com/query.png?a=1&copy=2&reg=3" alt="&amp;copy;"></p>';
    const root = parseHtml(html);
    const { previewImages } = normalizeForumContentMediaNodes(root);

    expect(previewImages).toEqual([
      expect.objectContaining({
        source: 'https://cdn.example.com/lazy.png?label=&copy;',
        dataSource: 'https://cdn.example.com/lazy.png?label=&copy;',
        dataOriginal: 'https://cdn.example.com/full.png?label=&copy;',
        originalSource: 'https://cdn.example.com/full.png?label=&copy;',
        alt: '&copy; € \uFFFD 😀 ≪ ≫ &unknownref;'
      }),
      expect.objectContaining({
        source: 'https://cdn.example.com/query.png?a=1&copy=2&reg=3',
        alt: '&copy;'
      })
    ]);

    const reparsed = parseHtml(root.toString());
    const reparsedImages = reparsed.querySelectorAll('img');
    expect(reparsedImages[0]?.getAttribute('src')).toBe('https://cdn.example.com/lazy.png?label=&copy;');
    expect(reparsedImages[0]?.getAttribute('data-forum-original-src')).toBe(
      'https://cdn.example.com/full.png?label=&copy;'
    );

    const stickerHtml = normalizeForumStickerMediaHtml(
      '<p><img class="sticker" src="https://www.nodeseek.com/static/image/sticker/ac/01.png?label=&amp;copy;" alt="&amp;copy;"></p>'
    );
    const sticker = parseHtml(stickerHtml).querySelector('forum-sticker');
    expect(sticker?.getAttribute('src')).toBe('https://www.nodeseek.com/static/image/sticker/ac/01.png?label=&copy;');
    expect(sticker?.getAttribute('alt')).toBe('&copy;');
    expect(sticker?.textContent).toBe('&copy;');

    const fallback = forumImagePreviewDescriptorsFromHtmlFallback(
      '<p><img [foo]="1" title="1 > 0" src="https://cdn.example.com/fb.png?label=&amp;copy;" alt="&amp;copy; &#128; &#0; &#x1F600 &Lt; &Gt; &unknownref;"></p>'
    );
    expect(fallback).toEqual([
      expect.objectContaining({
        source: 'https://cdn.example.com/fb.png?label=&copy;',
        alt: '&copy; € \uFFFD 😀 ≪ ≫ &unknownref;'
      })
    ]);

    const attributes = {
      src: 'https://cdn.example.com/already-decoded.png?label=&copy;',
      alt: '&copy; &amp;copy;'
    };
    expect(forumImagePreviewDescriptorFromAttributes(htmlElementAttributes({ attributes }))).toMatchObject({
      source: attributes.src,
      alt: attributes.alt
    });
  });
});

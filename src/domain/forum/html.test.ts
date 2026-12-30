import { describe, expect, it, vi } from 'vitest';
import * as htmlParser from 'node-html-parser';
import { HTMLElement } from 'node-html-parser';
import { withHtmlDecodedInputBudget, withHtmlWorkBudget } from '../../../tests/helpers/htmlWorkBudget';

import {
  createClosestElementLookup,
  createForumTextIndex,
  decodeHtmlAttribute,
  decodeHtmlEntities,
  elementText,
  escapeQuotedHtmlTagDelimiters,
  forumElementReplacementNodes,
  forumNodeText,
  hasRenderableHtmlContent,
  parseForumContentHtml,
  parseHtml,
  textContentFromHtml,
  transformForumElements,
  textExcerpt,
  sortTopicsByTime,
  sortTopicsByCreatedAt,
  toIsoString,
  type ForumTextSegment
} from './html';
import { compiledForumContent } from '../../../tests/helpers/forumContent';

vi.mock(import('node-html-parser'), async (importOriginal) => ({ ...(await importOriginal()) }));

it('reads source pages with mixed-case block closers while keeping textarea text and original source ranges', () => {
  const input = '<NOSCRIPT>等待</noscript ><PRE>代码</pre ><TEXTAREA><B>源码</B> &amp;lt;</textarea ><P>正文</p >';
  const root = parseHtml(input);
  expect(root.querySelector('noscript')?.rawText).toBe('等待');
  expect(root.querySelector('pre')?.rawText).toBe('代码');
  expect(root.querySelector('textarea')?.rawText).toBe('<B>源码</B> &amp;lt;');
  const paragraph = root.querySelector('p');
  expect(paragraph?.text).toBe('正文');
  expect(input.slice(...paragraph!.range)).toBe('<P>正文</p >');
});

function materializeText(segments: ForumTextSegment[]) {
  return segments.map((segment) => segment.tape.text.slice(segment.start, segment.end)).join('');
}

describe('scoped HTML queries', () => {
  it('finds the nearest matching element in either query order and respects detached roots', () => {
    const root = parseHtml(
      '<aside><section id="outer"><a>first</a><div class="row"><a>inner</a></div><a>last</a></section></aside><a>outside</a>'
    );
    const nodes = root.querySelectorAll('*');
    for (const selector of ['aside', '.row, #outer', 'a, .row', '.missing']) {
      for (const order of [nodes, [...nodes].reverse()]) {
        const nearest = createClosestElementLookup(selector);
        const nearestByPredicate = createClosestElementLookup((node) => node.matches(selector));
        for (const node of order) {
          const expected = node.closest(selector);
          expect(nearest(node)).toBe(expected);
          expect(nearestByPredicate(node)).toBe(expected);
        }
      }
    }
    const section = root.querySelector('#outer')!;
    section.remove();
    const nearest = createClosestElementLookup('#outer, .row');
    expect(nearest(section)).toBeNull();
    expect(section.querySelectorAll('a').map(nearest)).toEqual([null, section.querySelector('.row'), null]);
  });

  it('keeps a comparison and quoted prose before real tags', () => {
    expect(textExcerpt("left 3 < 5, 'inline <b>keep</b>' <i>end</i> after")).toBe(
      "left 3 < 5, 'inline keep ' end after"
    );
    expect(textExcerpt("x<y, 'inline <b>keep</b>' <i>end</i>")).toBe("x<y, 'inline keep ' end");
    expect(textContentFromHtml("x<y 'inline <b>keep</b>' <i>end</i>")).toBe("x<y 'inline keep ' end");
    expect(textContentFromHtml('x<y and z<b>keep</b>')).toBe('x<y and z keep');
    expect(textContentFromHtml("a</b, 'inline <b>keep</b>'")).toBe("a</b, 'inline keep '");
  });

  it('closes raw-text script and style elements independently of literal comment markers in linear time', () => {
    expect(textContentFromHtml('<script>var x = "<!--";</script><p>visible</p><!-- real comment -->')).toBe('visible');
    expect(textContentFromHtml('<style>/* <!-- */</style><p>visible</p><!-- real comment -->')).toBe('visible');
    expect(textExcerpt('<script>var x = "<!--";</script><p>visible</p><!-- real comment -->')).toBe('visible');
    expect(textExcerpt('<style>/* <!-- */</style><p>visible</p><!-- real comment -->')).toBe('visible');
    expect(
      textContentFromHtml('<SCRIPT type="module">var x = "</style> </scriptx> <!--";</SCRIPT ><p>visible</p><!-- c -->')
    ).toBe('visible');
    expect(textContentFromHtml('<StYlE media="all">/* </script> <!-- */</StYlE\n><p>visible</p><!-- c -->')).toBe(
      'visible'
    );
    expect(textContentFromHtml('<script>var x = "<a title=\\"";</script><p>visible</p><a title="y">end</a>')).toBe(
      'visible end'
    );
    expect(textContentFromHtml('<!-- <script> --><p>visible</p>')).toBe('visible');
    expect(textContentFromHtml('<p>before</p><script>var x = "<!--";<p>hidden</p><!-- c -->')).toBe('before');
    expect(
      escapeQuotedHtmlTagDelimiters('<script>var x = "<!--";</script><p><a title="1 > 0">x<y</a></p><!-- real -->')
    ).toBe('<script>var x = "&lt;!--";</script><p><a title="1 &gt; 0">x&lt;y</a></p><!-- real -->');

    const repeatedScripts = '<script>var x = "<!--";</script>'.repeat(2_000) + '<p>visible</p><!-- real comment -->';
    expect(textContentFromHtml(repeatedScripts)).toBe('visible');
  });

  it('keeps unquoted URL links clickable in compiled topic content instead of escaping them as text', () => {
    for (const html of ['<a href=/search?q=boards>boards</a>', '<p><a href=/search?q=boards>boards</a></p>']) {
      const compiled = compiledForumContent({ html, role: 'opening', source: 'v2ex' });
      const rowHtml = compiled.rows
        .filter((row): row is Extract<(typeof compiled.rows)[number], { html: string }> => 'html' in row)
        .map((row) => row.html)
        .join('');
      const link = parseHtml(rowHtml).querySelector('a');
      expect(link?.getAttribute('href')).toBe('/search?q=boards');
      expect(link?.textContent).toBe('boards');
      expect(rowHtml).not.toContain('&lt;a href=/search?q=boards');
    }
  });

  it('decodes named HTML5 entities once in text and image alt labels without corrupting URLs or double decoding', () => {
    expect(textContentFromHtml('<img alt="&hearts;" src="/heart.png">', { includeImageAlt: true })).toBe('♥');
    expect(textContentFromHtml('<img alt="&amp;hearts;" src="/heart.png">', { includeImageAlt: true })).toBe(
      '&hearts;'
    );
    expect(
      textContentFromHtml('<img data-分类="x" src=/emoji?name=heart alt="&hearts; &copy; &mdash;">', {
        includeImageAlt: true
      })
    ).toBe('♥ © —');
    expect(textContentFromHtml('<img alt="&lt;b&gt;tag&lt;/b&gt;">', { includeImageAlt: true })).toBe('<b>tag</b>');
    expect(textContentFromHtml('<img alt="&notanentity; &ampfoo; &semi;">', { includeImageAlt: true })).toBe(
      '&notanentity; &ampfoo; ;'
    );
    expect(decodeHtmlAttribute('https://example.com/?a=1&copy=2&reg=3')).toBe('https://example.com/?a=1&copy=2&reg=3');
    expect(decodeHtmlAttribute('How to type &amp;copy; and &hearts; in HTML')).toBe('How to type &copy; and ♥ in HTML');
    expect(decodeHtmlAttribute('&hearts; &amp;hearts; &constructor; &notanentity; &semi;')).toBe(
      '♥ &hearts; &constructor; &notanentity; ;'
    );
    expect(decodeHtmlEntities('&hearts; &amp;hearts; &constructor; &unknownref; &semi;')).toBe(
      '♥ &hearts; &constructor; &unknownref; ;'
    );
    expect(textContentFromHtml('<p>&hearts; &amp;hearts; &constructor; &unknownref; &semi;</p>')).toBe(
      '♥ &hearts; &constructor; &unknownref; ;'
    );
  });

  it('decodes full HTML5 named, numeric, Windows-1252, and legacy entities once via entities@8.0.0', () => {
    expect(textContentFromHtml('<p>&#128; &#0; &#x1F600 &Lt; &Gt; &copy &amp;copy; &unknownref; &Apos;</p>')).toBe(
      '€ \uFFFD 😀 ≪ ≫ © &copy; &unknownref; &Apos;'
    );
    expect(
      textContentFromHtml(
        '<img alt="&#128; &#0; &#x1F600 &Lt; &Gt; &amp;copy; &unknownref; https://example.com/?a=1&copy=2&reg=3">',
        { includeImageAlt: true }
      )
    ).toBe('€ \uFFFD 😀 ≪ ≫ &copy; &unknownref; https://example.com/?a=1&copy=2&reg=3');
    expect(decodeHtmlEntities('&#128; &#0; &#x1F600 &Lt; &Gt; &copy &amp;copy; &unknownref;')).toBe(
      '€ \uFFFD 😀 ≪ ≫ © &copy; &unknownref;'
    );
    expect(
      decodeHtmlAttribute('&#128; &#0; &#x1F600 &Lt; &Gt; &amp;copy; &unknownref; https://example.com/?a=1&copy=2')
    ).toBe('€ \uFFFD 😀 ≪ ≫ &copy; &unknownref; https://example.com/?a=1&copy=2');
  });

  it.each([parseHtml, parseForumContentHtml])(
    '%o retains literal replacement text when parsing produces no children',
    (parse) => {
      for (const replacement of ['<!-- only comment -->', '</p>']) {
        const root = parse('<section><p>old</p><p>keep</p></section>');
        const paragraph = root.querySelector('p')!;
        transformForumElements(root, [paragraph], (node) => forumElementReplacementNodes(node, replacement));
        expect(root.toString()).toBe(`<section>${replacement}<p>keep</p></section>`);
        expect(paragraph.textContent).toBe('old');
        expect(paragraph.parentNode).toBeNull();
      }
    }
  );
  it.each(['*', 'span', '.safe', '[data-proof]'])(
    'finds deep %s descendants with bounded ancestry reads and fresh mutation results',
    (selector) => {
      const depth = 512;
      const root = parseForumContentHtml(
        '<section>' +
          '<span class="safe" data-proof="kept">'.repeat(depth) +
          'body' +
          '</span>'.repeat(depth) +
          '</section>'
      );
      const section = root.firstChild;
      if (!(section instanceof HTMLElement)) throw new Error('Missing section');
      const { result } = withHtmlWorkBudget(depth * 32 + 1000, () => section.querySelectorAll(selector));
      expect(result).toHaveLength(depth);
      const last = result.at(-1)!;
      last.replaceWith('<span class="safe" data-proof="new">new</span>');
      expect(section.querySelectorAll(selector)).toHaveLength(depth);
      expect(section.querySelectorAll(selector).at(-1)?.getAttribute('data-proof')).toBe('new');
      section.querySelectorAll(selector).at(-1)?.remove();
      expect(section.querySelectorAll(selector)).toHaveLength(depth - 1);
    }
  );
});

describe('forum text indexing', () => {
  it('projects excluded element subtrees to empty ranges while retaining visible escaped text', () => {
    const root = parseForumContentHtml(
      '<script>&lt;script&gt;权限不足&lt;/script&gt;</script><style>权限不足</style>' +
        '<p>&lt;script&gt;权限不足&lt;/script&gt;</p>'
    );
    const excluded = new Set(root.querySelectorAll('script,style'));
    const index = createForumTextIndex(root, excluded);
    expect(materializeText(index.range(root))).toBe('<script>权限不足</script>');
    expect(forumNodeText(root)).toBe('<script>权限不足</script>权限不足<script>权限不足</script>');
    for (const node of excluded) {
      expect(index.range(node)).toEqual([]);
      expect(index.hasText(node)).toBe(false);
    }
  });
  it.each(
    (
      [
        ['opening boundaries', '&#x', false],
        ['closing boundaries', '&amp;#', true]
      ] as const
    ).flatMap(([name, prefix, tail]) =>
      (['initial', 'root-first', 'leaves-first'] as const).map((order) => [name, order, prefix, tail] as const)
    )
  )('indexes long %s entity %s with bounded decoding and parent reads', (_name, order, prefix, tail) => {
    const depth = 1024;
    const ending = prefix.endsWith('x') ? '20;' : '32;';
    const html = tail
      ? '<span>'.repeat(depth) + prefix + '0</span>'.repeat(depth) + ending
      : prefix + '<span>0'.repeat(depth) + ending + '</span>'.repeat(depth);
    const root = parseForumContentHtml(
      order === 'initial' ? html : '<p>ordinary body</p><pre><code>&lt;safe&gt;</code></pre><img src="/body.png">'
    );
    const index = order === 'initial' ? undefined : createForumTextIndex(root);
    const addition = order === 'initial' ? root : parseForumContentHtml(`<section>${html}</section>`).firstChild;
    if (!(addition instanceof HTMLElement)) throw new Error('New subtree is unavailable');
    if (order !== 'initial') root.appendChild(addition);
    const nodes = [addition, ...addition.querySelectorAll('*')];
    if (order === 'leaves-first') nodes.reverse();
    // No leaf contains a complete entity. A decoder must not join digits across markup.
    withHtmlWorkBudget(
      nodes.length * 32,
      () =>
        withHtmlDecodedInputBudget(html.length * 8, () => {
          const textIndex = index || createForumTextIndex(root);
          for (const node of nodes) expect(textIndex.hasText(node)).toBe(true);
          for (const node of nodes.reverse()) expect(textIndex.range(node).length).toBeGreaterThan(0);
          const digits = '0'.repeat(depth);
          expect(materializeText(textIndex.range(addition))).toBe((tail ? '&#' : prefix) + digits + ending);
        }),
      root
    );
    if (order !== 'initial') {
      expect(root.querySelector('p')?.text).toBe('ordinary body');
      expect(root.querySelector('code')?.text).toBe('<safe>');
      expect(root.querySelector('img')?.getAttribute('src')).toBe('/body.png');
    }
  });

  it('keeps entity fragments literal across element boundaries and excludes comments', () => {
    const root = parseForumContentHtml('<p>&nb<span>sp;</span><!-- hidden --> &amp;<i>nbsp;</i><br>end</p>');
    expect(forumNodeText(root)).toBe('&nbsp; &nbsp;\nend');
    expect(elementText(root)).toBe('&nbsp; &nbsp; end');
    expect(materializeText(createForumTextIndex(root).range(root))).toBe('&nbsp; &nbsp;\nend');
  });

  it('indexes independent inserted, replaced and detached branches without changing their content', () => {
    const root = parseForumContentHtml('<article>existing body</article>');
    const index = createForumTextIndex(root);
    const heldRoot = index.range(root);
    const first = parseForumContentHtml(
      '<section>&am<span>p;#3</span><b>2;</b><pre><code>&lt;safe&gt;</code></pre><img src="/proof.png"></section>'
    ).firstChild;
    const second = parseForumContentHtml('<aside>&nbsp;<div>&amp;#X00020;</div><p>&#32</p></aside>').firstChild;
    const detached = parseForumContentHtml('<nav>&#38;#128;<span>&amp;#1114112;</span></nav>').firstChild;
    if (!(first instanceof HTMLElement) || !(second instanceof HTMLElement) || !(detached instanceof HTMLElement))
      throw new Error('New branches are unavailable');
    root.appendChild(first);
    root.appendChild(second);
    const firstContent = first.toString();
    const secondContent = second.toString();
    for (const branch of [first, second, detached]) {
      const nodes = [branch, ...branch.querySelectorAll('*')].reverse();
      for (const node of nodes) {
        expect(materializeText(index.range(node))).toBe(forumNodeText(node));
        expect(index.hasText(node)).toBe(Boolean(elementText(node)));
      }
    }
    const replacement = parseForumContentHtml('<section>replacement<span>&amp;nbsp;</span></section>').firstChild;
    if (!(replacement instanceof HTMLElement)) throw new Error('Replacement branch is unavailable');
    first.replaceWith(replacement);
    for (const node of [replacement, ...replacement.querySelectorAll('*')])
      expect(materializeText(index.range(node))).toBe(forumNodeText(node));
    expect(materializeText(index.range(first))).toBe(forumNodeText(first));
    expect(first.toString()).toBe(firstContent);
    expect(second.toString()).toBe(secondContent);
    expect(materializeText(heldRoot)).toBe('existing body');
    expect(materializeText(index.range(root))).toBe('existing body');
  });
});

describe('topic timestamp ordering', () => {
  it('leaves a source timestamp outside the calendar range unknown', () => {
    expect(toIsoString(9e18)).toBe('');
  });

  it.each([sortTopicsByTime, sortTopicsByCreatedAt])('%o sorts known dates across undated entries', (sort) => {
    const topics = [
      { id: 'older', createdAt: '2020-01-01' },
      { id: 'unknown', createdAt: '' },
      { id: 'newer', createdAt: '2026-01-01' }
    ];
    expect(sort(topics).map((item) => item.id)).toEqual(['newer', 'older', 'unknown']);
  });

  it.each([sortTopicsByTime, sortTopicsByCreatedAt])(
    '%o keeps equal timestamps in input order with linear timestamp reads',
    (sort) => {
      let reads = 0;
      const items = Array.from({ length: 100 }, (_, id) => ({
        id,
        get createdAt() {
          reads++;
          return `2026-08-0${1 + (id % 4)}T00:00:00Z`;
        }
      }));
      const original = items.map((item) => item.id);
      const expected = [3, 2, 1, 0].flatMap((day) => original.filter((id) => id % 4 === day));
      expect(sort(items).map((item) => item.id)).toEqual(expected);
      expect(items.map((item) => item.id)).toEqual(original);
      // Allow a presence check and a read per row, independent of the number of comparisons.
      expect(reads).toBeLessThanOrEqual(2 * items.length);
      expect(
        sort([
          { id: 1, createdAt: '' },
          { id: 2, createdAt: 'invalid' }
        ]).map((item) => item.id)
      ).toEqual([1, 2]);
    }
  );
});

describe('HTML renderability', () => {
  it('recognizes complete media tag names when the document parser fails', () => {
    const parse = vi.spyOn(htmlParser, 'parse').mockImplementation(() => {
      throw new Error('Document parse failed');
    });
    try {
      expect(hasRenderableHtmlContent('<FORUM-VIDEO-STICKER/>')).toBe(true);
      expect(hasRenderableHtmlContent('<img src="/example">')).toBe(true);
      expect(hasRenderableHtmlContent('<forum-video-stickerx/>')).toBe(false);
      expect(hasRenderableHtmlContent('<img-placeholder/>')).toBe(false);
    } finally {
      parse.mockRestore();
    }
  });

  it('keeps an audio-only detail post renderable before and after sanitization', () => {
    expect(hasRenderableHtmlContent('<audio src="https://media.example/song.mp3"></audio>')).toBe(true);
    expect(hasRenderableHtmlContent('<forum-audio src="https://media.example/song.mp3"></forum-audio>')).toBe(true);
  });
});

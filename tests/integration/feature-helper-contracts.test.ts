import { describe, expect, it } from 'vitest';
import { highlightHtml, highlightTextParts } from '@/ui/text/highlight';
import { domNodeCount as htmlDomNodeCount } from '../helpers/domNodeCount';
import { transformHtmlSegments } from '@/domain/forum/htmlSegments';
import { parseHtml } from '@/domain/forum/html';
import { stripHtml } from '@/domain/forum/text';

describe('forum text and search results', () => {
  it('preserves every visible segment and tag position around incomplete markup', () => {
    const text = ['比较 a<b && c>d', 'raw <', '中😀&amp;', '<a '.repeat(200), '<![if !mso '.repeat(200), 'x<y a=b'];
    const tags = [
      '<b>',
      '</b>',
      '<br/>',
      '<!-- a > b -->',
      '<!DOCTYPE html>',
      "<!doctype html PUBLIC 'a > b'>",
      '<![if !supportLists]>',
      '<![endif]>',
      '<img alt="a > b">',
      '<a href=/search?q=boards>',
      '<a [foo] data-分类 !flag="x">',
      "<span data-title='x<b>y'>"
    ];
    // Build the expected boundaries from the input pieces, independently of the scanner.
    for (const tag of tags) {
      for (const before of text) {
        const html = before + tag + '尾<b>正文</b>';
        const offsets: number[] = [];
        const output = transformHtmlSegments(
          html,
          (value) => value,
          (markup, _, offset) => {
            offsets.push(offset);
            expect(html.slice(offset, offset + markup.length)).toBe(markup);
            return '|';
          }
        );
        expect(output, html).toBe(before + '|尾|正文|');
        const tail = before.length + tag.length;
        expect(offsets, html).toEqual([before.length, tail + '尾'.length, tail + '尾<b>正文'.length]);
      }
    }
    for (const tail of ['<', '</', '<code', '<a href= "unfinished']) {
      expect(
        transformHtmlSegments(
          tail,
          (text) => text,
          () => '|'
        )
      ).toBe(tail);
    }
    const unfinished = '<style>hidden</style ';
    expect(highlightHtml(unfinished, 'hidden')).toBe(unfinished);
  });

  it('builds plain text highlight parts from positive search terms', () => {
    expect(highlightTextParts('Hello VPS blocked', 'hello -blocked vps')).toEqual([
      { text: 'Hello', highlighted: true },
      { text: ' ', highlighted: false },
      { text: 'VPS', highlighted: true },
      { text: ' blocked', highlighted: false }
    ]);
  });

  function expectVisibleMatch(before: string, text: string, after: string) {
    const html = before + text + after;
    expect(highlightHtml(html, text), html).toBe(`${before}<mark>${text}</mark>${after}`);
  }

  it('highlights strictly inside decoded text segments without rewriting URLs, bracketed attrs, conditionals, raw blocks, entities, or preformatted code', () => {
    expectVisibleMatch(
      '<p><a href="/guides/boards">Read ',
      'boards',
      '</a> <img src="https://cdn.example/guides/boards.png" alt="boards"></p>'
    );
    expectVisibleMatch('<a [foo]="boards" href="/guides/boards">', 'boards', '</a>');
    expectVisibleMatch('<img [src]="boards" src="/guides/boards.png" alt="boards"><p>', 'boards', '</p>');
    expectVisibleMatch('<![if !boards]><p>', 'boards', '</p><![endif]>');
    expectVisibleMatch('<script>var boards = 1;</script/><p>', 'boards', '</p>');
    expectVisibleMatch('<script><!-- <script>var boards = "</script>boards"; --></script><p>', 'boards', '</p>');
    expectVisibleMatch('<style>.boards{color:red}</style unused><p>', 'boards', '</p>');

    for (const [text, query, expected] of [
      ['x<y and boards', 'y', '<p>x&lt;<mark>y</mark> and boards</p>'],
      ['x<y', 'x<y', '<p><mark>x&lt;y</mark></p>']
    ] as const) {
      const match = highlightHtml(`<p>${text}</p>`, query);
      expect(match).toBe(expected);
      expect(stripHtml(match)).toBe(text);
    }

    expect(highlightHtml('<p>A&amp;B</p>', 'A&B')).toBe('<p><mark>A&amp;B</mark></p>');
    expect(highlightHtml('<p>A &amp; B</p>', 'A & B')).toBe('<p><mark>A</mark> <mark>&amp;</mark> <mark>B</mark></p>');
    expect(highlightHtml('<p>A &amp; B</p>', 'amp')).toBe('<p>A &amp; B</p>');
    expect(highlightHtml('<p>x &lt; y</p>', 'lt')).toBe('<p>x &lt; y</p>');
    expect(highlightHtml('<p>x &lt; y</p>', '<')).toBe('<p>x <mark>&lt;</mark> y</p>');

    const markedText = (html: string) =>
      parseHtml(html)
        .querySelectorAll('mark')
        .map((mark) => stripHtml(mark.innerHTML));
    const copyEntityHtml = '<p>&copy; 2026 &amp;copy;</p>';
    const highlightedCopySymbol = highlightHtml(copyEntityHtml, '©');
    expect(markedText(highlightedCopySymbol)).toEqual(['©']);
    expect(stripHtml(highlightedCopySymbol)).toBe(stripHtml(copyEntityHtml));
    const highlightedCopyWord = highlightHtml(copyEntityHtml, 'copy');
    expect(highlightedCopyWord).toBe('<p>&copy; 2026 &amp;<mark>copy</mark>;</p>');
    expect(stripHtml(highlightedCopyWord)).toBe(stripHtml(copyEntityHtml));

    const richEntities = '<p>price &#128; &#x1F600 &Lt; &Gt;</p>';
    const highlightedEntities = highlightHtml(richEntities, '€ 😀');
    expect(markedText(highlightedEntities)).toEqual(['€', '😀']);
    expect(stripHtml(highlightedEntities)).toBe('price € 😀 ≪ ≫');

    const preHtml = '<pre><code>const boards = "a&lt;b";\n\n  x<y boards</code></pre>';
    const highlightedPre = highlightHtml(preHtml, 'boards');
    expect(highlightedPre).toBe(
      '<pre><code>const <mark>boards</mark> = "a&lt;b";\n\n  x&lt;y <mark>boards</mark></code></pre>'
    );
    expect(stripHtml(highlightedPre)).toBe(stripHtml(preHtml));
    const highlightedPreEntity = highlightHtml(preHtml, 'a<b');
    expect(highlightedPreEntity).toContain('<mark>a&lt;b</mark>');
    expect(stripHtml(highlightedPreEntity)).toBe(stripHtml(preHtml));
  });

  it('counts whitespace between inline nodes when limiting highlights', () => {
    const row = '<p>' + '<b>甲</b> '.repeat(25) + '</p>';
    const result = highlightHtml(row, '甲');
    expect(result).toContain('<mark>甲</mark>');
    expect(htmlDomNodeCount(result)).toBeLessThanOrEqual(80);
    expect(stripHtml(result)).toBe(stripHtml(row));
  });

  it('keeps dense planned-row highlights inside serialized and DOM budgets', () => {
    const html = `<p>${'a '.repeat(6_000)}</p>`;

    const highlighted = highlightHtml(html, 'a');

    expect(highlighted).toMatch(/^<p><mark>a<\/mark>/);
    expect(stripHtml(highlighted)).toBe(stripHtml(html));
    expect(highlighted.length).toBeLessThanOrEqual(16_384);
    expect(htmlDomNodeCount(highlighted)).toBeLessThanOrEqual(80);
  });

  it('copies rendered reply text without html while keeping visible line breaks', () => {
    expect(
      stripHtml(
        '<p>Hello <a href="https://example.com">link</a></p><ul><li>One</li><li>Two</li></ul><pre><code>const x = 1;\n\nconsole.log(x);</code></pre><p><img src="x.png"><img alt="图示" src="y.png"></p>'
      )
    ).toBe('Hello link\nOne\nTwo\nconst x = 1;\n\nconsole.log(x);\n图示');
  });
});

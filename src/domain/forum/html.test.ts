import { describe, expect, it, vi } from 'vitest';
import { HTMLElement, TextNode } from 'node-html-parser';
import { withHtmlWorkBudget } from '../../../tests/helpers/htmlWorkBudget';

import {
  createClosestElementLookup,
  createForumTextIndex,
  decodeHtmlAttribute,
  decodeHtmlEntities,
  elementText,
  escapeHtmlAttribute,
  escapeHtmlFully,
  escapeHtmlText,
  escapeQuotedHtmlTagDelimiters,
  forumElementReplacementNodes,
  forumNodeText,
  hasRenderableHtmlContent,
  parseForumContentHtml,
  parseHtml,
  textContentFromHtml,
  transformForumElements,
  textExcerpt,
  textExcerptFromPlainText,
  sortTopicsByTime,
  sortTopicsByCreatedAt,
  toIsoString,
  type ForumTextSegment
} from './html';
import { compileForumContent } from './topicContentSplit';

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

  it('skips HTML comments with quotes or greater-than signs in summaries and escaped tag markup', () => {
    expect(textContentFromHtml("<!-- don't --><b>keep</b>")).toBe('keep');
    expect(textExcerpt("<!-- don't --><b>keep</b> 'later' <i>end</i>")).toBe("keep 'later' end");
    expect(textContentFromHtml('<!-- a > b --><b>keep</b>')).toBe('keep');
    expect(textContentFromHtml('<p><a title="1 > 0" data-x=\'a > b\'>keep</a></p>')).toBe('keep');
    expect(textContentFromHtml('<!DOCTYPE html><p>keep</p>')).toBe('keep');
    expect(escapeQuotedHtmlTagDelimiters('<!-- don\'t > --><a title="1 > 0">x<y</a>')).toBe(
      '<!-- don\'t > --><a title="1 &gt; 0">x&lt;y</a>'
    );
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
    const indexOfSpy = vi.spyOn(String.prototype, 'indexOf');
    try {
      expect(textContentFromHtml(repeatedScripts)).toBe('visible');
      const commentCloseSearches = indexOfSpy.mock.calls.filter(([needle]) => needle === '-->').length;
      expect(commentCloseSearches).toBeLessThanOrEqual(1);
    } finally {
      indexOfSpy.mockRestore();
    }
  });

  it('extracts summaries from consecutive incomplete tags and long body text linearly', () => {
    const incompleteTags = '<a '.repeat(4_000) + '<b>keep</b>';
    expect(textContentFromHtml(incompleteTags)).toBe('<a '.repeat(4_000) + 'keep');

    const unclosedComments = '<!--'.repeat(4_000) + '<b>keep</b>';
    expect(textContentFromHtml(unclosedComments)).toBe('<!--'.repeat(4_000) + ' keep');

    const longBody = Array.from(
      { length: 2_000 },
      (_, index) => `<p><a title="i > ${index}">item ${index}</a> <!-- don't > ${index} --></p>`
    ).join('');
    expect(textContentFromHtml(longBody)).toBe(Array.from({ length: 2_000 }, (_, index) => `item ${index}`).join(' '));
  });

  it('preserves unquoted URL attributes in helpers and compiled topic bodies while rejecting invalid comparisons', () => {
    expect(escapeQuotedHtmlTagDelimiters('<a href=/search?q=boards>boards</a>')).toBe(
      '<a href=/search?q=boards>boards</a>'
    );
    expect(escapeQuotedHtmlTagDelimiters('<a href=https://example.com/path?a=1&b=2#top>go</a>')).toBe(
      '<a href=https://example.com/path?a=1&b=2#top>go</a>'
    );
    expect(textContentFromHtml('<a href=/search?q=boards>boards</a>')).toBe('boards');
    expect(textExcerpt('<a href=/search?q=boards&amp;page=2>boards</a>')).toBe('boards');
    expect(textContentFromHtml('x<y a=b<c>keep</c>')).toBe('x<y a=b keep');
    expect(textContentFromHtml("x<y a=b 'inline <b>keep</b>'")).toBe("x<y a=b 'inline keep '");
    expect(textContentFromHtml("x<y a=b'inline <b>keep</b>'")).toBe("x<y a=b'inline keep '");
  });

  it('keeps unquoted URL links clickable in compiled topic content instead of escaping them as text', () => {
    for (const html of ['<a href=/search?q=boards>boards</a>', '<p><a href=/search?q=boards>boards</a></p>']) {
      const compiled = compileForumContent({ html, role: 'opening', source: 'v2ex' });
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

  it('recognizes tags with non-ASCII Unicode attribute names without misparsing ASCII comparison operators', () => {
    expect(textContentFromHtml('<span data-分类="x">标题</span>')).toBe('标题');
    expect(textContentFromHtml('<div data-分类>标题</div>')).toBe('标题');
    expect(textContentFromHtml('<span 分类="1" data-提示="a > b">标题</span>')).toBe('标题');
    expect(textExcerpt('<span data-分类="x">标题</span>')).toBe('标题');
    expect(escapeQuotedHtmlTagDelimiters('<span data-分类="1 > 0">x<y</span>')).toBe(
      '<span data-分类="1 &gt; 0">x&lt;y</span>'
    );
    expect(textContentFromHtml('a<b && c>d')).toBe('a<b && c>d');
    expect(textContentFromHtml('a<b + c > d')).toBe('a<b + c > d');
    expect(textContentFromHtml('<span data-\u0085="x">标题</span>')).toBe('<span data-\u0085="x">标题');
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

  it('recognizes bracketed and atypical HTML5 attribute names, Word conditionals, and script/style raw-text states linearly', () => {
    expect(textContentFromHtml('<a [foo]="boards" href="/guides/boards">boards</a>')).toBe('boards');
    expect(textContentFromHtml('<a [foo] href="/guides/boards">boards</a>')).toBe('boards');
    expect(
      textContentFromHtml(
        '<span [(ngModel)]="x" (click)="go()" @tap="y" :href="/guides/boards" #ref *ngIf="ok" ?disabled .prop="1" $id="a" data-[foo]="1 > 0">boards</span>'
      )
    ).toBe('boards');
    expect(
      textContentFromHtml('<img [foo]="1" src="/guides/boards.png" alt="&amp;copy;">', { includeImageAlt: true })
    ).toBe('&copy;');
    expect(escapeQuotedHtmlTagDelimiters('<a [foo]="1 > 0" href="/guides/boards">x<y</a>')).toBe(
      '<a [foo]="1 &gt; 0" href="/guides/boards">x&lt;y</a>'
    );
    expect(textContentFromHtml('a<b - c > d')).toBe('a<b - c > d');
    expect(textContentFromHtml('a<b * c > d')).toBe('a<b * c > d');
    expect(textContentFromHtml('a<b != c > d')).toBe('a<b != c > d');

    expect(textContentFromHtml('<![if !supportLists]><p>boards</p><![endif]>')).toBe('boards');
    expect(textExcerpt('<![if gte mso 9]><a href="/guides/boards">boards</a><![endif]>')).toBe('boards');
    expect(textContentFromHtml('<![IF (gte mso 9)|(IE)]><span>kept</span><![ENDIF]>')).toBe('kept');
    expect(escapeQuotedHtmlTagDelimiters('<![if !vml]><p>x<y</p><![endif]>')).toBe(
      '<![if !vml]><p>x&lt;y</p><![endif]>'
    );

    expect(textContentFromHtml('<script>var boards = 1;</script/><p>boards</p>')).toBe('boards');
    expect(textContentFromHtml('<style>.boards{color:red}</style unused><p>boards</p>')).toBe('boards');
    expect(textContentFromHtml('<style>.x{}</style data-note="1 > 0"><p>visible</p>')).toBe('visible');
    expect(
      textContentFromHtml(
        '<script><!-- <script>var x = "</script><a href=\'/guides/boards\'>hidden</a>"; --> </script><p>boards</p>'
      )
    ).toBe('boards');
    expect(textContentFromHtml('<script><!-- <script>var a = 1;</script>var b = 2;</script><p>visible</p>')).toBe(
      'visible'
    );
    expect(textContentFromHtml('<p>before</p><script><!-- <script>var a = 1;</script> --><p>still hidden</p>')).toBe(
      'before'
    );

    const compiled = compileForumContent({
      html: '<![if !vml]><p><a [foo]="boards" href="/guides/boards">boards</a></p><![endif]>',
      role: 'opening',
      source: 'v2ex'
    });
    const rowHtml = compiled.rows
      .filter((row): row is Extract<(typeof compiled.rows)[number], { html: string }> => 'html' in row)
      .map((row) => row.html)
      .join('');
    const link = parseHtml(rowHtml).querySelector('a');
    expect(link?.getAttribute('href')).toBe('/guides/boards');
    expect(link?.textContent).toBe('boards');

    const unclosedConditionals = '<![if !mso '.repeat(4_000) + '<b>keep</b>';
    expect(textContentFromHtml(unclosedConditionals)).toBe('<![if !mso '.repeat(4_000) + 'keep');

    const repeatedEscapedScripts =
      '<script><!-- <script>var x = 1;</script> --></script>'.repeat(2_000) + '<p>visible</p><!-- real comment -->';
    const indexOfSpy = vi.spyOn(String.prototype, 'indexOf');
    try {
      expect(textContentFromHtml(repeatedEscapedScripts)).toBe('visible');
      const commentCloseSearches = indexOfSpy.mock.calls.filter(([needle]) => needle === '-->').length;
      expect(commentCloseSearches).toBeLessThanOrEqual(1);
    } finally {
      indexOfSpy.mockRestore();
    }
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

  it('keeps complete unknown names in HTML summaries', () => {
    expect(textContentFromHtml('<p>&notanentity; &ampfoo; &copycat;</p>')).toBe('&notanentity; &ampfoo; &copycat;');
  });

  it('leaves an unselected document untouched without reading its nodes', () => {
    const markup = '<section><p>keep<span>child</span></p><p>also keep</p></section>';
    const root = parseForumContentHtml(markup);
    const children = [...root.childNodes];
    const transform = vi.fn(() => []);
    const { reads } = withHtmlWorkBudget(0, () => transformForumElements(root, [], transform), root);
    expect(reads).toBe(0);
    expect(transform).not.toHaveBeenCalled();
    expect(root.toString()).toBe(markup);
    expect(root.childNodes).toEqual(children);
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

  it('respects exclusions and trims across leaves when reading a branch before its ancestors', () => {
    const root = parseForumContentHtml('<section><b>hidden</b></section><p> <i> </i> &#35;<b>3</b><br> </p>');
    expect(createForumTextIndex(undefined, new Set([root])).hasText(root.querySelector('p')!)).toBe(false);
    const index = createForumTextIndex(undefined, new Set(root.querySelectorAll('section')));
    expect(index.hasText(root.querySelector('b')!)).toBe(false);
    const paragraph = root.querySelector('p')!;
    const label = index.trimmedRange(paragraph)!;
    expect(materializeText([label])).toBe('#3');
    expect(index.trimmedRange(root.querySelector('i')!)).toBeUndefined();
    expect(materializeText(index.range(root))).toBe(forumNodeText(paragraph));
    expect(materializeText([label])).toBe('#3');
  });

  it('registers excluded descendants and new branches without changing held snapshots', () => {
    const root = parseForumContentHtml('<section>hidden<br></section><p>visible</p>');
    const excluded = root.querySelector('section')!;
    const br = root.querySelector('br')!;
    const initial = parseForumContentHtml('<aside>hidden child<span>leaf</span></aside>').firstChild;
    if (!(initial instanceof HTMLElement)) throw new Error('Missing child');
    br.appendChild(initial);
    const index = createForumTextIndex(root, new Set([excluded]));
    const heldRoot = index.range(root);
    for (const node of [excluded, br, initial, ...initial.querySelectorAll('*')]) {
      expect(index.range(node)).toEqual([]);
      expect(index.hasText(node)).toBe(false);
    }
    const addition = parseForumContentHtml('<div>new child<span>new leaf</span></div>').firstChild;
    if (!(addition instanceof HTMLElement)) throw new Error('Missing addition');
    initial.appendChild(addition);
    expect(index.hasText(addition.querySelector('span')!)).toBe(false);
    expect(index.range(addition)).toEqual([]);
    const heldAddition = index.range(addition);
    const visible = parseForumContentHtml('<nav>visible addition</nav>').firstChild;
    if (!(visible instanceof HTMLElement)) throw new Error('Missing visible branch');
    addition.remove();
    visible.appendChild(addition);
    root.appendChild(visible);
    expect(index.hasText(visible)).toBe(true);
    expect(materializeText(index.range(addition))).toBe('new childnew leaf');
    expect(materializeText(heldAddition)).toBe('');
    expect(materializeText(heldRoot)).toBe('visible');
    expect(materializeText(index.range(root))).toBe('visible');
    expect(forumNodeText(excluded)).toBe('hidden\n');
  });

  it('decodes each text leaf once without joining entities across elements', () => {
    const root = parseForumContentHtml('<p>&amp;lt;safe&amp;gt; &am<span>p;#32;</span> &amp;nbsp;</p>');
    expect(elementText(root)).toBe('&lt;safe&gt; &amp;#32; &nbsp;');
    expect(materializeText(createForumTextIndex(root).range(root))).toBe('&lt;safe&gt; &amp;#32; &nbsp;');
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
    const expected = nodes.map((node) => Boolean(elementText(node)));
    const descriptor = Object.getOwnPropertyDescriptor(TextNode.prototype, 'text');
    if (!descriptor?.get) throw new Error('TextNode text getter is unavailable');
    const decode = descriptor.get;
    const rawDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'rawText');
    if (!rawDescriptor?.get) throw new Error('Element rawText getter is unavailable');
    const readRaw = rawDescriptor.get;
    let decodedInputChars = 0;
    let parentReads = 0;
    const decodeBudget = html.length * 8;
    const parentBudget = nodes.length * 8;
    const parents = [...new Set([root, ...nodes])].map((node) => {
      const descriptor = Object.getOwnPropertyDescriptor(node, 'parentNode');
      if (!descriptor || !('value' in descriptor)) throw new Error('Node parent is not a data property');
      const parent = node.parentNode;
      Object.defineProperty(node, 'parentNode', {
        configurable: descriptor.configurable,
        enumerable: descriptor.enumerable,
        get() {
          if (++parentReads > parentBudget) throw new Error(`New subtree exceeded ${parentBudget} parent reads`);
          return parent;
        }
      });
      return { node, descriptor };
    });
    Object.defineProperty(TextNode.prototype, 'text', {
      ...descriptor,
      get(this: TextNode) {
        decodedInputChars += this.rawText.length;
        if (decodedInputChars > decodeBudget)
          throw new Error(`New subtree decoding exceeded ${decodeBudget} input characters`);
        return decode.call(this);
      }
    });
    Object.defineProperty(HTMLElement.prototype, 'rawText', {
      ...rawDescriptor,
      get(this: HTMLElement) {
        const raw = readRaw.call(this);
        decodedInputChars += raw.length;
        if (decodedInputChars > decodeBudget)
          throw new Error(`New subtree decoding exceeded ${decodeBudget} input characters`);
        return raw;
      }
    });
    try {
      const textIndex = index || createForumTextIndex(root);
      expect(nodes.map((node) => textIndex.hasText(node))).toEqual(expected);
      expect(nodes.map((node) => textIndex.hasText(node))).toEqual(expected);
      for (const node of nodes) {
        const segments = textIndex.range(node);
        expect(segments.length).toBeLessThanOrEqual(1);
      }
      expect(decodedInputChars).toBeLessThanOrEqual(decodeBudget);
      expect(parentReads).toBeLessThanOrEqual(parentBudget);
    } finally {
      Object.defineProperty(TextNode.prototype, 'text', descriptor);
      Object.defineProperty(HTMLElement.prototype, 'rawText', rawDescriptor);
      for (const { node, descriptor } of parents) Object.defineProperty(node, 'parentNode', descriptor);
    }
    if (order !== 'initial') {
      expect(root.querySelector('p')?.text).toBe('ordinary body');
      expect(root.querySelector('code')?.text).toBe('<safe>');
      expect(root.querySelector('img')?.getAttribute('src')).toBe('/body.png');
    }
  });

  it.each([
    ['&nbsp;', '\u00a0'],
    ['&nbsp', '\u00a0'],
    ['&#32', ' '],
    ['&#x80;', '€'],
    ['&#55296;', '\ufffd'],
    ['&#1114112;', '\ufffd'],
    ['&amp;#32;', '&#32;'],
    ['&amp;lt;x&amp;gt;', '&lt;x&gt;']
  ])('decodes a complete text leaf %s exactly once', (input, expected) => {
    const root = parseForumContentHtml('<p>' + input + '</p>');
    expect(forumNodeText(root)).toBe(expected);
    expect(materializeText(createForumTextIndex(root).range(root))).toBe(expected);
  });

  it('keeps entity fragments literal across element boundaries and excludes comments', () => {
    const root = parseForumContentHtml('<p>&nb<span>sp;</span><!-- hidden --> &amp;<i>nbsp;</i><br>end</p>');
    expect(forumNodeText(root)).toBe('&nbsp; &nbsp;\nend');
    expect(elementText(root)).toBe('&nbsp; &nbsp; end');
    expect(materializeText(createForumTextIndex(root).range(root))).toBe('&nbsp; &nbsp;\nend');
  });

  it('keeps leaf text and transformed br descendants independently queryable', () => {
    const root = parseForumContentHtml('<p>&am<span>p;#3</span><b>2;</b></p><br>');
    const child = parseForumContentHtml('<section>&amp;#32;<div>ordinary body</div><br></section>').firstChild;
    if (child) root.querySelector('br')?.appendChild(child);
    const index = createForumTextIndex(root);
    for (const node of [root, ...root.querySelectorAll('*')]) {
      expect(materializeText(index.range(node))).toBe(forumNodeText(node));
      expect(index.hasText(node)).toBe(Boolean(elementText(node)));
    }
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

  it('refreshes nodes moved into a newly indexed branch while held tapes retain the earlier snapshot', () => {
    const root = parseForumContentHtml('<article>old body<aside>&amp;#32;</aside></article>');
    const moved = root.querySelector('aside');
    if (!moved) throw new Error('Moved node is unavailable');
    const index = createForumTextIndex(root);
    const heldMoved = index.range(moved);
    const heldRoot = index.range(root);
    moved.set_content('new body &amp;#128;');
    moved.remove();
    const addition = parseForumContentHtml('<section><div><span>&amp;#X20;</span></div></section>').firstChild;
    if (!(addition instanceof HTMLElement)) throw new Error('New subtree is unavailable');
    addition.appendChild(moved);
    root.appendChild(addition);
    const leaf = addition.querySelector('span');
    if (!leaf) throw new Error('New leaf is unavailable');
    expect(index.hasText(leaf)).toBe(true);
    expect(materializeText(index.range(moved))).toBe('new body &#128;');
    expect(materializeText(index.range(addition))).toBe(forumNodeText(addition));
    expect(materializeText(heldMoved)).toBe('&#32;');
    expect(materializeText(heldRoot)).toBe('old body&#32;');
    expect(materializeText(index.range(root))).toBe('old body&#32;');
  });

  it('indexes newly transformed br children without decoding across independent branches', () => {
    const root = parseForumContentHtml('<p>existing body</p><br>');
    const index = createForumTextIndex(root);
    const br = root.querySelector('br');
    if (!br) throw new Error('Break is unavailable');
    for (const html of ['<section>&amp;#<span>32;</span><br></section>', '<div>&am</div>', '<div>p;#32;</div>']) {
      const branch = parseForumContentHtml(html).firstChild;
      if (!(branch instanceof HTMLElement)) throw new Error('Break child is unavailable');
      br.appendChild(branch);
      for (const node of [branch, ...branch.querySelectorAll('*')].reverse()) {
        expect(materializeText(index.range(node))).toBe(forumNodeText(node));
        expect(index.hasText(node)).toBe(Boolean(elementText(node)));
      }
    }
    expect(materializeText(index.range(br))).toBe('\n');
    expect(materializeText(index.range(root))).toBe('existing body\n');
  });

  it('keeps partial leaves independent in original and newly added snapshots', () => {
    const text = '&Tab;&amp;nbsp;&amp;#' + '0'.repeat(256) + '32;';
    const boundaries = [0, 1, 4, 5, 8, 13, 16, 128, text.length - 2, text.length];
    for (const start of boundaries) {
      for (const end of boundaries.filter((end) => end >= start)) {
        const html = `<section>${text.slice(0, start)}<span>${text.slice(start, end)}</span>${text.slice(end)}</section>`;
        for (const added of [false, true]) {
          const root = parseForumContentHtml(added ? '<p>original body</p>' : html);
          const index = createForumTextIndex(root);
          const branch = added ? parseForumContentHtml(html).firstChild : root;
          if (!(branch instanceof HTMLElement)) throw new Error('Entity subtree is unavailable');
          if (added) root.appendChild(branch);
          for (const node of [branch, ...branch.querySelectorAll('*')].reverse()) {
            expect(materializeText(index.range(node)), `${added}:${start}:${end}`).toBe(forumNodeText(node));
            expect(index.hasText(node), `${added}:${start}:${end}`).toBe(Boolean(forumNodeText(node).trim()));
          }
        }
      }
    }
  });
});

describe('topic timestamp ordering', () => {
  it.each([sortTopicsByTime, sortTopicsByCreatedAt])('%o sorts known dates across undated entries', (sort) => {
    const topics = [
      { id: 'older', createdAt: '2020-01-01' },
      { id: 'unknown', createdAt: '' },
      { id: 'newer', createdAt: '2026-01-01' }
    ];
    expect(sort(topics).map((item) => item.id)).toEqual(['newer', 'older', 'unknown']);
  });

  it('keeps a timestamp outside the supported calendar unknown', () => {
    expect(toIsoString(9e18)).toBe('');
    expect(toIsoString(1_700_000_000)).toBe('2023-11-14T22:13:20.000Z');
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

describe('HTML escaping', () => {
  it.each([
    ['text', escapeHtmlText, '&amp;&lt;&gt;"\''],
    ['attribute', escapeHtmlAttribute, "&amp;&lt;&gt;&quot;'"],
    ['full', escapeHtmlFully, '&amp;&lt;&gt;&quot;&#39;']
  ] as const)('escapes the exact %s character matrix', (_name, escape, expected) => {
    expect(escape('&<>"\'')).toBe(expected);
    expect(escape('&amp;')).toBe('&amp;amp;');
  });

  it('keeps the existing empty-value conversion', () => {
    expect(escapeHtmlFully(0)).toBe('');
    expect(escapeHtmlFully(null)).toBe('');
  });
});

describe('HTML renderability', () => {
  it('keeps an audio-only detail post renderable before and after sanitization', () => {
    expect(hasRenderableHtmlContent('<audio src="https://media.example/song.mp3"></audio>')).toBe(true);
    expect(hasRenderableHtmlContent('<forum-audio src="https://media.example/song.mp3"></forum-audio>')).toBe(true);
  });
});

describe('plain text excerpts', () => {
  it('retains literal entity and tag text while normalizing whitespace', () => {
    expect(textExcerptFromPlainText('  &#32;\n<x>  ')).toBe('&#32; <x>');
    expect(textExcerptFromPlainText(0)).toBe('0');
    expect(textExcerptFromPlainText(null)).toBe('');
  });

  it('keeps the existing truncation after the appropriate text conversion', () => {
    expect(textExcerptFromPlainText('  abc\n def  ', 4)).toBe('abc...');
    expect(textExcerptFromPlainText(' abc ', 3)).toBe('abc');
    expect(textExcerpt('<b>abc</b> def', 4)).toBe('abc...');
    expect(textExcerpt('<b>&#32; &lt;x&gt;</b>')).toBe('<x>');
  });
});

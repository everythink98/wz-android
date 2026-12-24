import { describe, expect, it, vi } from 'vitest';
import * as forumHtml from './html';
import { domNodeCount } from '../../../tests/helpers/domNodeCount';
import { withHtmlDecodedInputBudget, withHtmlWorkBudget } from '../../../tests/helpers/htmlWorkBudget';
import { withTrackedParseHtml } from '../../../tests/helpers/trackedParseHtml';
import {
  compileForumContent,
  forumContentRowPlainText,
  prepareReplyContent,
  prepareSanitizedForumContent,
  prepareTopicContent,
  requirePreparedForumContent,
  type CompiledForumContent,
  type CompiledForumContentRow,
  type ForumContentLayout,
  type ForumContentAncestorFrame
} from './topicContentSplit';
import { topicOpeningPostAsReply } from './quotedPosts';
import { sanitizeContentHtml } from './contentSanitizer';
import { expectExcludes, expectIncludes } from '../../../tests/unit/checks';
import { createTestTopic } from '../../../tests/helpers/topicFixtures';

const { parseHtml } = forumHtml;

it('plans nodes inserted by a site callback even when their parent omits them from serialized HTML', () => {
  const { contentPlan } = prepareSanitizedForumContent('<br>', {
    source: 'linuxdo',
    role: 'opening',
    baseUrl: 'https://linux.do/',
    topicId: '42',
    afterSanitizeRoot(root) {
      root
        .querySelector('br')!
        .set_content(
          '<aside class="quote" data-topic="42" data-post="3"></aside><img src="https://img.invalid/1.jpg">'
        );
    }
  });
  expect(contentPlan.rows.some((row) => row.type === 'quote' && row.quote.reference.postNumber === 3)).toBe(true);
  expect(contentPlan.previewImages).toHaveLength(1);
});

it('extracts only visible quote previews through invalid wrappers and deep replies', () => {
  const depth = 240;
  const quote = '<aside class="quote" data-topic="42" data-post="5">';
  const html =
    '<aside class="quote" data-post="bad">' +
    (quote + '<blockquote>').repeat(depth) +
    '正文' +
    '</blockquote></aside>'.repeat(depth) +
    '</aside><aside class="quote" data-topic="42" data-post="6"></aside>';
  const { result } = withHtmlWorkBudget(depth * 512, () => compilePost('linuxdo', 'opening', html));
  expect(
    result.rows.flatMap((row) => (row.type === 'quote' ? [[row.quote.reference.postNumber, row.quote.preview]] : []))
  ).toEqual([
    [5, '正文'],
    [6, undefined]
  ]);
});

it('skips nested quote titles in linear work and keeps the outer author', () => {
  const depth = 384;
  const html =
    '<aside class="quote" data-topic="42" data-post="3" data-username="alice"><blockquote>' +
    '<aside class="quote" data-topic="84" data-post="7"><div class="title">Bob:</div><blockquote>'.repeat(depth) +
    '正文' +
    '</blockquote></aside>'.repeat(depth + 1);
  const { result, reads } = withHtmlWorkBudget(5_000_000, () => compilePost('linuxdo', 'opening', html));
  expect(reads).toBeLessThan(depth * 320);
  expect(result.rows.filter((row) => row.type === 'quote')).toMatchObject([
    { quote: { reference: { topicId: '42', postNumber: 3 }, author: { label: 'alice' } } }
  ]);
});

it('keeps a childless quote exposed when the depth limit unwraps its parent', () => {
  const html =
    '<aside>' +
    '<div>'.repeat(70) +
    '<aside class="quote" data-topic="42" data-post="5"><blockquote>正文' +
    '<aside class="quote" data-topic="42" data-post="6"></aside></blockquote></aside>' +
    '</div>'.repeat(70) +
    '</aside>';
  const plan = compilePost('linuxdo', 'opening', html);
  expect(plan.rows.flatMap((row) => (row.type === 'quote' ? [row.quote.reference.postNumber] : []))).toEqual([6]);
});

it('preserves neighboring prose without a complexity notice for empty code or tables', () => {
  const compiled = compilePost(
    'linuxdo',
    'opening',
    '<p>before</p><pre><code></code></pre><table><tbody></tbody></table><p>after</p>'
  );
  const prose = compiled.rows.flatMap((row) => ('html' in row ? [row.html] : [])).join('');
  expectIncludes(prose, 'before', 'after');
  expect(prose).not.toContain('内容过于复杂');
});

it('keeps the label when recompiling old HTML containing a source-supplied reply reference', () => {
  const plan = compilePost(
    'nodeseek',
    'reply',
    '<p><forum-reply-reference data-floor-href="#old">历史文字</forum-reply-reference></p>'
  );
  const prose = plan.rows.flatMap((row) => ('html' in row ? [row.html] : [])).join('');
  expect(prose).toContain('历史文字');
  expect(prose).not.toContain('forum-reply-reference');
});

it('preserves an ordinary compact reply even when a dimension label or stray closing div appears', () => {
  for (const raw of [
    '图片 800x600 1 MB 只是这段文字的开头',
    '<div>图片 800x600 1 MB 只是这段文字的开头</div>',
    '<p>first</p></div><p>last</p>'
  ]) {
    const prepared = prepareSanitizedForumContent(raw, {
      source: 'linuxdo',
      role: 'reply',
      baseUrl: 'https://linux.do/'
    });
    expect(prepared.contentHtml).toContain(raw.includes('first') ? '<p>last</p>' : raw);
  }
});

it.each(['1 &lt; 2', 'plain < unsafe & text', '<img src="https://example.org/image.png" alt="1 < 2">'])(
  'recompiles sanitized text and images consistently: %s',
  (html) => {
    const options = { source: 'linuxdo', role: 'reply' } as const;
    const prepared = prepareSanitizedForumContent(html, { ...options, baseUrl: 'https://linux.do/' });
    const restored = compileForumContent({ html: prepared.contentHtml, ...options });
    expect(restored.previewImages).toEqual(prepared.contentPlan.previewImages);
    expect(restored.rows.map((row) => row.selectionToken)).toEqual(
      prepared.contentPlan.rows.map((row) => row.selectionToken)
    );
  }
);

it('keeps code between top-level text inline and literal when recompiling an opening', () => {
  const options = { source: 'linuxdo', role: 'opening' } as const;
  const prepared = prepareSanitizedForumContent('before <code>@<a href="/u/alice">@alice</a></code> after', {
    ...options,
    baseUrl: 'https://linux.do/'
  });
  expect(prepared.contentPlan.rows.map((row) => row.type)).toEqual(['richText']);
  expect(selectedTexts(prepared.contentPlan.rows)).toEqual(['before @@alice after']);
  expect(compileForumContent({ ...options, html: prepared.contentHtml }).rows).toEqual(prepared.contentPlan.rows);
});

it.each([
  ['linuxdo', 'https://linux.do/u/alice', '@', 'forum-user-mention'],
  ['yaohuo', 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=1', '@', 'forum-user-mention'],
  ['v2ex', 'https://www.v2ex.com/member/alice', '@', 'forum-mention-link'],
  ['nodeseek', 'https://www.nodeseek.com/member?t=alice', '', 'forum-mention-link']
] as const)('keeps the %s user link and its copy text intact on recompilation', (source, href, prefix, className) => {
  const options = { source, role: 'reply', topicId: '42' } as const;
  const prepared = prepareSanitizedForumContent(
    `<p>To ${prefix}<a href="${href}">@alice</a> / <a href="${href}"><em>@alice</em></a></p>`,
    { ...options, baseUrl: href }
  );
  const restored = compileForumContent({ ...options, html: prepared.contentHtml });
  expect(selectedTexts(prepared.contentPlan.rows)).toEqual(['To @alice / @alice']);
  const root = parseHtml(renderedContentRows(prepared.contentPlan)[0].html);
  const link = root.querySelector('a')!;
  expect(link.getAttribute('class')).toBe(className);
  expect(link.getAttribute('href')).toBe(href);
  expect(link.textContent).toBe('@alice');
  expect(root.querySelector('em')?.textContent).toBe('@alice');
  expect(restored.rows).toEqual(prepared.contentPlan.rows);
});

type PostInput = Parameters<typeof compileForumContent>[0];

function compilePost(source: PostInput['source'], role: PostInput['role'], html: PostInput['html']) {
  return compileForumContent({ source, role, html });
}

function compileWithFallback(options: PostInput) {
  const parser = vi.spyOn(forumHtml, 'parseForumContentHtml').mockImplementation(() => {
    throw new Error('parser unavailable');
  });
  try {
    const result = compileForumContent(options);
    expect(parser).toHaveBeenCalled();
    return result;
  } finally {
    parser.mockRestore();
  }
}

function renderedContentRows(compilation: Pick<CompiledForumContent | ForumContentLayout, 'rows'>) {
  return compilation.rows.filter((row): row is Extract<CompiledForumContentRow, { html: string }> => 'html' in row);
}

it.each([
  ['script end tag', '<script>var x = 1;</script/><p>visible</p>'],
  ['style end tag', '<style>.example{color:red}</style unused><p>visible</p>'],
  ['nested script text', '<script><!-- <script>var x = 1;</script>var y = 2;</script><p>visible</p>'],
  ['Word declarations', '<![if !supportLists]><p>visible</p><![endif]>']
])('retains body and selection after a noncanonical %s', (_name, html) => {
  const prepared = prepareSanitizedForumContent(html, {
    baseUrl: 'https://example.invalid/',
    role: 'opening',
    source: 'v2ex'
  });

  expect(prepared.contentHtml).toBe('<p>visible</p>');
  expect(selectedTexts(prepared.contentPlan.rows)).toEqual(['visible']);
});

it('keeps uncommon valued link attributes and comparisons in prepared body content', () => {
  const prepared = prepareSanitizedForumContent(
    '<p>x<y &lt; z <a !flag="boards" +flag="boards" href="/guides/boards">boards</a></p>',
    { baseUrl: 'https://example.invalid/', role: 'opening', source: 'v2ex' }
  );

  const root = parseHtml(prepared.contentHtml);
  expect(root.querySelector('a')?.getAttribute('href')).toBe('https://example.invalid/guides/boards');
  expect(root.querySelector('a')?.textContent).toBe('boards');
  expect(selectedTexts(prepared.contentPlan.rows)).toEqual(['x<y < z boards']);
});

it('keeps a trailing slash belonging to an unquoted image URL in the prepared body', () => {
  const prepared = prepareSanitizedForumContent('<p><img src=https://img.example/path/></p>', {
    baseUrl: 'https://example.invalid/',
    role: 'opening',
    source: 'v2ex'
  });

  expect(prepared.contentPlan.previewImages.map((image) => image.source)).toEqual(['https://img.example/path/']);
});

it('preserves literal unknown entities in the prepared body and Android selection', () => {
  const prepared = prepareSanitizedForumContent('<p>&notanentity; &ampfoo; &copycat;</p>', {
    baseUrl: 'https://example.invalid/',
    role: 'opening',
    source: 'v2ex'
  });

  const expected = '&notanentity; &ampfoo; &copycat;';
  expect(parseHtml(prepared.contentHtml).textContent).toBe(expected);
  expect(selectedTexts(prepared.contentPlan.rows)).toEqual([expected]);
});

it.each(['opening', 'reply', 'quoted-reply', 'accepted-answer', 'signature'] as const)(
  'keeps a Discourse carousel together in %s content with every original in preview order',
  (role) => {
    const images = Array.from(
      { length: 10 },
      (_, index) =>
        `<div class="lightbox-wrapper"><a class="lightbox" href="https://img.example/original-${index}.png"><img alt="slide ${index}" src="https://img.example/thumb-${index}.png" width="230" height="500" referrerpolicy="no-referrer"></a></div>`
    ).join('\n');
    const prepared = prepareSanitizedForumContent(
      `<p>before</p><div class="d-image-grid" data-mode="carousel">${images}</div><p>after</p>`,
      { baseUrl: 'https://linux.do/', role, source: 'linuxdo' }
    );
    const plan = prepared.contentPlan;
    expect(plan.rows.map((row) => row.type)).toEqual(['richText', 'imageGallery', 'richText']);
    const gallery = plan.rows[1];
    if (gallery.type !== 'imageGallery') throw new Error('Expected one carousel row');
    expect(gallery.slides).toHaveLength(10);
    expect(gallery.networkMediaCount).toBeLessThanOrEqual(3);
    expect(gallery.slides.map((slide) => parseHtml(slide).querySelector('img')?.getAttribute('alt'))).toEqual(
      Array.from({ length: 10 }, (_, index) => `slide ${index}`)
    );
    expect(plan.previewImages.map((image) => image.lightboxOriginal)).toEqual(
      Array.from({ length: 10 }, (_, index) => `https://img.example/original-${index}.png`)
    );
    expect(plan.previewImages.every((image) => image.referrerPolicy === 'no-referrer')).toBe(true);
    expect(
      JSON.parse(gallery.selectionToken)
        .prefix.map((run: { text: string }) => run.text)
        .join('')
    ).toContain('slide 9');
  }
);

it('preserves ordinary images and text inside disabled or mixed carousels', () => {
  for (const attributes of [
    '',
    'class="d-image-grid"',
    'class="d-image-grid" data-mode="carousel" data-disabled="true"'
  ]) {
    const plan = compilePost(
      'linuxdo',
      'opening',
      `<div ${attributes}><img src="https://img.example/a.png"><img src="https://img.example/b.png"></div>`
    );
    expect(plan.rows.every((row) => row.type === 'richText')).toBe(true);
    expect(plan.previewImages).toHaveLength(2);
  }
  const mixed = compilePost(
    'linuxdo',
    'opening',
    '<div class="d-image-grid" data-mode="carousel"><img src="https://img.example/a.png"><p>keep this caption</p><img src="https://img.example/b.png"></div>'
  );
  expect(
    renderedContentRows(mixed)
      .map((row) => row.html)
      .join('')
  ).toContain('keep this caption');
  expect(mixed.previewImages).toHaveLength(2);
});

it('keeps every image in bounded ordinary rows when a carousel exceeds the row metadata budget', () => {
  const plan = compilePost(
    'linuxdo',
    'opening',
    '<div class="d-image-grid" data-mode="carousel">' +
      Array.from(
        { length: 100 },
        (_, index) =>
          `<a class="lightbox" href="https://img.example/${index}.png"><img src="https://img.example/${index}.png" alt="slide ${index}"></a>`
      ).join('') +
      '</div>'
  );
  expect(plan.rows.every((row) => row.type !== 'imageGallery' && row.networkMediaCount <= 4)).toBe(true);
  expect(plan.previewImages).toHaveLength(100);
  expect(renderedContentRows(plan).flatMap((row) => parseHtml(row.html).querySelectorAll('img'))).toHaveLength(100);
});

it('recognizes carousel photos without lightbox wrappers as block images', () => {
  const plan = compilePost(
    'linuxdo',
    'reply',
    '<div class="d-image-grid" data-mode="carousel"><img src="https://img.example/a.png" width="230" height="500"><img src="https://img.example/b.png" width="230" height="500"></div>'
  );
  expect(plan.rows.map((row) => row.type)).toEqual(['imageGallery']);
  const gallery = plan.rows[0];
  if (gallery.type !== 'imageGallery') throw new Error('Expected a carousel row');
  expect(gallery.slides.flatMap((html) => parseHtml(html).querySelectorAll('img'))).toHaveLength(2);
});

it.each(['opening', 'reply'] as const)(
  'copies %s code as once-decoded text, including entities cut by child markup',
  (role) => {
    const compilation = compileForumContent({
      html: '<pre><code>&amp;lt;safe&amp;gt;\n&am<span>p;#32;</span></code></pre>',
      source: 'nodeseek',
      role
    });
    const code = compilation.rows.find((row) => row.type === 'codeBlock');
    expect(code?.type === 'codeBlock' ? code.copyText : undefined).toBe('&lt;safe&gt;\n&amp;#32;');
  }
);

it.each(['opening', 'reply'] as const)(
  'preserves code text when %s reference and sticker paragraphs are replaced',
  (role) => {
    for (const prefix of [
      '<a href="/member?t=alice">@alice</a> <a href="/post-2-1#3">#3</a>',
      '<img class="sticker" src="https://www.nodeseek.com/static/image/sticker/1.png">'
    ]) {
      const plan = compileForumContent({
        role,
        source: 'nodeseek',
        html: `<p>${prefix} <pre><code>&lt;safe&gt;\ncode</code></pre></p>`
      });
      const code = plan.rows.find((row) => row.type === 'codeBlock');
      expect(code?.type === 'codeBlock' ? code.copyText : undefined).toBe('<safe>\ncode');
    }
  }
);

it('distinguishes one code block from many inline snippets with linear sibling reads', () => {
  const snippets = Array.from({ length: 512 }, (_, index) => `snippet-${index}`);
  const html =
    '<div> ' +
    snippets.map((snippet) => `<code>${snippet}</code> `).join('') +
    '</div>' +
    '<section> \n<code>one &amp; two</code> </section>';
  const { result, reads } = withHtmlWorkBudget(5_000_000, () =>
    prepareSanitizedForumContent(html, { baseUrl: 'https://www.nodeseek.com/', role: 'opening', source: 'nodeseek' })
  );
  const rows = result.contentPlan.rows;
  expect(rows.filter((row) => row.type === 'codeBlock')).toMatchObject([{ copyText: 'one & two' }]);
  expect(selectedTexts(rows)).toEqual([snippets.join(' '), 'one & two']);
  expect(reads).toBeLessThan(snippets.length * 512);
});

it.each(['p', 'div'])('decodes ordinary %s prose once and preserves selection whitespace', (tag) => {
  const prose = 'a\u200b \r\n \u200bb\n\u200bc\t\t d&nbsp; e';
  const html = ['A  \t  B<br> \t\r\n\f', prose, 'A<br>&nbsp;'].map((text) => `<${tag}>${text}</${tag}>`).join('');
  const { result, units } = withHtmlDecodedInputBudget(1000, () =>
    prepareSanitizedForumContent(html, { baseUrl: 'https://www.nodeseek.com/', role: 'opening', source: 'nodeseek' })
  );
  expect(selectedTexts(result.contentPlan.rows)).toEqual(['A B', 'a\u200bb\u200bc d\u00a0 e', 'A\n\u00a0']);
  expect(units).toBeLessThanOrEqual(html.replace(/<[^>]+>/g, '').length);
});

it.each(['span', 'div'])('bounds selection analysis before copying deeply nested %s content', (tag) => {
  const depth = 2_048;
  const nativeFlatMap = Array.prototype.flatMap;
  let selectionUnitsCopied = 0;
  const flatMap = vi.spyOn(Array.prototype, 'flatMap').mockImplementation(function (
    this: unknown[],
    callback,
    thisArg
  ) {
    const result: unknown[] = Reflect.apply(nativeFlatMap, this, [callback, thisArg]);
    if (
      result.some(
        (item) =>
          item &&
          typeof item === 'object' &&
          'kind' in item &&
          (item.kind === 'atom' || item.kind === 'owner' || item.kind === 'boundary')
      )
    ) {
      selectionUnitsCopied += result.length;
    }
    return result;
  });
  let compilation: CompiledForumContent;
  try {
    compilation = compilePost('nodeseek', 'opening', `<${tag}>x`.repeat(depth) + 'last' + `</${tag}>`.repeat(depth));
  } finally {
    flatMap.mockRestore();
  }
  const copiedText = selectedTexts(compilation.rows).join('');
  expect(copiedText.replace(/\s/g, '')).toContain('x'.repeat(depth) + 'last');
  expect(selectionUnitsCopied).toBeLessThan(depth * 128 + 10_000);
});

it('preserves text order and image previews between separate ANSI report sections', () => {
  const html = sanitizeContentHtml(
    '<p>💻 CPU</p><code class="language-ansi">first</code><p>important explanation</p><img src="https://example.com/proof.png"><p>🌐 Network</p><code class="language-ansi">second</code>',
    'https://www.nodeseek.com/post-1-1'
  );
  const compilation = compileForumContent({ html, role: 'opening', source: 'nodeseek', topicId: '1' });
  const text = selectedTexts(compilation.rows).join('\n');
  expect(text).toMatch(/first[\s\S]*important explanation[\s\S]*second/);
  expect(compilation.previewImages.map((image) => image.source)).toEqual(['https://example.com/proof.png']);
});

it('makes explicit V2EX floors navigable without changing mention text or copy order', () => {
  const compilation = compileForumContent({
    html: '<p>@<a href="https://www.v2ex.com/member/Pipecraft">Pipecraft</a> #6 and @bob # 105.</p>',
    source: 'v2ex',
    role: 'reply',
    topicId: '945124'
  });
  const root = parseHtml(
    renderedContentRows(compilation)
      .map((row) => row.html)
      .join('')
  );
  expect(root.textContent).toBe('@Pipecraft #6 and @bob # 105.');
  expect(root.querySelectorAll('a').map((link) => link.getAttribute('href'))).toEqual([
    'https://www.v2ex.com/member/Pipecraft',
    'https://www.v2ex.com/t/945124',
    'https://www.v2ex.com/member/bob',
    'https://www.v2ex.com/t/945124'
  ]);
  expect(
    root
      .querySelectorAll('a')
      .map((link) => [
        link.textContent,
        link.getAttribute('data-forum-reply-floor'),
        link.getAttribute('data-forum-reply-author')
      ])
  ).toEqual([
    ['@Pipecraft', undefined, undefined],
    ['#6', '6', 'Pipecraft'],
    ['@bob', undefined, undefined],
    ['# 105', '105', 'bob']
  ]);
  expect(root.querySelectorAll('a').map((link) => link.getAttribute('class'))).toEqual([
    'forum-mention-link',
    'forum-floor-link',
    'forum-mention-link',
    'forum-floor-link'
  ]);
});

it('uses the shared mention style for a V2EX member link without a floor', () => {
  const compilation = compileForumContent({
    html: '<p>Thanks @<a href="/member/alice">alice</a>.</p>',
    source: 'v2ex',
    role: 'opening',
    topicId: '945124'
  });
  const root = parseHtml(
    renderedContentRows(compilation)
      .map((row) => row.html)
      .join('')
  );

  expect(root.textContent).toBe('Thanks @alice.');
  expect(root.querySelector('a')?.getAttribute('class')).toBe('forum-mention-link');
});

it('does not trust source navigation attributes when parsing falls back', async () => {
  await withTrackedParseHtml(async (trackedParseHtml) => {
    trackedParseHtml.mockImplementation(() => {
      throw new Error('parser unavailable');
    });
    const { compileForumContent: compileWithFallback } = await import('./topicContentSplit');
    const rows = renderedContentRows(
      compileWithFallback({
        html: '<a class="forum-floor-link" href="https://www.v2ex.com/t/945124" data-forum-reply-floor="6" DATA-FORUM-REPLY-AUTHOR=alice>untrusted</a>',
        role: 'reply',
        source: 'v2ex',
        topicId: '945124'
      })
    );
    expect(rows.map((row) => row.html).join('')).not.toMatch(/data-forum-reply-/i);
    expect(rows.map((row) => row.html).join('')).toContain('untrusted');
  });
});

it('does not infer V2EX targets from code, quoted examples, invalid floors or forged attributes', () => {
  const compilation = compileForumContent({
    html:
      '<p>@alice #0 @bob #1.5 @carol #9007199254740992 #6 @plain</p>' +
      '<pre>@alice #6</pre><blockquote>@alice #6</blockquote>' +
      '<p><code>@alice #6</code><a href="https://example.com" data-forum-reply-floor="6" data-forum-reply-author="alice">#6</a></p>',
    source: 'v2ex',
    role: 'reply',
    topicId: '945124'
  });
  const html = renderedContentRows(compilation)
    .map((row) => row.html)
    .join('');
  expect(html).not.toContain('data-forum-reply-');
  expect(parseHtml(html).textContent).toContain('@alice #0 @bob #1.5 @carol #9007199254740992 #6 @plain');
  const withoutTopic = compilePost('v2ex', 'reply', '<p>@alice #6</p>');
  expect(renderedContentRows(withoutTopic)[0].html).not.toContain('data-forum-reply-');
});

it('binds reused V2EX reply plans to their owning topic', () => {
  const topic = {
    ...createTestTopic('v2ex', '101', { title: 'References' }),
    contentHtml: '<p>opening</p>',
    replies: [{ author: 'bob', contentHtml: '<p>@alice #6</p>', createdAt: '' }]
  };
  const first = prepareTopicContent(topic);
  const repeated = prepareTopicContent(first);
  expect(repeated).toBe(first);
  const second = prepareTopicContent({ ...first, id: '202', url: 'https://www.v2ex.com/t/202' });
  const firstRows = requirePreparedForumContent(first.replies[0].preparedContent, first.replies[0].contentHtml);
  const secondRows = requirePreparedForumContent(second.replies[0].preparedContent, second.replies[0].contentHtml);
  expect(renderedContentRows(firstRows)[0].html).toContain('https://www.v2ex.com/t/101');
  expect(renderedContentRows(secondRows)[0].html).toContain('https://www.v2ex.com/t/202');
});

function selectionToken(row: Pick<CompiledForumContentRow, 'selectionToken'>) {
  return JSON.parse(row.selectionToken) as {
    owners: {
      tape: { at: number; text: string }[];
      text: string;
      trailing: { kind: 'media' | 'separator'; text: string }[];
    }[];
    prefix: { kind: 'media' | 'separator'; text: string }[];
    version: 1;
  };
}

function textOwner(text: string, tape: { at: number; text: string }[] = [], separator = '\n') {
  return { tape, text, trailing: [{ kind: 'separator', text: separator }] };
}

function mediaToken(...labels: string[]) {
  return {
    owners: [],
    prefix: [...labels.map((text) => ({ kind: 'media', text })), { kind: 'separator', text: '\n' }],
    version: 1
  };
}

function selectedTexts(rows: readonly Pick<CompiledForumContentRow, 'selectionToken'>[]) {
  return rows.flatMap((row) => selectionToken(row).owners.map((owner) => owner.text));
}

function imageUrlsInPlannedRow(row: { html?: string }) {
  return parseHtml(row.html || '')
    .querySelectorAll('*')
    .filter((image) => ['img', 'forum-inline-image'].includes(image.rawTagName?.toLowerCase() || ''))
    .map((image) => image.getAttribute('src'));
}

function planForumContent(html: string | undefined, source: 'linuxdo' | 'nodeseek' = 'nodeseek'): { rows: any[] } {
  const compilation = compileForumContent({ html, role: 'opening', source });
  return {
    rows: compilation.rows.flatMap<any>((row) => {
      if (row.type === 'poll' || row.type === 'quote') return [];
      const { selectionToken: _selectionToken, type: _type, ...plannedRow } = row;
      if ('src' in plannedRow) {
        const { src: _src, ...htmlRow } = plannedRow;
        return [htmlRow];
      }
      return [plannedRow];
    })
  };
}

function logicalSliceForTag(
  row: Pick<CompiledForumContentRow, 'ancestorFrames'>,
  kind: 'blockquote' | 'callout' | 'details' | 'list' | 'listItem'
) {
  return row.ancestorFrames.find((frame) => frame.kind === kind);
}

function withoutCompilerBindings(html: string) {
  return html.replace(/\s+data-wz-node="[^"]*"/g, '');
}

function maxElementDepth(html: string) {
  const body = parseHtml(`<body>${html}</body>`).querySelector('body');
  type TestNode = { childNodes?: TestNode[]; rawTagName?: string };
  const pending = (body?.childNodes || []).map((node) => ({
    depth: (node as TestNode).rawTagName ? 1 : 0,
    node: node as TestNode
  }));
  let maxDepth = 0;
  while (pending.length) {
    const current = pending.pop()!;
    maxDepth = Math.max(maxDepth, current.depth);
    const children = current.node.childNodes || [];
    children.forEach((node) => pending.push({ depth: current.depth + (node.rawTagName ? 1 : 0), node }));
  }
  return maxDepth;
}

it.each([
  ['details', '<details open><summary>Title</summary>', '</details>'],
  ['blockquote', '<blockquote>', '</blockquote>'],
  ['list', '<ul><li>', '</li></ul>'],
  [
    'callout',
    '<blockquote data-forum-callout="true" data-forum-callout-type="tip"><div class="forum-callout-title">Title</div><div class="forum-callout-content">',
    '</div></blockquote>'
  ]
])('bounds deep %s ancestors while preserving safe content, media order, and selection', (_kind, opening, closing) => {
  const body =
    '<p>before <a href="https://example.com/link">link</a></p><img src="https://example.com/first.png" alt="first">' +
    '<pre><code>&lt;safe&gt;\ncode</code></pre><table><tr><td>cell</td></tr></table>' +
    '<forum-discourse-poll name="choice"></forum-discourse-poll>' +
    '<img src="https://example.com/second.png" alt="second"><p>after</p>';
  const html = `${opening.repeat(256)}${body}${closing.repeat(256)}`;
  const options = {
    polls: [{ name: 'choice', options: [{ id: 'yes', label: 'Yes' }] }],
    role: 'opening' as const,
    source: 'linuxdo' as const,
    topicId: '1'
  };
  const prepared = prepareSanitizedForumContent(html, { baseUrl: 'https://linux.do/t/1', ...options });
  const plan = requirePreparedForumContent(prepared, prepared.contentHtml, options);
  expect(plan.rows.every((row) => row.ancestorFrames.length <= 64)).toBe(true);
  expect(plan.rows.reduce((count, row) => count + row.ancestorFrames.length, 0)).toBeLessThanOrEqual(16_384);
  expect(plan.rows.filter((row) => row.type === 'poll').map((row) => row.poll.name)).toEqual(['choice']);
  const rendered = renderedContentRows(plan)
    .map((row) => row.html)
    .join('');
  expect(rendered).toContain('https://example.com/link');
  const selected = selectedTexts(plan.rows).join('\n');
  expect(selected).toMatch(/before link[\s\S]*<safe>\ncode[\s\S]*cell[\s\S]*after/);
  expect(plan.previewImages.map((image) => image.source)).toEqual([
    'https://example.com/first.png',
    'https://example.com/second.png'
  ]);
  expect(renderedContentRows(plan).flatMap(imageUrlsInPlannedRow)).toEqual([
    'https://example.com/first.png',
    'https://example.com/second.png'
  ]);
});

it('bounds total semantic ancestors in wide content without dropping the tail', () => {
  const body = Array.from(
    { length: 1000 },
    (_, index) => `<details open><summary>Title ${index}</summary><p>Body ${index}</p></details>`
  ).join('');
  const html = `${'<blockquote>'.repeat(16)}${body}${'</blockquote>'.repeat(16)}`;
  const plan = prepareSanitizedForumContent(html, {
    baseUrl: 'https://linux.do/t/1',
    role: 'reply',
    source: 'linuxdo'
  }).contentPlan;
  expect(plan.rows.reduce((count, row) => count + row.ancestorFrames.length, 0)).toBeLessThanOrEqual(16_384);
  const selected = selectedTexts(plan.rows).join('\n');
  expect(selected.match(/Title \d+/g)).toEqual(Array.from({ length: 1000 }, (_, index) => `Title ${index}`));
  expect(selected.match(/Body \d+/g)).toEqual(Array.from({ length: 1000 }, (_, index) => `Body ${index}`));
});

it('bounds ancestors for empty list items that still produce rows', () => {
  const plan = compilePost('linuxdo', 'opening', `<ul>${'<li></li>'.repeat(10_000)}</ul>`);
  expect(plan.rows.reduce((count, row) => count + row.ancestorFrames.length, 0)).toBeLessThanOrEqual(16_384);
});

it('preserves table cells when their semantic wrappers exceed the content budget', () => {
  const html =
    '<details open><summary>Title</summary>'.repeat(256) +
    '<table><tr><td><blockquote><p>first <a href="https://example.com/link">link</a></p>' +
    '<img src="https://example.com/cell.png" alt="cell"></blockquote></td><td>second</td></tr></table>' +
    '</details>'.repeat(256);
  const plan = prepareSanitizedForumContent(html, {
    baseUrl: 'https://linux.do/t/1',
    role: 'opening',
    source: 'linuxdo'
  }).contentPlan;
  const table = plan.rows.find((row) => row.type === 'table');
  expect(table).toBeDefined();
  const cells = parseHtml(table?.html || '').querySelectorAll('td');
  expect(cells.map((cell) => cell.text)).toEqual(['first link', 'second']);
  expect(cells[0].querySelector('a')?.getAttribute('href')).toBe('https://example.com/link');
  expect(plan.previewImages.map((image) => image.source)).toEqual(['https://example.com/cell.png']);
  const selected = selectedTexts(plan.rows).join('\n');
  expect(selected).toMatch(/first link[\s\S]*second/);
});

it('preserves opening quote metadata without mixing media fallbacks into its text', () => {
  const html =
    '<aside class="quote" data-topic="2" data-post="1">' +
    '<div class="title"><img class="avatar" alt="" width="24" height="24" ' +
    'src="https://cdn.ldstatic.com/user_avatar/linux.do/alice/48/1.png">' +
    '<div class="quote-title__text-content"><a href="https://linux.do/t/topic/2">Quoted topic</a></div></div>' +
    '<blockquote><p>quoted body <img src="https://example.com/quoted.png"> tail</p></blockquote></aside>';
  const options = { role: 'opening', source: 'linuxdo', topicId: '1' } as const;
  const plans = [
    compileForumContent({ html, ...options }),
    prepareSanitizedForumContent(html, { baseUrl: 'https://linux.do/t/1', ...options }).contentPlan
  ];

  for (const plan of plans) {
    expect(plan.rows.find((row) => row.type === 'quote')?.quote).toEqual({
      reference: { source: 'linuxdo', topicId: '2', postNumber: 1 },
      author: {
        label: 'alice',
        avatar: 'https://cdn.ldstatic.com/user_avatar/linux.do/alice/48/1.png'
      },
      preview: 'quoted body tail',
      topicTitle: 'Quoted topic',
      topicUrl: 'https://linux.do/t/topic/2'
    });
    expect(plan.previewImages.map((image) => image.source)).toEqual(['https://example.com/quoted.png']);
    expect(selectedTexts(plan.rows).join('')).toBe('quoted body tail');
  }
});

it('preserves opening quote metadata when its deep semantic body is flattened', () => {
  const html =
    '<details open><summary>Title</summary>'.repeat(256) +
    '<aside class="quote" data-topic="2" data-post="3" data-username="alice">' +
    '<div class="title"><a href="https://linux.do/t/quoted/2/3">Quoted topic</a></div>' +
    '<blockquote><p>quoted body</p></blockquote></aside>' +
    '</details>'.repeat(256);
  const plan = prepareSanitizedForumContent(html, {
    baseUrl: 'https://linux.do/t/1',
    role: 'opening',
    source: 'linuxdo',
    topicId: '1'
  }).contentPlan;
  expect(plan.rows.find((row) => row.type === 'quote')?.quote).toMatchObject({
    reference: { source: 'linuxdo', topicId: '2', postNumber: 3 },
    author: { username: 'alice' },
    preview: 'quoted body',
    topicTitle: 'Quoted topic'
  });
});

it.each([
  ['code', '<pre><code>', '&lt;safe&gt;\ncode', '</code></pre>'],
  ['island', '<forum-link-card href="https://example.com" title="Card">', 'body', '</forum-link-card>']
])('bounds deep nodes inside %s before content analysis', (kind, opening, body, closing) => {
  let sanitizedRoot: ReturnType<typeof parseHtml> | undefined;
  const plan = prepareSanitizedForumContent(
    `${opening}${'<span>'.repeat(1024)}${body}${'</span>'.repeat(1024)}${closing}`,
    {
      afterSanitizeRoot: (root) => {
        sanitizedRoot = root;
      },
      baseUrl: 'https://linux.do/t/1',
      role: 'opening',
      source: 'linuxdo'
    }
  ).contentPlan;
  if (!sanitizedRoot) throw new Error('Expected a sanitized content root.');
  expect(maxElementDepth(sanitizedRoot.toString())).toBeLessThanOrEqual(64);
  if (kind === 'code') expect(plan.rows.find((row) => row.type === 'codeBlock')?.text).toBe('<safe>\ncode');
  else
    expect(
      renderedContentRows(plan)
        .map((row) => row.html)
        .join('')
    ).toContain('<forum-link-card');
});

function rawHtmlStructure(html: string) {
  const voidTags = new Set([
    'area',
    'base',
    'br',
    'col',
    'embed',
    'hr',
    'img',
    'input',
    'link',
    'meta',
    'param',
    'source',
    'track',
    'wbr'
  ]);
  const stack: string[] = [];
  const tagPattern = /<\/?([a-z][a-z0-9-]*)\b[^>]*>/gi;
  let domNodes = 0;
  let maxDepth = 0;
  let balanced = true;
  let consumedLength = 0;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(html))) {
    if (html.slice(consumedLength, match.index).trim()) domNodes += 1;
    const tagName = match[1].toLowerCase();
    consumedLength = tagPattern.lastIndex;
    if (match[0].startsWith('</')) {
      if (stack.at(-1) !== tagName) {
        balanced = false;
      } else {
        stack.pop();
      }
      continue;
    }
    domNodes += 1;
    if (!voidTags.has(tagName) && !/\/\s*>$/.test(match[0])) {
      stack.push(tagName);
      maxDepth = Math.max(maxDepth, stack.length);
    }
  }
  if (html.slice(consumedLength).trim()) domNodes += 1;
  return { balanced: balanced && stack.length === 0, domNodes, maxDepth };
}

function parsedBalancedTable(html: string) {
  const root = parseHtml(html);
  const table = root.querySelector('table');
  expect(table).toBeTruthy();
  expect(table?.toString()).toBe(html);
  expect(table?.querySelectorAll('tbody')).toHaveLength(1);
  return table!;
}

describe('Android topic content splitting', () => {
  it('strips compiler-owned keys without decoding unrelated attribute values again', () => {
    let paragraph: ReturnType<typeof parseHtml> | undefined;
    let attributes: ReturnType<typeof vi.spyOn> | undefined;
    let attributeReads: number;
    try {
      const prepared = prepareSanitizedForumContent(
        '<p title="A &amp; B" data-extra="&lt;keep&gt;" data-wz-node="forged">text</p>',
        {
          baseUrl: 'https://www.nodeseek.com/',
          source: 'nodeseek',
          role: 'opening',
          afterSanitizeRoot: (root) => {
            paragraph = root.querySelector('p')!;
            attributes = vi.spyOn(paragraph, 'attributes', 'get');
          }
        }
      );
      expect(selectedTexts(prepared.contentPlan.rows)).toEqual(['text']);
      expect(paragraph?.getAttribute('title')).toBe('A & B');
      expect(paragraph?.getAttribute('data-extra')).toBe('<keep>');
      expect(paragraph?.getAttribute('data-wz-node')).toBeUndefined();
    } finally {
      attributeReads = attributes?.mock.calls.length ?? -1;
      attributes?.mockRestore();
    }
    expect(attributeReads).toBe(0);
  });

  it.each(['linuxdo', 'nodeseek', 'v2ex', 'yaohuo'] as const)(
    'preserves sanitized text, media and safety for every %s content role',
    (source) => {
      const cases = [
        { html: undefined, text: '', images: [] },
        { html: null, text: '', images: [] },
        { html: '', text: '', images: [] },
        { html: '  ', text: '', images: [] },
        { html: '中文 👩‍💻 &amp; &lt;tag&gt;', text: '中文 👩‍💻 & <tag>', images: [] },
        {
          html: '<p>@<a href="https://www.v2ex.com/member/alice">alice</a> &amp; 中文 👩‍💻</p>',
          text: '@alice & 中文 👩‍💻',
          images: []
        },
        {
          html:
            '<p>before<script>unsafe()</script><a href="javascript:unsafe()">link</a><img src="/image.png" onerror="unsafe()"><b>after</b></p>' +
            '<table><caption>caption</caption><tr><td>A&amp;B</td><td>尾👩‍💻</td></tr></table>' +
            '<pre><code>code &lt; line\nsecond</code></pre>',
          text: 'beforelinkafter caption A&B 尾👩‍💻 code < line second',
          images: ['https://example.com/image.png']
        }
      ];
      for (const role of ['opening', 'reply', 'quoted-reply', 'accepted-answer', 'signature'] as const) {
        for (const { html, text, images } of cases) {
          const prepared = prepareSanitizedForumContent(html, { baseUrl: 'https://example.com/', source, role });
          const selection = selectedTexts(prepared.contentPlan.rows).join('\n').replace(/\s+/gu, ' ').trim();
          expect(selection, `${source}/${role}/${String(html)}`).toBe(text);
          expect(prepared.contentPlan.previewImages.map((image) => image.source)).toEqual(images);
          if (!String(html || '').trim()) expect(prepared.contentPlan.rows).toEqual([]);
          const renderedHtml = renderedContentRows(prepared.contentPlan)
            .map((row) => row.html)
            .join('');
          expect(prepared.contentHtml + renderedHtml).not.toMatch(/<script|javascript:|onerror=|unsafe\(\)/i);
          if (!String(html || '').includes('<')) expect(prepared.contentHtml).toBe(String(html || ''));
        }
      }
    }
  );

  it.each(['linuxdo', 'nodeseek', 'v2ex', 'yaohuo'] as const)(
    'preserves post-sanitizer DOM edits in stored %s content and every compiled role',
    (source) => {
      for (const role of ['opening', 'reply', 'quoted-reply', 'accepted-answer', 'signature'] as const) {
        const steps: string[] = [];
        const prepared = prepareSanitizedForumContent('<p>before</p><img src="/before.png">', {
          baseUrl: 'https://example.com/',
          source,
          role,
          transformRoot: (root) => {
            steps.push('source');
            root.querySelector('p')!.set_content('source');
          },
          afterSanitizeRoot: (root) => {
            steps.push('after');
            root.querySelector('p')!.set_content('after &amp; 👩‍💻');
            root.querySelector('img')!.setAttribute('src', 'https://example.com/after.png');
          }
        });
        expect(steps).toEqual(['source', 'after']);
        expect(prepared.contentHtml).toBe('<p>after &amp; 👩‍💻</p><img src="https://example.com/after.png">');
        expect(selectedTexts(prepared.contentPlan.rows)).toEqual(['after & 👩‍💻']);
        expect(prepared.contentPlan.previewImages.map((image) => image.source)).toEqual([
          'https://example.com/after.png'
        ]);
      }
    }
  );

  it('keeps table captions readable once before the split table and in selection order', () => {
    const tableRows = Array.from(
      { length: 9 },
      (_, index) => `<tr><td>第 ${index + 1} 行</td><td><img src="https://img.invalid/row-${index}.png"></td></tr>`
    ).join('');
    const prepared = prepareSanitizedForumContent(
      `<blockquote><table><caption>表格说明 <a href="/t/2">原帖</a><img src="https://img.invalid/caption.png" alt="说明图片" onerror="bad()"><a href="javascript:bad()">安全文字</a></caption><tbody>${tableRows}</tbody></table></blockquote>`,
      { source: 'v2ex', topicId: '1', role: 'opening', baseUrl: 'https://www.v2ex.com/t/1' }
    );
    const { rows, previewImages } = prepared.contentPlan;
    expect(rows.map((row) => row.type)).toEqual(['richText', 'table', 'table', 'table']);
    const html = renderedContentRows(prepared.contentPlan)
      .map((row) => row.html)
      .join('');
    expect(html.match(/表格说明/g)).toHaveLength(1);
    expect(html).toContain('href="https://www.v2ex.com/t/2"');
    expect(html).not.toMatch(/<caption|javascript:|onerror=/);
    expect(selectedTexts(rows)).toEqual([
      '表格说明 原帖安全文字',
      ...Array.from({ length: 9 }, (_, index) => `第 ${index + 1} 行`)
    ]);
    expect(previewImages.map((image) => image.source)).toEqual([
      'https://img.invalid/caption.png',
      ...Array.from({ length: 9 }, (_, index) => `https://img.invalid/row-${index}.png`)
    ]);
    expect(rows.every((row) => row.ancestorFrames.some((frame) => frame.kind === 'blockquote'))).toBe(true);
    expect(rows.filter((row) => row.type === 'table').map((row) => [row.columns, row.part])).toEqual([
      [2, 'first'],
      [2, 'middle'],
      [2, 'last']
    ]);
  });

  it.each(['opening', 'reply', 'quoted-reply', 'accepted-answer', 'signature'] as const)(
    'preserves authored breaks and inline formatting across different emoji (%s)',
    (role) => {
      const emoji = (index: number) => `<img class="emoji" src="https://img.example/${index}.png" alt=":${index}:">`;
      const run = Array.from({ length: 9 }, (_, i) => emoji(i)).join('');
      const html = `<p>前<strong>${run}</strong>后<br>下一行</p>`;
      const { rows } = compilePost('v2ex', role, html);

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ type: 'richText', networkMediaCount: 9 });
      expect(selectionToken(rows[0]!).owners).toMatchObject([
        { text: '前后\n下一行', tape: Array.from({ length: 9 }, (_, i) => ({ at: 1, text: `:${i}:` })) }
      ]);
      const [row] = renderedContentRows({ rows });
      expect(parseHtml(row!.html).querySelectorAll('strong forum-inline-image')).toHaveLength(9);
      expect(forumContentRowPlainText(row!)).toBe('前:0::1::2::3::4::5::6::7::8:后\n下一行');
    }
  );

  it('labels only uncaptioned emoji and preserves authored alternatives and ordinary inline pictures', () => {
    const { rows } = compilePost(
      'linuxdo',
      'reply',
      '<p>前<img src="https://img.example/emoji/a.png" alt=" " title=" ">' +
        '<img src="https://img.example/b.png" role="emoji">' +
        '<img src="https://img.example/c.png" class="emoji" alt="笑" title="微笑">' +
        '<img src="https://img.example/d.png" class="emoji" title="眨眼">' +
        '<img src="https://img.example/e.png" class="embedded_image" width="16" height="16">后</p>'
    );
    expect(selectionToken(rows[0]!).owners).toMatchObject([
      { text: '前后', tape: ['表情', '表情', '笑', '眨眼', ''].map((text) => ({ at: 1, text })) }
    ]);
    expect(forumContentRowPlainText(rows[0]!)).toBe('前表情表情笑眨眼后');
  });

  it('keeps emoji with adjacent text when previewable images exhaust a row', () => {
    const emoji = '<img src="https://img.example/emoji/joy.png" alt=":joy:">';
    const pictures = Array.from({ length: 5 }, (_, i) => `https://img.example/${i}.webp`);
    const markup = pictures.map((url) => `<img src="${url}">`);
    const html = `<p>${markup.slice(0, 4).join('')}前${emoji.repeat(6)}后${markup[4]}</p>`;
    const plan = compilePost('nodeseek', 'reply', html);

    expect(plan.rows.map((row) => row.networkMediaCount)).toEqual([10, 1]);
    expect(selectedTexts(plan.rows)).toEqual(['前后']);
    expect(plan.previewImages.map((image) => image.source)).toEqual(pictures);
  });

  it.each([
    ['dense paragraph', '前', 41, true],
    ['long paragraph', '前'.repeat(13_000), 1, true],
    ['unwrapped text', '前'.repeat(2_300), 5, false]
  ] as const)('keeps the text and its attachments in one selectable owner for %s', (_, prefix, count, wrapped) => {
    const emoji = '<img class="emoji" src="https://img.example/sob.png" alt=":sob:">';
    const content = prefix + emoji.repeat(count) + '后';
    const { rows } = compilePost('linuxdo', 'reply', wrapped ? `<p>${content}</p>` : content);
    expect(rows.map((row) => row.networkMediaCount)).toEqual([count]);
    expect(forumContentRowPlainText(rows[0]!)).toBe(prefix + ':sob:'.repeat(count) + '后');
  });

  it('bounds large emoji runs by markup size and keeps every attachment in order', () => {
    const urls = Array.from({ length: 1000 }, (_, i) => `https://img.example/emoji/${i}.png`);
    const html = `<p>${urls.map((url) => `<img src="${url}" alt=":joy:">`).join('')}</p>`;
    const rows = renderedContentRows(compilePost('linuxdo', 'reply', html));

    expect(rows.length).toBeGreaterThan(1);
    expect(rows.every((row) => row.networkMediaCount <= 80 && row.html.length <= 16_384)).toBe(true);
    expect(rows.flatMap(imageUrlsInPlannedRow)).toEqual(urls);
    expect(rows.reduce((count, row) => count + row.networkMediaCount, 0)).toBe(urls.length);
  });

  it('keeps a run of emoji in a disclosure title and table cell without replacing either with a notice', () => {
    const emoji = '<img class="emoji" src="https://img.example/sob.png" alt=":sob:" width="20" height="20">';
    const run = emoji.repeat(6);
    const html = `<details><summary>标题${run}</summary><table><tr><td>内容${run}</td></tr></table></details>`;
    const { rows } = compilePost('linuxdo', 'reply', html);
    const [title, table] = rows;
    if (title?.type !== 'disclosureHeader' || table?.type !== 'table') throw new Error('Missing disclosure or table');
    expect(parseHtml(title.titleHtml).querySelectorAll('forum-inline-image')).toHaveLength(6);
    expect(title.networkMediaCount).toBe(6);
    expect(forumContentRowPlainText(title)).toBe('标题' + ':sob:'.repeat(6));
    expect(JSON.parse(title.selectionToken).owners[0]).toMatchObject({
      text: '标题',
      tape: Array.from({ length: 6 }, () => ({ at: 2, text: ':sob:' }))
    });
    expect(parseHtml(table.html).querySelectorAll('td forum-inline-image')).toHaveLength(6);
    expect(table.networkMediaCount).toBe(6);
  });

  it('keeps a linked emoji in the disclosure heading without embedding another action', () => {
    const emoji = '<img class="emoji" src="https://img.example/sob.png" alt=":sob:" width="20" height="20">';
    const title = `&lt;正文&gt;<a href="https://example.com/"><strong>前${emoji}后</strong></a>`;
    const { rows } = compilePost('linuxdo', 'reply', `<details><summary>${title}</summary><p>内容</p></details>`);
    const header = rows[0];
    if (header?.type !== 'disclosureHeader') throw new Error('Missing disclosure heading');
    const rendered = parseHtml(header.titleHtml);
    expect(rendered.querySelectorAll('a')).toHaveLength(0);
    expect(rendered.querySelectorAll('forum-inline-image')).toHaveLength(1);
    expect(forumContentRowPlainText(header)).toBe('<正文>前:sob:后');
  });

  it('keeps same-line image runs in bounded rich-text rows', () => {
    const urls = Array.from({ length: 9 }, (_, index) => `https://img.example/${index}.webp`);
    const pure = compilePost(
      'nodeseek',
      'opening',
      `<p>${urls.map((url) => `<img src="${url}" alt="image">`).join('')}</p>`
    );
    const mixed = compilePost(
      'nodeseek',
      'opening',
      '<p>caption <img src="https://img.example/mixed.webp" alt="mixed"></p>'
    );
    const lightbox = compilePost(
      'nodeseek',
      'opening',
      '<p><a class="lightbox" href="https://img.example/original.webp"><img src="https://img.example/thumb.webp" alt="lightbox"></a></p>'
    );

    expect(pure.rows.map((row) => row.type)).toEqual(['richText', 'richText', 'richText']);
    expect(pure.rows.flatMap((row) => ('html' in row ? urls.filter((url) => row.html.includes(url)) : []))).toEqual(
      urls
    );
    expect(pure.rows.map((row) => ('html' in row ? row.html.match(/<forum-inline-image\b/g)?.length || 0 : 0))).toEqual(
      [4, 4, 1]
    );
    expect(pure.previewImages.map((image) => image.source)).toEqual(urls);
    expect(mixed.rows.map((row) => row.type)).toEqual(['richText']);
    expect(lightbox.rows).toEqual([
      expect.objectContaining({
        type: 'richText',
        html: expect.stringContaining('https://img.example/original.webp')
      })
    ]);
  });

  it('keeps authored standalone image lines ordered across physical rows', () => {
    const urls = Array.from({ length: 5 }, (_, index) => `https://img.example/line-${index}.webp`);
    const compilation = compilePost(
      'nodeseek',
      'opening',
      `<p>${urls.map((url, index) => `<img src="${url}" alt="图${index}">`).join('<br>')}</p>`
    );
    const imagesByRow = renderedContentRows(compilation).map((row) => parseHtml(row.html).querySelectorAll('img'));
    const mediaLabels = compilation.rows
      .map(selectionToken)
      .flatMap((token) => [
        ...token.prefix.filter((atom) => atom.kind === 'media').map((atom) => atom.text),
        ...token.owners.flatMap((owner) => [
          ...owner.tape.map((atom) => atom.text),
          ...owner.trailing.filter((atom) => atom.kind === 'media').map((atom) => atom.text)
        ])
      ]);

    expect(imagesByRow.map((images) => images.length)).toEqual([4, 1]);
    expect(imagesByRow.flat().map((image) => image.getAttribute('src'))).toEqual(urls);
    expect(imagesByRow.flat().map((image) => image.getAttribute('data-forum-flow-image-context'))).toEqual(
      Array(5).fill('standalone')
    );
    expect(mediaLabels).toEqual(['图0', '图1', '图2', '图3', '图4']);
    expect(compilation.previewImages.map((image) => image.source)).toEqual(urls);
  });

  it('keeps an unclassified Yaohuo reply image at its authored text position', () => {
    const text = '妈的，埃塞这边黑小子被中国人带坏了，天天加班，上帝也不见了，就是干，';
    const src = 'https://pic2.ziyuan.wang/user/v2jun/2024/12/FpZEifxiFGs1BWtHjFsk5tJJNKSE_8b6f63437539d.gif';
    const compilation = compilePost(
      'yaohuo',
      'reply',
      `${text}<img src="${src}" class="ubbimg" referrerpolicy="no-referrer">`
    );
    const [row] = renderedContentRows(compilation);

    expect(row).toBeTruthy();
    const imageOffset = row!.html.indexOf('<forum-inline-image');
    expect(imageOffset).toBe(row!.html.indexOf(text) + text.length);
    expect(parseHtml(row!.html).querySelector('forum-inline-image')?.getAttribute('src')).toBe(src);
    expect(selectionToken(row!).owners.find((owner) => owner.text === text)?.tape).toEqual([
      { at: text.length, text: '' }
    ]);
  });

  it('uses the same authored-line image placement across topic roles and sources', () => {
    const roles = ['opening', 'reply', 'quoted-reply', 'accepted-answer', 'signature'] as const;
    const sources = ['linuxdo', 'nodeseek', 'v2ex', 'yaohuo'] as const;

    for (const role of roles) {
      for (const source of sources) {
        const compilation = compileForumContent({
          html:
            '<p>before<img src="https://img.example.com/mixed.png">after</p>' +
            '<p><span> \n <img data-forum-inline-sized="true" src="https://img.example.com/standalone.png"></span></p>' +
            '<p><img src="https://img.example.com/adjacent-a.png"><img src="https://img.example.com/adjacent-b.png"></p>',
          role,
          source
        });
        const html = renderedContentRows(compilation)
          .map((row) => row.html)
          .join('');
        const images = parseHtml(html).querySelectorAll('forum-inline-image, img');
        expect(html, `${source}/${role}`).toContain(
          'before<forum-inline-image src="https://img.example.com/mixed.png">https://img.example.com/mixed.png</forum-inline-image>after'
        );
        expect(
          images.map((image) => image.getAttribute('src')),
          `${source}/${role} order`
        ).toEqual([
          'https://img.example.com/mixed.png',
          'https://img.example.com/standalone.png',
          'https://img.example.com/adjacent-a.png',
          'https://img.example.com/adjacent-b.png'
        ]);
        expect(images.map((image) => image.getAttribute('data-forum-flow-image-context'))).toEqual([
          undefined,
          'standalone',
          undefined,
          undefined
        ]);
        expectExcludes(html, 'data-forum-inline-sized', '<forum-inline-media-line>');
        expect(compilation.previewImages.map((image) => image.source)).toEqual(
          images.map((image) => image.getAttribute('src'))
        );
      }
    }
  });

  it('conserves safe authored content across topic roles and sources while changing presentation', () => {
    const roles = ['opening', 'reply', 'quoted-reply', 'accepted-answer', 'signature'] as const;
    const sources = ['linuxdo', 'nodeseek', 'v2ex', 'yaohuo'] as const;
    const imageUrl = 'https://img.example.com/authored-flow.gif';
    const html =
      `<p>前文<a href="https://example.com/path">链接</a><img src="${imageUrl}"><mark>后文</mark></p>` +
      '<table><tbody><tr><td>表格内容</td></tr></tbody></table>' +
      '<pre><code>代码内容</code></pre>';

    for (const role of roles) {
      for (const source of sources) {
        const compilation = compileForumContent({ html, role, source });
        const renderedRows = renderedContentRows(compilation);
        const renderedHtml = renderedRows.map((row) => row.html).join('');
        const flowImage = parseHtml(renderedHtml).querySelector('forum-inline-image');
        const selectionText = compilation.rows
          .flatMap((row) => selectionToken(row).owners)
          .map((owner) => owner.text)
          .join('\n');

        expect(renderedRows.flatMap(imageUrlsInPlannedRow), `${source}/${role} image`).toEqual([imageUrl]);
        expect(flowImage?.text.trim(), `${source}/${role} fallback`).not.toBe('');
        expect(renderedHtml, `${source}/${role} link`).toContain('href="https://example.com/path"');
        expect(renderedHtml, `${source}/${role} mark`).toContain('<mark>后文</mark>');
        expect(compilation.rows.find((row) => row.type === 'table')?.html, `${source}/${role} table`).toContain(
          '表格内容'
        );
        expect(
          compilation.rows.find((row) => row.type === 'codeBlock'),
          `${source}/${role} code`
        ).toMatchObject({
          text: '代码内容'
        });
        for (const text of ['前文', '链接', '后文', '表格内容', '代码内容']) {
          expect(selectionText, `${source}/${role} selection`).toContain(text);
        }
      }
    }
  });

  it('restores protected emails without changing surrounding text flow, media placeholders or selection', () => {
    const protectedEmail =
      '<span class="__cf_email__" data-cfemail="4230272326273002273a232f322e276c212d2f">[email&nbsp;protected]</span>';
    const html = `<p>前文 [email protected] <a href="https://example.com/path">链接</a><img src="https://img.example.com/flow.png" alt="图片占位"><strong>${protectedEmail}</strong><br>后文</p>`;

    for (const source of ['linuxdo', 'nodeseek', 'v2ex', 'yaohuo'] as const) {
      for (const role of ['opening', 'reply', 'quoted-reply', 'accepted-answer', 'signature'] as const) {
        const options = { baseUrl: 'https://example.com/', source, role };
        const restored = prepareSanitizedForumContent(html, options);
        const plain = prepareSanitizedForumContent(html.replace(protectedEmail, 'reader@example.com'), options);

        expect(restored, `${source}/${role}`).toEqual(plain);
        expect(
          renderedContentRows(restored.contentPlan)
            .map((row) => row.html)
            .join('')
        ).toContain('<forum-inline-image');
        expect(restored.contentPlan.previewImages).toHaveLength(1);
        const text = restored.contentPlan.rows
          .flatMap((row) => selectionToken(row).owners)
          .map((owner) => owner.text)
          .join('');
        expectIncludes(text, '[email protected]', 'reader@example.com');
      }
    }
  });

  it('does not reuse an opening plan when the opening post becomes quoted reply content', () => {
    const contentHtml =
      '<aside class="quote" data-post="8" data-topic="77" data-username="bob"><div class="title">bob:</div><blockquote>preview</blockquote></aside>';
    const topic = prepareTopicContent({
      ...createTestTopic('linuxdo', '42', {
        title: 'Topic',
        url: 'https://linux.do/t/topic/42',
        createdAt: '2026-08-15T00:00:00.000Z'
      }),
      contentHtml,
      replies: []
    });
    const openingPlan = requirePreparedForumContent(topic.preparedContent, topic.contentHtml, {
      role: 'opening',
      source: topic.source,
      topicId: topic.id
    });

    const quotedReply = prepareReplyContent(topicOpeningPostAsReply(topic), topic.source, 'quoted-reply');
    const quotedPlan = requirePreparedForumContent(quotedReply.preparedContent, quotedReply.contentHtml, {
      role: 'quoted-reply',
      source: topic.source
    });

    expect(openingPlan.rows.map((row) => row.type)).toEqual(['quote']);
    expect(quotedReply.preparedContent).not.toBe(topic.preparedContent);
    expect(quotedPlan.rows.length).toBeGreaterThan(0);
    expect(quotedPlan.rows.every((row) => row.type === 'richText')).toBe(true);
    expect(quotedPlan.rows[0]).toMatchObject({ html: expect.stringContaining('preview') });
  });

  it('compiles nested opening quotes and polls into ordered typed parent rows', () => {
    const poll = { name: 'choice', options: [{ id: 'a', label: 'A' }] };
    const html =
      '<section><p>before</p><div><aside class="quote" data-post="8" data-topic="77" data-username="bob"><div class="title">bob:</div><blockquote>preview</blockquote></aside></div><p>after</p></section>' +
      '<forum-discourse-poll name="choice"></forum-discourse-poll><p>end</p>';

    const compilation = compileForumContent({
      html,
      polls: [poll],
      role: 'opening',
      source: 'linuxdo',
      topicId: '77'
    });

    expect(compilation.rows.map((row) => row.type)).toEqual(['richText', 'quote', 'richText', 'poll', 'richText']);
    expect(compilation.rows[1]).toMatchObject({
      type: 'quote',
      quote: {
        author: { label: 'bob', username: 'bob' },
        preview: 'preview',
        reference: { postNumber: 8, source: 'linuxdo', topicId: '77' }
      }
    });
    expect(selectionToken(compilation.rows[1])).toEqual({
      owners: [textOwner('preview')],
      prefix: [],
      version: 1
    });
    expect(compilation.rows[3]).toEqual(expect.objectContaining({ poll, type: 'poll' }));
  });

  it('lifts a nested poll marker to its original parent-row position', () => {
    const poll = { name: 'choice', options: [{ id: 'a', label: 'A' }] };
    const html =
      '<section><p>before</p><div><forum-discourse-poll name="choice"></forum-discourse-poll></div><p>after</p></section>';

    const compilation = compileForumContent({ html, polls: [poll], role: 'reply', source: 'linuxdo' });

    expect(compilation.rows.map((row) => row.type)).toEqual(['richText', 'poll', 'richText']);
    expect(compilation.rows[0]?.type === 'richText' ? withoutCompilerBindings(compilation.rows[0].html) : '').toBe(
      '<div class="forum-reply-content"><section><p>before</p></section></div>'
    );
    expect(compilation.rows[1]).toMatchObject({ poll, type: 'poll' });
    expect(compilation.rows[2]?.type === 'richText' ? withoutCompilerBindings(compilation.rows[2].html) : '').toBe(
      '<div class="forum-reply-content"><section><p>after</p></section></div>'
    );
  });

  it('compiles NodeSeek opening and reply polls at their marker position', () => {
    const poll = { id: '3028', options: [{ id: 'a', label: 'A' }] };
    const html = '<p>投票前</p><forum-nodeseek-poll id="3028"></forum-nodeseek-poll><p>投票后</p>';

    for (const role of ['opening', 'reply'] as const) {
      const rows = compileForumContent({ html, polls: [poll], role, source: 'nodeseek' }).rows;

      expect(rows.map((row) => row.type)).toEqual(['richText', 'poll', 'richText']);
      expect(rows[1]).toMatchObject({ poll, type: 'poll' });
    }
  });

  it.each(['caption', 'cell'] as const)('keeps a table caption and its %s poll exactly once', (placement) => {
    const poll = { name: 'choice', options: [{ id: 'a', label: 'A' }] };
    const marker = '<forum-discourse-poll name="choice"></forum-discourse-poll>';
    const compilation = compileForumContent({
      html: `<table><caption>caption-before<img src="https://img.invalid/caption.png">${placement === 'caption' ? marker : ''}caption-after</caption><tbody><tr><td>cell-before${placement === 'cell' ? marker : ''}cell-after</td></tr></tbody></table>`,
      polls: [poll],
      role: 'reply',
      source: 'linuxdo'
    });
    const html = renderedContentRows(compilation)
      .map((row) => row.html)
      .join('');
    expect(compilation.rows.filter((row) => row.type === 'poll')).toHaveLength(1);
    expect(html.match(/caption-before/g)).toHaveLength(1);
    expect(html.match(/caption-after/g)).toHaveLength(1);
    expect(parseHtml(html).querySelectorAll('[src="https://img.invalid/caption.png"]')).toHaveLength(1);
    expect(compilation.previewImages.map((image) => image.source)).toEqual(['https://img.invalid/caption.png']);
    expect(html).not.toContain('<caption');
    expect(selectedTexts(compilation.rows).join('')).toBe('caption-beforecaption-aftercell-beforecell-after');
    const ordered = compilation.rows
      .map((row) =>
        row.type === 'poll'
          ? 'POLL'
          : selectionToken(row)
              .owners.map((owner) => owner.text)
              .join('')
      )
      .join('');
    expect(ordered).toBe(
      placement === 'caption'
        ? 'caption-beforePOLLcaption-aftercell-beforecell-after'
        : 'caption-beforecaption-aftercell-beforePOLLcell-after'
    );
  });

  it('preserves poll order when a typed marker appears inside a table cell', () => {
    const poll = { name: 'choice', options: [{ id: 'a', label: 'A' }] };
    const html =
      '<p>before</p><table><tbody><tr><td>cell-before<forum-discourse-poll name="choice"></forum-discourse-poll>cell-after</td></tr></tbody></table><p>end</p>';

    const compilation = compileForumContent({ html, polls: [poll], role: 'reply', source: 'linuxdo' });
    const orderedContent = compilation.rows.map((row) =>
      row.type === 'poll'
        ? 'POLL'
        : row.type === 'quote'
          ? 'QUOTE'
          : 'html' in row
            ? parseHtml(row.html).text
            : 'text' in row
              ? row.text
              : ''
    );

    expect(compilation.rows.map((row) => row.type)).toEqual(['richText', 'richText', 'poll', 'richText', 'richText']);
    expect(orderedContent).toEqual(['before', 'cell-before', 'POLL', 'cell-after', 'end']);
  });

  it('fail-closes an opaque island instead of moving its typed marker to the end', () => {
    const poll = { name: 'choice', options: [{ id: 'a', label: 'A' }] };
    const html =
      '<p>before</p><forum-link-card href="https://example.com"><span>island-before</span><forum-discourse-poll name="choice"></forum-discourse-poll><span>island-after</span></forum-link-card><p>after</p>';

    const compilation = compileForumContent({ html, polls: [poll], role: 'reply', source: 'linuxdo' });
    const orderedContent = compilation.rows.map((row) =>
      row.type === 'poll'
        ? 'POLL'
        : row.type === 'quote'
          ? 'QUOTE'
          : 'html' in row
            ? parseHtml(row.html).text
            : 'text' in row
              ? row.text
              : ''
    );

    expect(compilation.rows.map((row) => row.type)).toEqual(['richText', 'richText', 'poll', 'richText']);
    expect(orderedContent).toEqual(['before', '内容过于复杂，请在原站查看。', 'POLL', 'after']);
    expect(renderedContentRows(compilation).every((row) => !row.html.includes('forum-link-card'))).toBe(true);
  });

  it('preserves ancestor identity, disclosure, and ordered-list continuation around typed rows', () => {
    const poll = { name: 'choice', options: [{ id: 'a', label: 'A' }] };
    const html =
      '<details id="panel" name="shared" open><summary>Title</summary><ol id="steps" start="7"><li id="entry">before<forum-discourse-poll name="choice"></forum-discourse-poll>after</li><li>tail</li></ol></details>';

    const rows = compileForumContent({ html, polls: [poll], role: 'reply', source: 'linuxdo' }).rows;
    expect(rows.map((row) => row.type)).toEqual(['disclosureHeader', 'richText', 'poll', 'richText', 'richText']);
    expect(rows[0]).toMatchObject({
      defaultExpanded: true,
      disclosureKind: 'details',
      part: 'first',
      semanticId: 'node-0',
      titleLabel: 'Title'
    });
    expect(rows.slice(1).map((row) => row.ancestorFrames.map((frame) => `${frame.kind}:${frame.semanticId}`))).toEqual([
      ['details:node-0', 'list:node-0.1', 'listItem:node-0.1.0'],
      ['details:node-0', 'list:node-0.1', 'listItem:node-0.1.0'],
      ['details:node-0', 'list:node-0.1', 'listItem:node-0.1.0'],
      ['details:node-0', 'list:node-0.1', 'listItem:node-0.1.1']
    ]);
    expect(rows.flatMap((row) => ('html' in row ? [parseHtml(row.html).text] : [])).join('')).toContain(
      'beforeaftertail'
    );
    expect(rows.every((row) => !('html' in row) || !row.html.includes('data-wz-'))).toBe(true);
  });

  it('keeps one disclosure group when both sides of a typed row need further planning', () => {
    const poll = { name: 'choice', options: [{ id: 'a', label: 'A' }] };
    const images = (prefix: string) =>
      Array.from({ length: 5 }, (_, index) => `<img src="https://img.example/${prefix}-${index}.webp">`).join('');
    const html = `<details id="panel"><summary>Title</summary><p>${images(
      'before'
    )}</p><forum-discourse-poll name="choice"></forum-discourse-poll><p>${images('after')}</p></details>`;

    const rows = compileForumContent({ html, polls: [poll], role: 'reply', source: 'linuxdo' }).rows;
    expect(rows.map((row) => row.type)).toEqual([
      'disclosureHeader',
      'richText',
      'richText',
      'poll',
      'richText',
      'richText'
    ]);
    expect(rows[0]).toMatchObject({ defaultExpanded: false, semanticId: 'node-0', type: 'disclosureHeader' });
    expect(rows.slice(1).map((row) => row.ancestorFrames.find((frame) => frame.kind === 'details'))).toEqual([
      expect.objectContaining({ part: 'middle', semanticId: 'node-0' }),
      expect.objectContaining({ part: 'middle', semanticId: 'node-0' }),
      expect.objectContaining({ part: 'middle', semanticId: 'node-0' }),
      expect.objectContaining({ part: 'middle', semanticId: 'node-0' }),
      expect.objectContaining({ part: 'last', semanticId: 'node-0' })
    ]);
  });

  it('projects a native video with its poster and Referrer policy', () => {
    const compilation = compilePost(
      'yaohuo',
      'reply',
      '<forum-video src="https://media.example/video.mp4" poster="https://media.example/poster.webp" referrerpolicy="no-referrer"></forum-video>'
    );

    expect(compilation.rows).toEqual([
      expect.objectContaining({
        poster: 'https://media.example/poster.webp',
        referrerPolicy: 'no-referrer',
        src: 'https://media.example/video.mp4',
        type: 'video'
      })
    ]);
  });

  it('keeps native video rows ordered around a typed poll marker', () => {
    const poll = { name: 'choice', options: [{ id: 'yes', label: 'Yes' }] };
    const compilation = compileForumContent({
      html: '<forum-video src="https://media.example/before.mp4"></forum-video><forum-discourse-poll name="choice"></forum-discourse-poll><forum-video src="https://media.example/after.mp4"></forum-video>',
      polls: [poll],
      role: 'reply',
      source: 'linuxdo'
    });

    expect(compilation.rows.map((row) => row.type)).toEqual(['video', 'poll', 'video']);
    expect(compilation.rows.flatMap((row) => (row.type === 'video' ? [row.src] : []))).toEqual([
      'https://media.example/before.mp4',
      'https://media.example/after.mp4'
    ]);
  });

  it('keeps adjacent native videos as separate atomic semantic rows', () => {
    const compilation = compilePost(
      'linuxdo',
      'opening',
      Array.from(
        { length: 5 },
        (_, index) => `<forum-video src="https://media.example/${index}.mp4"></forum-video>`
      ).join('')
    );

    expect(compilation.rows.map((row) => row.type)).toEqual(Array.from({ length: 5 }, () => 'video'));
    expect(compilation.rows.flatMap((row) => (row.type === 'video' ? [row.src] : []))).toEqual(
      Array.from({ length: 5 }, (_, index) => `https://media.example/${index}.mp4`)
    );
  });

  it.each(['opening', 'reply', 'quoted-reply', 'accepted-answer'] as const)(
    'keeps native audio atomic and ordered in %s detail content',
    (role) => {
      const rows = renderedContentRows(
        compileForumContent({
          html: '<p>before</p><forum-audio src="https://media.example/song.mp3"><a href="https://media.example/song.mp3">open</a></forum-audio><p>after</p>',
          role,
          source: 'linuxdo'
        })
      );

      expect(rows).toHaveLength(3);
      expect(rows[0]?.html).toContain('before');
      expect(rows[1]?.html).toContain('<forum-audio src="https://media.example/song.mp3">');
      expect(rows[1]?.networkMediaCount).toBe(1);
      expect(rows[2]?.html).toContain('after');
    }
  );

  it('preserves 1000 alternating text and poll rows', () => {
    const poll = { name: 'choice', options: [{ id: 'yes', label: 'Yes' }] };
    const html = Array.from(
      { length: 1_000 },
      (_, index) => `<span>part-${index}</span><forum-discourse-poll name="choice"></forum-discourse-poll>`
    ).join('');

    const compilation = compileForumContent({ html, polls: [poll], role: 'reply', source: 'linuxdo' });

    expect(compilation.rows).toHaveLength(2_000);
    expect(compilation.rows.filter((row) => row.type === 'richText')).toHaveLength(1_000);
    expect(compilation.rows.filter((row) => row.type === 'poll')).toHaveLength(1_000);
  });

  it('bounds over-deep opening quote candidates', () => {
    const html = `${'<aside>'.repeat(1_000)}body${'</aside>'.repeat(1_000)}`;

    const compilation = compileForumContent({
      html,
      role: 'opening',
      source: 'linuxdo',
      topicId: '42'
    });
    const rows = renderedContentRows(compilation);

    expect(compilation.rows.every((row) => row.type === 'richText')).toBe(true);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.html.length <= 16_384)).toBe(true);
    expect(rows.every((row) => maxElementDepth(row.html) <= 64)).toBe(true);
  });

  it('keeps a 2000-image paragraph ordered while bounding every planned row', () => {
    const sourceUrls = Array.from({ length: 2000 }, (_, index) => `https://img.example/${index}.webp`);
    const html = `<p>${sourceUrls.map((src, index) => `<img src="${src}" alt="image-${index}">`).join('')}</p>`;

    const urlsByRow = planForumContent(html).rows.map(imageUrlsInPlannedRow);
    expect(urlsByRow).toHaveLength(500);
    expect(urlsByRow.every((urls) => urls.length <= 4)).toBe(true);
    expect(urlsByRow.flat()).toEqual(sourceUrls);
  });

  it.each([
    { label: 'sticker', wrapper: 'forum-sticker-row', tag: 'forum-sticker', attrs: '', size: '', perRow: [4, 4, 1] },
    {
      label: 'emoji',
      wrapper: 'forum-inline-media-line',
      tag: 'forum-inline-image',
      attrs: ' class="emoji"',
      size: ' width="20" height="20"',
      perRow: [9]
    }
  ])('counts every $tag source without charging text-only labels', ({ label, wrapper, tag, attrs, size, perRow }) => {
    const urls = Array.from({ length: 9 }, (_, i) => `https://img.example/${label}-${i}.webp`);
    const media = urls.map(
      (src, i) => `<${tag}${attrs}${size} src="${src}" alt="${label}-${i}">${label}-${i}</${tag}>`
    );
    const html = `<${wrapper}>${media.join('')}<${tag}${attrs} alt="local-emoji">local-emoji</${tag}></${wrapper}>`;
    const planned = renderedContentRows(compilePost('nodeseek', 'opening', html));
    const rows = planned.map((row) => parseHtml(row.html));
    const sources = rows.map((root) =>
      root
        .querySelectorAll(tag)
        .map((node) => node.getAttribute('src'))
        .filter(Boolean)
    );
    expect(sources.map((row) => row.length)).toEqual(perRow);
    expect(planned.map((row) => row.networkMediaCount)).toEqual(perRow);
    expect(sources.flat()).toEqual(urls);
    expect(rows.map((row) => row.text).join('')).toContain('local-emoji');
  });

  it('preserves ordinary safe HTML as one unchanged row', () => {
    const html = '<p class="message">ordinary <strong>formatted</strong> content</p>';

    expect(planForumContent(html)).toEqual({
      rows: [
        {
          ancestorFrames: [],
          html,
          keySuffix: 'node-0:0',
          networkMediaCount: 0,
          part: 'only',
          segmentIndex: 0,
          semanticId: 'node-0'
        }
      ]
    });
  });

  it('preserves an ordinary table byte-for-byte', () => {
    const html =
      '<table class="comparison"><tbody><tr><th>Name</th><th>Value</th></tr><tr><td>Alpha</td><td>1</td></tr></tbody></table>';

    const plan = planForumContent(html);

    expect(plan.rows).toHaveLength(1);
    expect(plan.rows[0]?.html).toBe(html);
    expect(plan.rows[0]?.part).toBe('only');
  });

  it('keeps oversized code in one complete semantic owner', () => {
    const sourceLines = Array.from({ length: 240 }, (_, index) => `line-${index + 1}:${'x'.repeat(90)}\n`);
    const rows = compilePost('linuxdo', 'reply', `<pre>${sourceLines.join('')}</pre>`).rows;
    const codeRows = rows.filter(
      (row): row is Extract<CompiledForumContentRow, { type: 'codeBlock' }> => row.type === 'codeBlock'
    );

    expect(codeRows).toHaveLength(1);
    expect(codeRows[0]).toMatchObject({
      copyText: sourceLines.join(''),
      part: 'only',
      segmentIndex: 0,
      semanticId: 'node-0',
      text: sourceLines.join('')
    });
  });

  it('keeps a standalone block code element as one typed owner without stealing inline code', () => {
    const blockText = Array.from({ length: 240 }, (_, index) => `block-${index + 1}\n`).join('');
    for (const role of ['opening', 'reply'] as const) {
      const blockRows = compileForumContent({
        html: `<code>${blockText}</code>`,
        role,
        source: 'linuxdo'
      }).rows;
      expect(blockRows).toHaveLength(1);
      expect(blockRows[0]).toMatchObject({
        copyText: blockText,
        part: 'only',
        segmentIndex: 0,
        text: blockText,
        type: 'codeBlock'
      });
    }
    const inlineRows = compilePost('linuxdo', 'reply', '<p>before <code>inline</code> after</p>').rows;

    expect(inlineRows).toHaveLength(1);
    expect(inlineRows[0]).toMatchObject({ type: 'richText' });
  });

  it('compiles one ordered UTF-16 selection tape without reparsing row HTML', () => {
    const rows = compilePost(
      'nodeseek',
      'opening',
      '<p>A\ud83d\ude00e\u0301<img class="emoji" width="20" height="20" src="https://img.example/emoji.png" alt="笑">B' +
        '<img class="emoji" width="20" height="20" src="https://img.example/unlabelled.png"></p>' +
        '<h3>配置</h3>' +
        '<table><tbody><tr><th>CPU</th><th>规格</th></tr><tr><td>核心</td><td>1 核<img src="https://img.example/chip.png" title="芯片"></td></tr></tbody></table>' +
        '<forum-sticker-row><forum-sticker src="https://img.example/sticker.webp" title="贴纸">ignored</forum-sticker></forum-sticker-row>' +
        '<pre>const face = "\ud83d\ude00";\n</pre><p>尾声</p>'
    ).rows;

    expect(rows.map((row) => row.type)).toEqual(['richText', 'table', 'richText', 'codeBlock', 'richText']);
    expect(selectionToken(rows[0])).toEqual({
      owners: [
        textOwner('A\ud83d\ude00e\u0301B', [
          { at: 5, text: '笑' },
          { at: 6, text: '表情' }
        ]),
        textOwner('配置')
      ],
      prefix: [],
      version: 1
    });
    expect(selectionToken(rows[1]).owners).toEqual([
      textOwner('CPU', [], '\t'),
      textOwner('规格'),
      textOwner('核心', [], '\t'),
      textOwner('1 核', [{ at: 3, text: '芯片' }])
    ]);
    expect(selectionToken(rows[2])).toEqual(mediaToken('贴纸'));
    expect(selectionToken(rows[3]).owners).toEqual([textOwner('const face = "\ud83d\ude00";\n')]);
    expect(selectionToken(rows[4]).owners).toEqual([textOwner('尾声')]);
  });

  it.each([
    [
      'keeps the two visible newlines from three trailing breaks in one text owner',
      '<p><font size="6">论坛总规则</font><br><br><br></p>',
      '论坛总规则\n\n'
    ],
    [
      'keeps a visible trailing newline inside nested legacy inline tags',
      '<p><font size="6"><span>论坛总规则<br><br></span></font></p>',
      '论坛总规则\n'
    ],
    ['collapses only the final break at the root text owner boundary', '普通规则正文<br><br>', '普通规则正文\n']
  ])('%s', (_name, html, expected) => {
    const [row] = compilePost('yaohuo', 'opening', html).rows;
    expect(selectionToken(row).owners[0]?.text).toBe(expected);
  });

  it('collapses a break that becomes terminal only after physical row splitting', () => {
    const images = Array.from(
      { length: 5 },
      (_, index) => `<img src="https://img.example/${index}.webp" alt="图${index}">`
    );
    const rows = compilePost(
      'yaohuo',
      'opening',
      `<div>正文${images.slice(0, 4).join('')}<br>${images[4]}尾声</div>`
    ).rows;

    expect(rows).toHaveLength(2);
    expect(rows[0] && 'html' in rows[0] ? rows[0].html : '').toMatch(/<br><\/div>$/);
    expect(selectionToken(rows[0]).owners[0]?.text).toBe('正文');
    expect(selectionToken(rows[1]).owners[0]?.text).toBe('尾声');
  });

  it('records inline and block formula source in the version 1 media tape', () => {
    const rows = compilePost(
      'linuxdo',
      'opening',
      '<p>before <forum-math-inline>\\mathsf{A}</forum-math-inline> after</p>' +
        '<forum-math-block>x=1\\tag{1}</forum-math-block><p>end</p>'
    ).rows;

    expect(selectionToken(rows[0])).toEqual({
      owners: [textOwner('before  after', [{ at: 'before '.length, text: '\\mathsf{A}' }])],
      prefix: [],
      version: 1
    });
    expect(selectionToken(rows[1])).toEqual(mediaToken('x=1\\tag{1}'));
    expect(rows).toHaveLength(3);
    expect(selectionToken(rows[2])).toMatchObject({ owners: [{ text: 'end' }], version: 1 });
  });

  it('keeps inline sticker paragraphs as selection block boundaries', () => {
    const rows = compilePost(
      'nodeseek',
      'opening',
      '<forum-inline-media-line>first <forum-sticker src="https://img.example/a.webp" alt="A">A</forum-sticker></forum-inline-media-line>' +
        '<forum-inline-media-line>second <forum-sticker src="https://img.example/b.webp" alt="B">B</forum-sticker></forum-inline-media-line>'
    ).rows;
    const owners = rows.flatMap((row) => selectionToken(row).owners);
    expect(owners.map((owner) => owner.text)).toEqual(['first', 'second']);
    expect(owners[0]?.trailing).toContainEqual({ kind: 'separator', text: '\n' });
  });

  it.each(['opening', 'reply'] as const)(
    'keeps image lines and authored blank lines when copying %s content',
    (role) => {
      const image =
        '<span><a href="https://img.example/a.png"><img alt="图" src="https://img.example/a.png"></a></span>';
      for (const lines of [1, 2, 3]) {
        const breaks = '<br>\n'.repeat(lines);
        const html = `<p>前文${breaks}${image}${breaks}${image}${breaks}后文</p>`;
        const { rows } = compilePost('nodeseek', role, html);
        expect(rows.map(forumContentRowPlainText).join('\n')).toBe(
          ['前文', '图', '图', '后文'].join('\n'.repeat(lines))
        );
      }
    }
  );

  function largeSticker(alt: string) {
    return `<img class="sticker" width="120" height="99" alt="${alt}" src="https://www.nodeseek.com/static/image/smiley/xhj032.png">`;
  }

  it.each(['opening', 'reply'] as const)('copies only authored breaks around large stickers in a %s', (role) => {
    const sticker = largeSticker('笑');
    for (const before of ['', '<br>']) {
      for (const after of ['', '<br>']) {
        const { rows } = compilePost('nodeseek', role, `<p>左${before}${sticker}${after}右</p>`);
        expect(rows.map(forumContentRowPlainText).join('')).toBe(`左${before && '\n'}笑${after && '\n'}右`);
      }
    }
  });

  describe.each(['opening', 'reply'] as const)('copies stickers across row splits in a %s', (role) => {
    const image = largeSticker('X');
    const video =
      '<forum-video-sticker class="sticker" src="https://www.nodeseek.com/static/image/sticker/emoji/00.webm" ' +
      'data-fallback-src="https://www.nodeseek.com/static/image/sticker/emoji/00.png" alt="Y" width="100" height="100"></forum-video-sticker>';
    const videoSource =
      '<video class="sticker" alt="Y" width="100" height="100"><source src="https://www.nodeseek.com/static/image/sticker/emoji/00.webm"></video>';
    const options = { baseUrl: 'https://www.nodeseek.com/post-1-1', source: 'nodeseek', role, topicId: '1' } as const;
    for (const [alt, sticker] of Object.entries({ X: image, Y: videoSource })) {
      it.each([
        ['\u3000', '\u3000'],
        ['&#x3000;', '\u3000'],
        ['\u00a0', '\u00a0'],
        ['&nbsp;', '\u00a0']
      ])(`keeps non-collapsible spaces %j around ${alt}`, (gap, space) => {
        const { contentPlan } = prepareSanitizedForumContent(`<p>左${gap}${sticker}${gap}右</p>`, options);
        expect(contentPlan.rows.map(forumContentRowPlainText).join('')).toBe(`左${space}${alt}${space}右`);
      });
      it.each([0, 1, 2])(`keeps %i line breaks before ${alt} at a physical row boundary`, (lines) => {
        const count = alt === 'X' ? 4 : 2;
        const html = `<p>左${sticker.repeat(count)}中${'<br>'.repeat(lines)}${sticker}右</p>`;
        const { contentPlan } = prepareSanitizedForumContent(html, options);
        expect(contentPlan.rows).toHaveLength(2);
        // Block stickers are prefix/trailing runs. Native copy concatenates rows without trimming each one.
        const copied = contentPlan.rows
          .map(selectionToken)
          .flatMap(({ prefix, owners }) => [...prefix, ...owners.flatMap((owner) => [owner, ...owner.trailing])])
          .map((run) => run.text)
          .join('');
        expect(copied.trim()).toBe(`左${alt.repeat(count)}中${'\n'.repeat(lines)}${alt}右`);
      });
      for (const tag of ['strong', 'em', 'a']) {
        it.each(['', ' ', '\n'])(`keeps the break before ${alt} inside ${tag} with indentation %j`, (indent) => {
          const open = tag === 'a' ? '<a href="https://www.nodeseek.com/">' : `<${tag}>`;
          const html = `<p>${open}左<br>${indent}${sticker}</${tag}>右</p>`;
          const { contentPlan } = prepareSanitizedForumContent(html, options);
          expect(contentPlan.rows.map(forumContentRowPlainText).join('')).toBe(`左\n${alt}右`);
        });
      }
    }
    it.each(['&#32;', '<em> </em>'])('ignores encoded or formatted indentation %j before a sticker', (indent) => {
      const { rows } = compilePost('nodeseek', role, `<p><strong>左<br>${indent}${image}</strong>右</p>`);
      expect(rows.map(forumContentRowPlainText).join('')).toBe('左\nX右');
    });
    it('keeps a formatted break after a sticker with trailing whitespace', () => {
      const { rows } = compilePost('nodeseek', role, `<p>左<strong>${image} <br>${image}</strong>右</p>`);
      expect(rows.map(forumContentRowPlainText).join('')).toBe('左X\nX右');
    });
    for (const [alt, markup] of Object.entries({ X: image, Y: video, XY: image + video })) {
      it.each([1, 4, 5, 9])(`preserves spaces and line breaks around %i groups of ${alt}`, (count) => {
        for (const left of ['<br>', ' ']) {
          for (const right of ['<br>', ' ']) {
            const { rows } = compilePost('nodeseek', role, `<p>左${left}${markup.repeat(count)}${right}右</p>`);
            const expected = `左${left}${alt.repeat(count)}${right}右`.replaceAll('<br>', '\n');
            expect(rows.map(forumContentRowPlainText).join('')).toBe(expected);
          }
        }
      });
    }
  });

  it.each(['opening', 'reply'] as const)('keeps authored spaces around large stickers during copy (%s)', (role) => {
    const sticker = largeSticker('wave');
    for (const [body, expected] of [
      [`red ${sticker} blue`, 'red wave blue'],
      [`red  ${sticker}!`, 'red wave!'],
      [`<b>red</b>${sticker} \t blue`, 'redwave blue'],
      [`<em>red ${sticker} blue</em>`, 'red wave blue'],
      [`<em>red </em>${sticker}<b> blue</b>`, 'red wave blue'],
      [`red ${sticker}  ${sticker} blue`, 'red wave wave blue'],
      [`red ${sticker.repeat(5)} blue`, 'red wavewavewavewavewave blue'],
      [`red <br>\n${sticker}<br> blue`, 'red\nwave\nblue']
    ]) {
      const { rows } = compilePost('nodeseek', role, `<p>${body}</p>`);
      expect(rows.map(forumContentRowPlainText).join('')).toBe(expected);
    }
  });

  it.each(['opening', 'reply'] as const)('copies the lines around a sticker row in a %s paragraph', (role) => {
    const sticker = '<img class="sticker" src="https://www.nodeseek.com/static/image/sticker/ac/01.png" alt="ac01">';
    for (const lines of [1, 2, 3]) {
      const breaks = '<br>\n'.repeat(lines);
      const html = `<p>第一行<br>第二行${breaks}${sticker}${breaks}第三行<br>第四行</p>`;
      const { rows } = compilePost('nodeseek', role, html);
      expect(rows.map(forumContentRowPlainText).join('\n')).toBe(
        ['第一行\n第二行', 'ac01', '第三行\n第四行'].join('\n'.repeat(lines))
      );
    }
  });

  it('keeps the break between formatted text and a block image outside the native text offsets', () => {
    const { rows } = compilePost(
      'v2ex',
      'reply',
      '<p><strong>标题<br></strong><img alt="图" src="https://img.example/a.png"><br>说明</p>'
    );
    expect(forumContentRowPlainText(rows[0])).toBe('标题\n图\n说明');
    expect(selectionToken(rows[0]).owners.map((owner) => owner.text)).toEqual(['标题', '说明']);
  });

  it('matches RNRH owner boundaries around block and opaque media', () => {
    const blockImageRows = compilePost(
      'nodeseek',
      'opening',
      '<p>before<br><img src="https://img.example/block.webp" alt="插图"><br>after</p>'
    ).rows;
    const stickerRows = compilePost(
      'nodeseek',
      'opening',
      '<forum-sticker-row>\r\n <forum-sticker src="https://img.example/sticker.webp" title="贴纸">ignored</forum-sticker>' +
        ' \r\n <forum-sticker alt="本地表情">ignored fallback</forum-sticker>\r\n</forum-sticker-row>'
    ).rows;
    const audioRows = compilePost(
      'nodeseek',
      'opening',
      '<p>before</p><forum-audio src="https://media.example/song.mp3"><a href="https://media.example/song.mp3">fallback child</a></forum-audio><p>after</p>'
    ).rows;

    const blockImage = selectionToken(blockImageRows[0]);
    expect(blockImage).toMatchObject({
      owners: [
        {
          tape: [],
          text: 'before',
          trailing: [
            { kind: 'separator', text: '\n' },
            { kind: 'media', text: '插图' },
            { kind: 'separator', text: '\n' }
          ]
        },
        textOwner('after')
      ],
      prefix: [],
      version: 1
    });
    expect(selectionToken(stickerRows[0])).toEqual(mediaToken('贴纸', '本地表情'));
    expect(audioRows.map(selectionToken)).toEqual([
      { owners: [textOwner('before')], prefix: [], version: 1 },
      mediaToken('音频'),
      { owners: [textOwner('after')], prefix: [], version: 1 }
    ]);
  });

  it('compiles one semantic code block before planning physical rows', () => {
    const sourceLines = Array.from(
      { length: 52 },
      (_, index) => `<span data-line="${index + 1}">line-${String(index + 1).padStart(2, '0')}</span>\n`
    );

    const compilation = compilePost('linuxdo', 'reply', `<pre>${sourceLines.join('')}</pre>`);

    expect(compilation.rows).toHaveLength(1);
    expect(compilation.rows[0]).toMatchObject({
      ancestorFrames: [],
      part: 'only',
      segmentIndex: 0,
      semanticId: 'node-0',
      type: 'codeBlock'
    });
    expect((compilation.rows[0] as { text?: string }).text).toBe(
      sourceLines.map((line) => parseHtml(line).text).join('')
    );
  });

  it('preserves nested code highlighting, line breaks, and escaped literals', () => {
    const [row] = compilePost(
      'linuxdo',
      'reply',
      '<pre><code><span style="color: #34d399">&lt;tag&gt;</span><br>next</code></pre>'
    ).rows;

    expect(row).toMatchObject({ copyText: '<tag>\nnext', text: '<tag>\nnext', type: 'codeBlock' });
    if (row?.type !== 'codeBlock') throw new Error('Expected one semantic code block.');
    expect(row.runs.map(({ text }) => text).join('')).toBe('<tag>\nnext');
    expect(row.runs).toContainEqual({ style: { color: '#34d399' }, text: '<tag>' });
  });

  it('preserves copied line breaks, image labels and preview targets across article chunks', () => {
    const images = Array.from({ length: 9 }, (_, i) => ({
      alt: `图${i}`,
      source: `https://img.invalid/${i}.jpg`,
      originalSource: `https://img.invalid/full-${i}.jpg`
    }));
    const paragraphs = images.map(
      ({ alt, source, originalSource }, i) =>
        `<p>第${i}段 👩‍💻<br>尾注</p><p><a class="lightbox" href="${originalSource}"><img width="640" height="400" alt="${alt}" src="${source}"></a></p>`
    );
    const { rows, previewImages } = compilePost('linuxdo', 'opening', `<article>${paragraphs.join('')}</article>`);
    expect(rows).toHaveLength(3);
    expect(rows.map(forumContentRowPlainText).join('\n')).toBe(
      images.map(({ alt }, i) => `第${i}段 👩‍💻\n尾注\n${alt}`).join('\n')
    );
    expect(previewImages).toMatchObject(images);
  });

  it('carries every nested semantic ancestor without HTML bindings', () => {
    const sourceLines = Array.from(
      { length: 52 },
      (_, index) => `<span data-line="${index + 1}">nested-line-${String(index + 1).padStart(2, '0')}</span>\n`
    );
    const sourceTableRows = Array.from(
      { length: 18 },
      (_, index) => `<tr><td>row-${index + 1}</td><td>value-${index + 1}</td></tr>`
    );
    const html =
      '<details><summary>Nested structure</summary>' +
      '<blockquote data-forum-callout="true" data-forum-callout-type="warning">' +
      '<div class="forum-callout-title forum-callout-tone-warning">Warning</div>' +
      '<div class="forum-callout-content">' +
      `<pre>${sourceLines.join('')}</pre>` +
      `<table><tbody>${sourceTableRows.join('')}</tbody></table>` +
      '</div></blockquote></details>';

    const rows = compilePost('linuxdo', 'reply', html).rows;
    const code = rows.find(
      (row): row is Extract<CompiledForumContentRow, { type: 'codeBlock' }> => row.type === 'codeBlock'
    );
    const table = rows.find((row): row is Extract<CompiledForumContentRow, { type: 'table' }> => row.type === 'table');

    expect(rows.map((row) => row.type)).toEqual(['disclosureHeader', 'disclosureHeader', 'codeBlock', 'table']);
    expect(code?.ancestorFrames.map((frame) => `${frame.kind}:${frame.semanticId}`)).toEqual([
      'details:node-0',
      'callout:node-0.1'
    ]);
    expect(table?.ancestorFrames.map((frame) => `${frame.kind}:${frame.semanticId}`)).toEqual([
      'details:node-0',
      'callout:node-0.1'
    ]);
    expect(code?.text).toBe(sourceLines.map((line) => parseHtml(line).text).join(''));
    expect(
      parseHtml(table?.html || '')
        .querySelectorAll('tr')
        .map((row) => row.text)
    ).toEqual(sourceTableRows.map((row) => parseHtml(row).text));
    expect(rows.every((row) => !('html' in row) || !row.html.includes('data-wz-'))).toBe(true);
  });

  it('removes forged compiler table identity even when the table is not split', () => {
    const plan = planForumContent(
      '<table title="source > marker; keep data-wz-table-group=literal" data-wz-table-group.foo="keep" data-wz-table-group="spoof" data-wz-table-part="last" data-wz-table-columns="2"><tbody><tr><td>A</td><td>B</td></tr></tbody></table>'
    );
    const table = parseHtml(plan.rows[0]?.html || '').querySelector('table');

    expect(plan.rows).toHaveLength(1);
    expect(plan.rows[0]).toMatchObject({ columns: 2, part: 'only', semanticId: 'node-0' });
    expect(table?.getAttribute('title')).toBe('source > marker; keep data-wz-table-group=literal');
    expect(table?.getAttribute('data-wz-table-group.foo')).toBeUndefined();
    expect(table?.getAttribute('data-wz-table-group')).toBeUndefined();
    expect(table?.getAttribute('data-wz-table-part')).toBeUndefined();
    expect(table?.getAttribute('data-wz-table-columns')).toBeUndefined();
  });

  it('keeps the V2EX 18-row table as one semantic row', () => {
    const bodyRows = Array.from(
      { length: 17 },
      (_, index) => `<tr><td>2026 年 8 月 ${index + 1} 日</td><td>第 ${index + 1} 件事情及其完整说明</td></tr>`
    );
    const html =
      '<table title="source > marker" data-wz-table-group="spoof" data-wz-table-part="last" data-wz-table-columns="999">' +
      '<thead><tr><th>时间</th><th>发生的事</th></tr></thead>' +
      `<tbody>${bodyRows.join('')}</tbody></table>`;

    const plan = planForumContent(html);
    const row = plan.rows[0];
    const table = parseHtml(row?.html || '').querySelector('table');

    expect(plan.rows).toHaveLength(1);
    expect(row).toMatchObject({ columns: 2, part: 'only', semanticId: 'node-0' });
    expect(table?.getAttribute('title')).toBe('source > marker');
    expect(table?.getAttribute('data-wz-node')).toBeUndefined();
    expect(table?.querySelectorAll('thead')).toHaveLength(1);
    expect(table?.querySelectorAll('tr').map((tableRow) => tableRow.text)).toEqual([
      '时间发生的事',
      ...bodyRows.map((row) => parseHtml(row).text)
    ]);
    expect(Array.from((row?.html || '').matchAll(/<[a-z][a-z0-9-]*\b[^>]*>/gi))).toHaveLength(57);
    expect((row?.html || '').length).toBeLessThanOrEqual(16_384);
  });

  it('caps a logical table column model at the existing DOM-node budget', () => {
    const bodyRows = Array.from(
      { length: 20 },
      (_, index) => `<tr><td colspan="80">row ${index + 1}</td><td colspan="80">value</td></tr>`
    );

    const plan = planForumContent(`<table><tbody>${bodyRows.join('')}</tbody></table>`);

    expect(plan.rows).toHaveLength(1);
    expect(plan.rows.map((row) => row.columns)).toEqual(Array.from({ length: plan.rows.length }, () => 80));
    expect(new Set(plan.rows.map((row) => row.semanticId))).toEqual(new Set(['node-0']));
  });

  it('fills a table to the text budget and removes duplicate anchors only on continuations', () => {
    const values = ['a'.repeat(6_000), 'b'.repeat(6_000), 'c', 'd'.repeat(11_999), 'e'];
    const rows = values.map((value) => `<tr><td>${value}</td></tr>`);
    const plan = compilePost(
      'v2ex',
      'opening',
      `<table id="sizes" class="data"><tbody name="values">${rows.join('')}</tbody></table>`
    );
    expect(plan.rows.map((row) => (row.type === 'table' ? row.html : undefined))).toEqual([
      `<table id="sizes" class="data"><tbody name="values">${rows[0]}${rows[1]}</tbody></table>`,
      `<table class="data"><tbody>${rows[2]}${rows[3]}</tbody></table>`,
      `<table class="data"><tbody>${rows[4]}</tbody></table>`
    ]);
    expect(selectedTexts(plan.rows)).toEqual(values);
  });

  it('groups a multi-row table only at complete tr boundaries', () => {
    const sourceUrls = Array.from({ length: 9 }, (_, index) => `https://img.example/table-row-${index}.webp`);
    const sourceRows = sourceUrls.map(
      (src, index) => `<tr data-row="${index}"><td>Row ${index}</td><td><img src="${src}"></td></tr>`
    );
    const html = `<table><tbody>${sourceRows.join('')}</tbody></table>`;

    const plan = planForumContent(html);
    const tables = plan.rows.map((row) => parsedBalancedTable(row.html));

    expect(plan.rows).toHaveLength(3);
    expect(tables.map((table) => table.querySelectorAll('tr').length)).toEqual([4, 4, 1]);
    expect(tables.flatMap((table) => table.querySelectorAll('tr').map((row) => row.getAttribute('data-row')))).toEqual(
      sourceUrls.map((_, index) => String(index))
    );
    expect(plan.rows.flatMap(imageUrlsInPlannedRow)).toEqual(sourceUrls);
    expect(plan.rows.every((row) => imageUrlsInPlannedRow(row).length <= 4)).toBe(true);
    expect(plan.rows.every((row) => domNodeCount(row.html) <= 80)).toBe(true);
    expect(plan.rows.every((row) => maxElementDepth(row.html) <= 64)).toBe(true);
    expect(plan.rows.every((row) => row.html.length <= 16_384)).toBe(true);
  });

  it('treats consecutive direct rows as one implicit group for rowspan zero', () => {
    const cells = Array.from(
      { length: 6 },
      (_, index) =>
        `<tr><td${index === 0 ? ' rowspan="0"' : ''}>r${index}</td><td><img src="https://img.example/${index}.png"></td></tr>`
    ).join('\n');
    const wrapped = planForumContent(`<table><tbody>${cells}</tbody></table>`);
    const direct = planForumContent(`<table>${cells}</table>`);
    expect(wrapped.rows).toHaveLength(1);
    expect(direct.rows.map((row) => row.html)).toEqual(wrapped.rows.map((row) => row.html));
    expect(planForumContent(`<table>${cells.replace(' rowspan="0"', '')}</table>`).rows).toHaveLength(2);
  });

  it('never splits an active rowspan-connected table region', () => {
    const connectedRows = [
      '<tr><td rowspan="4">connected</td><td><img src="https://img.example/rowspan-0.webp"></td></tr>',
      ...Array.from(
        { length: 3 },
        (_, index) => `<tr><td><img src="https://img.example/rowspan-${index + 1}.webp"></td></tr>`
      )
    ];
    const independentRows = Array.from(
      { length: 4 },
      (_, index) => `<tr><td>independent-${index}</td><td><img src="https://img.example/after-${index}.webp"></td></tr>`
    );

    const plan = planForumContent(`<table><tbody>${[...connectedRows, ...independentRows].join('')}</tbody></table>`);
    const renderedRowGroups = plan.rows.map((row) =>
      parseHtml(row.html)
        .querySelectorAll('tr')
        .map((tableRow) => tableRow)
    );

    expect(renderedRowGroups.map((group) => group.map((row) => row.text))).toEqual([
      ['connected', '', '', ''],
      Array.from({ length: 4 }, (_, index) => `independent-${index}`)
    ]);
    expect(plan.rows.map((row) => imageUrlsInPlannedRow(row))).toEqual([
      Array.from({ length: 4 }, (_, index) => `https://img.example/rowspan-${index}.webp`),
      Array.from({ length: 4 }, (_, index) => `https://img.example/after-${index}.webp`)
    ]);
    expect(renderedRowGroups[0]?.[0]?.querySelector('td')?.getAttribute('rowspan')).toBe('4');
    expect(new Set(plan.rows.map((row) => row.semanticId))).toEqual(new Set(['node-0']));
    expect(plan.rows.map((row) => row.part)).toEqual(['first', 'last']);
  });

  it('fail-closes one table row that cannot be split safely', () => {
    const sourceUrls = Array.from({ length: 9 }, (_, index) => `https://img.example/table-cell-${index}.webp`);
    const html = `<table><tbody><tr id="oversized-row"><td class="label">One logical row</td><td class="media">${sourceUrls
      .map((src) => `<img src="${src}">`)
      .join('')}</td></tr></tbody></table>`;

    const plan = planForumContent(html);
    expect(plan.rows).toHaveLength(1);
    expect(plan.rows[0]?.html).toBe('<p>内容过于复杂，请在原站查看。</p>');
    expect(plan.rows[0]?.html).not.toContain('oversized-row');
    expect(plan.rows[0]?.html).not.toContain(sourceUrls[0]);
  });

  it('keeps a compiler fallback notice inside the selection tape', () => {
    const [row] = compilePost(
      'nodeseek',
      'opening',
      `<img src="https://img.example/oversized.webp" alt="${'x'.repeat(17_000)}">`
    ).rows;

    expect(row && 'html' in row ? row.html : '').toBe('<p>内容过于复杂，请在原站查看。</p>');
    expect(selectionToken(row)).toEqual({
      owners: [textOwner('内容过于复杂，请在原站查看。')],
      prefix: [],
      version: 1
    });
  });

  it('keeps every terminal report tab when its code body exceeds one physical row budget', () => {
    const tabs = Array.from({ length: 4 }, (_, tabIndex) => ({
      id: `tab-${tabIndex}`,
      text: Array.from(
        { length: 24 },
        (_, lineIndex) =>
          `<span style="color: rgb(${tabIndex + 1}, ${lineIndex + 1}, 8)">tab-${tabIndex}-line-${lineIndex}</span>`
      ).join('<br>')
    }));
    const html = `<forum-terminal-report>${tabs
      .map(
        (tab) =>
          `<forum-terminal-tab title="${tab.id}"><div class="forum-terminal-code">${tab.text}</div></forum-terminal-tab>`
      )
      .join('')}</forum-terminal-report>`;

    const rows = compilePost('nodeseek', 'opening', html).rows;

    expect(rows[0]).toMatchObject({
      defaultTabId: 'node-0-tab-0',
      semanticId: 'node-0',
      tabs: tabs.map((tab, index) => ({ id: `node-0-tab-${index}`, title: tab.id })),
      type: 'terminalReportHeader'
    });
    expect(rows.slice(1).every((row) => row.type === 'codeBlock')).toBe(true);
    expect(
      rows
        .slice(1)
        .map((row) => (row.type === 'codeBlock' ? row.text : ''))
        .join('')
    ).toContain('tab-3-line-23');
    expect(rows.slice(1).map((row) => row.ancestorFrames.find((frame) => frame.kind === 'terminalTab'))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reportSemanticId: 'node-0', tabId: 'node-0-tab-0' }),
        expect.objectContaining({ reportSemanticId: 'node-0', tabId: 'node-0-tab-3' })
      ])
    );
    expect(rows.some((row) => 'html' in row && row.html.includes('内容过于复杂'))).toBe(false);
  });

  it('recursively preserves mixed semantic rows inside every terminal tab', () => {
    const poll = { name: 'choice', options: [{ id: 'a', label: 'A' }] };
    const html =
      '<forum-terminal-report>' +
      '<forum-terminal-tab title="Mixed">' +
      '<p>intro<img src="https://img.example/report.webp"></p>' +
      '<table><tbody><tr><td>A</td><td>B</td></tr></tbody></table>' +
      '<details open><summary>More</summary><pre>plain code</pre><forum-discourse-poll name="choice"></forum-discourse-poll></details>' +
      '</forum-terminal-tab>' +
      '<forum-terminal-tab title="Terminal"><div class="forum-terminal-code"><span style="color: #00ff00; background-color: #000087">done</span></div></forum-terminal-tab>' +
      '</forum-terminal-report>';

    const rows = compileForumContent({ html, polls: [poll], role: 'opening', source: 'linuxdo' }).rows;

    expect(rows.map((row) => row.type)).toEqual([
      'terminalReportHeader',
      'richText',
      'table',
      'disclosureHeader',
      'codeBlock',
      'poll',
      'codeBlock'
    ]);
    expect(rows.slice(1).every((row) => row.ancestorFrames.some((frame) => frame.kind === 'terminalTab'))).toBe(true);
    expect(rows.find((row) => row.type === 'richText')?.networkMediaCount).toBe(1);
    expect(rows.find((row) => row.type === 'table')).toMatchObject({ columns: 2, part: 'only' });
    expect(rows.find((row) => row.type === 'poll')).toMatchObject({ poll, type: 'poll' });
    expect(rows.find((row) => row.type === 'poll')?.ancestorFrames.map((frame) => frame.kind)).toEqual([
      'terminalTab',
      'details'
    ]);
    for (const row of rows.slice(1, -1)) {
      expect(row.ancestorFrames.find((frame) => frame.kind === 'terminalTab')).not.toHaveProperty(
        'singleTerminalBlock'
      );
    }
    expect(rows.at(-1)).toMatchObject({
      ancestorFrames: [expect.objectContaining({ singleTerminalBlock: true, part: 'last' })],
      runs: [expect.objectContaining({ style: { backgroundColor: '#000087', color: '#00ff00' }, text: 'done' })],
      type: 'codeBlock',
      variant: 'terminal'
    });
  });

  it('keeps long terminal code in one full-copy owner', () => {
    const lines = Array.from({ length: 240 }, (_, index) => `line-${index + 1}:${'x'.repeat(90)}`);
    const html = `<forum-terminal-report><forum-terminal-tab title="Long"><div class="forum-terminal-code">${lines.join(
      '<br>'
    )}</div></forum-terminal-tab></forum-terminal-report>`;

    const codeRows = compilePost('nodeseek', 'opening', html).rows.filter(
      (row): row is Extract<CompiledForumContentRow, { type: 'codeBlock' }> => row.type === 'codeBlock'
    );

    expect(codeRows).toHaveLength(1);
    expect(codeRows[0]).toMatchObject({
      copyText: lines.join('\n'),
      part: 'only',
      segmentIndex: 0,
      text: lines.join('\n'),
      variant: 'terminal'
    });
  });

  it('keeps terminal code beyond the old text budget with sibling tabs', () => {
    const html =
      '<forum-terminal-report>' +
      `<forum-terminal-tab title="Unsafe"><div class="forum-terminal-code">${'x'.repeat(
        13_000
      )}</div></forum-terminal-tab>` +
      '<forum-terminal-tab title="Safe"><div class="forum-terminal-code">safe result</div></forum-terminal-tab>' +
      '</forum-terminal-report>';

    const rows = compilePost('nodeseek', 'opening', html).rows;

    expect(rows[0]).toMatchObject({
      tabs: [
        { id: 'node-0-tab-0', title: 'Unsafe' },
        { id: 'node-0-tab-1', title: 'Safe' }
      ],
      type: 'terminalReportHeader'
    });
    expect(rows[1]).toMatchObject({
      copyText: 'x'.repeat(13_000),
      part: 'only',
      segmentIndex: 0,
      text: 'x'.repeat(13_000),
      type: 'codeBlock',
      variant: 'terminal'
    });
    expect(rows[1]?.ancestorFrames).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'terminalTab', tabId: 'node-0-tab-0' })])
    );
    expect(rows[2]).toMatchObject({ text: 'safe result', type: 'codeBlock', variant: 'terminal' });
    expect(rows[2]?.ancestorFrames).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'terminalTab', tabId: 'node-0-tab-1' })])
    );
  });

  it('bounds individual headers and unexpected children without deleting the report', () => {
    const tabs = Array.from(
      { length: 90 },
      (_, index) =>
        `<forum-terminal-tab title="${index === 0 ? 'x'.repeat(13_000) : `Tab ${index + 1}`}"><div class="forum-terminal-code">body ${index + 1}</div></forum-terminal-tab>`
    );
    const html = `<forum-terminal-report>${tabs[0]}<aside>unexpected</aside>${tabs.slice(1).join('')}</forum-terminal-report>`;

    const rows = compilePost('nodeseek', 'opening', html).rows;
    const headers = rows.filter(
      (row): row is Extract<CompiledForumContentRow, { type: 'terminalReportHeader' }> =>
        row.type === 'terminalReportHeader'
    );

    expect(headers.length).toBeGreaterThan(1);
    expect(headers.flatMap((header) => header.tabs)).toHaveLength(90);
    expect(headers.flatMap((header) => header.tabs)[0]?.title).toBe('Tab 1');
    expect(rows.some((row) => row.type === 'codeBlock' && row.text === 'body 90')).toBe(true);
    expect(rows.filter((row) => 'html' in row && row.html === '<p>内容过于复杂，请在原站查看。</p>')).toHaveLength(1);
  });

  it('bounds hostile nesting without losing ordered media', () => {
    const sourceUrls = Array.from({ length: 20 }, (_, index) => `https://img.example/deep-${index}.webp`);
    const html = `${'<div class="nested">'.repeat(96)}${sourceUrls
      .map((src) => `<img src="${src}">`)
      .join('')}${'</div>'.repeat(96)}`;

    const rows = planForumContent(html).rows;
    const plannedUrls = rows.flatMap(imageUrlsInPlannedRow);

    expect(rows.every((row) => imageUrlsInPlannedRow(row).length <= 4)).toBe(true);
    expect(rows.every((row) => maxElementDepth(row.html) <= 64)).toBe(true);
    expect(plannedUrls).toEqual(sourceUrls);
  });

  it('keeps parser fallback output bounded and ordered', () => {
    const sourceUrls = Array.from({ length: 20 }, (_, index) => `https://img.example/fallback-${index}.webp`);
    const html = `${'<div class="fallback-nested">'.repeat(96)}${sourceUrls
      .map((src) => `<img src="${src}">`)
      .join('')}${'</div>'.repeat(96)}`;
    const compilation = compileWithFallback({ html, role: 'signature', source: 'nodeseek' });
    const rows = renderedContentRows(compilation);
    const plannedUrls = rows.flatMap((row) =>
      parseHtml(row.html)
        .querySelectorAll('img')
        .map((image) => image.getAttribute('src'))
    );

    expect(rows).toHaveLength(5);
    expect(rows.every((row) => parseHtml(row.html).querySelectorAll('img').length <= 4)).toBe(true);
    expect(rows.every((row) => maxElementDepth(row.html) <= 64)).toBe(true);
    expect(plannedUrls).toEqual(sourceUrls);
  });

  it('keeps matched polls in place and appends unplaced polls when the parser is unavailable', () => {
    const { rows } = compileWithFallback({
      html: '<p>before</p><forum-discourse-poll name="choice"></forum-discourse-poll><p>after</p>',
      source: 'linuxdo',
      role: 'opening',
      polls: [
        { name: 'unplaced', options: [{ id: '1', label: 'A' }] },
        { name: 'choice', options: [{ id: '2', label: 'B' }] }
      ]
    });
    expect(rows.map((row) => (row.type === 'poll' ? row.poll.name : 'html' in row && row.html))).toEqual([
      '<p>before</p>',
      'choice',
      '<p>after</p>',
      'unplaced'
    ]);
  });

  it('keeps preview descriptors when parser fallback is used', async () => {
    await withTrackedParseHtml(async (trackedParseHtml) => {
      trackedParseHtml.mockImplementation(() => {
        throw new Error('parser unavailable');
      });
      const { compileForumContent: compileWithFallback } = await import('./topicContentSplit');
      const compilation = compileWithFallback({
        html: [
          '<img class="emoji" width="20" height="20" src="https://img.example/emoji.webp">',
          '<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" data-src="https://img.example/lazy.webp" referrerpolicy="no-referrer">'
        ].join(''),
        role: 'opening',
        source: 'nodeseek'
      });

      expect(compilation.previewImages).toEqual([
        expect.objectContaining({ referrerPolicy: 'no-referrer', source: 'https://img.example/lazy.webp' })
      ]);
    });
  });

  it('fail-closes every unsafe row in a multi-fragment parser fallback', () => {
    const sourceUrls = Array.from({ length: 5 }, (_, index) => `https://img.example/malformed-${index}.webp`);
    const html = `<div>${'<i>'.repeat(1_000)}${sourceUrls.map((src) => `<img src="${src}">`).join('')}</div>`;
    const compilation = compileWithFallback({ html, role: 'signature', source: 'nodeseek' });
    const rows = renderedContentRows(compilation);
    const structures = rows.map((row) => rawHtmlStructure(row.html));
    const retainedUrls = rows.flatMap((row) =>
      Array.from(row.html.matchAll(/<img\b[^>]*\bsrc="([^"]+)"[^>]*>/gi), (match) => match[1])
    );

    expect(rows.length).toBeGreaterThan(1);
    expect(rows.every((row) => row.html.length <= 16_384)).toBe(true);
    expect(structures.every(({ balanced }) => balanced)).toBe(true);
    expect(structures.every(({ domNodes }) => domNodes <= 80)).toBe(true);
    expect(structures.every(({ maxDepth }) => maxDepth <= 64)).toBe(true);
    expect(rows.every((row) => row.networkMediaCount <= 4)).toBe(true);
    expect(rows.every((row) => Array.from(row.html.matchAll(/<img\b/gi)).length <= 4)).toBe(true);
    expect(rows[0]?.html).toContain('内容过于复杂');
    expect(retainedUrls).toEqual(sourceUrls);
  });

  it('keeps a media-free rich-text subtree in one owner beyond old budgets', () => {
    const text = '正文'.repeat(9000);
    const html = `<div>${Array.from({ length: 160 }, (_, index) => `<span>${index}</span>`).join('')}<p>${text}</p></div>`;

    const rows = planForumContent(html).rows;

    expect(rows).toHaveLength(1);
    expect(rows[0]?.part).toBe('only');
    expect(rows[0]?.html).toBe(html);
    expect(parseHtml(rows[0].html).text).toContain(text);
  });

  it('does not cut a continuous rich-text owner at a serialized-size budget', () => {
    const html = `<div data-note="${'a'.repeat(9_000)}"><span>${'b'.repeat(9_000)}</span></div>`;

    const rows = planForumContent(html).rows;

    expect(rows).toHaveLength(1);
    expect(parseHtml(rows[0].html).text).toBe('b'.repeat(9_000));
  });

  it('keeps oversized continuous text and its Unicode graphemes in one owner', () => {
    const visibleText = `${'a'.repeat(11_999)}👩‍💻&tail${'b'.repeat(4_500)}`;
    const html = `<p>${visibleText.replace('&', '&amp;')}</p>`;

    const rows = planForumContent(html).rows;
    expect(rows).toHaveLength(1);
    expect(parseHtml(rows[0].html).text).toBe(visibleText);
    expect(rows[0]?.part).toBe('only');
  });

  it('keeps decoded text in selection owners when planning reaches the depth limit', () => {
    const html = `${'<div>'.repeat(66)}A &amp; B &copy; C${'</div>'.repeat(66)}`;
    const rows = compilePost('nodeseek', 'opening', html).rows;
    const ownerText = rows
      .flatMap((row) => selectionToken(row).owners)
      .map((owner) => owner.text)
      .join('');
    expect(ownerText).toContain('A & B © C');
    expectExcludes(ownerText, '&amp;', '&copy;');
  });

  it('splits a mixed subtree only at discrete media boundaries', () => {
    const leading = '前'.repeat(13_000);
    const trailing = '后'.repeat(13_000);
    const rows = planForumContent(
      `<div><p>${leading}</p><img src="https://img.example/discrete.webp"><h2>${trailing}</h2></div>`
    ).rows;

    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.networkMediaCount)).toEqual([0, 1, 0]);
    expect(rows.map((row) => parseHtml(row.html).text)).toEqual([leading, '', trailing]);
    expect(imageUrlsInPlannedRow(rows[1])).toEqual(['https://img.example/discrete.webp']);
  });

  it('keeps an anchor identity only on the first continuation row', () => {
    const html = `<div id="target" name="target">${Array.from(
      { length: 12 },
      (_, index) => `<img src="https://img.example/${index}.webp">`
    ).join('')}</div>`;

    const rows = planForumContent(html).rows;

    expect(rows).toHaveLength(3);
    expect(rows[0].html).toContain('id="target"');
    expect(rows[0].html).toContain('name="target"');
    expect(rows.slice(1).every((row) => !/\s(?:id|name)="target"/.test(row.html))).toBe(true);
  });

  it('continues ordered-list numbering across planned rows', () => {
    const zero = planForumContent('<ol><li value="0">zero</li><li>one</li></ol>').rows;
    expect(
      zero.map(
        (row) => row.ancestorFrames.find((frame: ForumContentAncestorFrame) => frame.kind === 'listItem')?.marker
      )
    ).toEqual([0, 1]);
    const html = `<ol start="3">${Array.from(
      { length: 9 },
      (_, index) => `<li>item ${index}<img src="https://img.example/list-${index}.webp"></li>`
    ).join('')}</ol>`;

    const rows = planForumContent(html).rows;

    expect(rows).toHaveLength(9);
    expect(
      rows.map(
        (row) => row.ancestorFrames.find((frame: ForumContentAncestorFrame) => frame.kind === 'listItem')?.marker
      )
    ).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(
      new Set(
        rows.map(
          (row) => row.ancestorFrames.find((frame: ForumContentAncestorFrame) => frame.kind === 'list')?.semanticId
        )
      )
    ).toEqual(new Set(['node-0']));
  });

  it('keeps one logical ordered-list item number across its media continuations', () => {
    const sourceUrls = Array.from({ length: 10 }, (_, index) => `https://img.example/list-continuation-${index}.webp`);
    const html = `<ol start="3"><li id="first-item">${sourceUrls
      .slice(0, 9)
      .map((src) => `<img src="${src}">`)
      .join('')}</li><li id="second-item"><img src="${sourceUrls[9]}"></li></ol>`;

    const rows = planForumContent(html).rows;
    const itemFrames = rows.map((row) =>
      row.ancestorFrames.find((frame: ForumContentAncestorFrame) => frame.kind === 'listItem')
    );

    expect(rows).toHaveLength(4);
    expect(itemFrames.map((frame) => frame?.marker)).toEqual([3, 3, 3, 4]);
    expect(itemFrames.map((frame) => frame?.part)).toEqual(['first', 'middle', 'last', 'only']);
    expect(new Set(itemFrames.slice(0, 3).map((frame) => frame?.semanticId))).toEqual(new Set(['node-0.0']));
    expect(rows.every((row) => !row.html.includes('data-wz-'))).toBe(true);
    expect(rows.flatMap(imageUrlsInPlannedRow)).toEqual(sourceUrls);
  });

  it('gives oversized details fragments one stable group and unique part semantics', () => {
    const sourceUrls = Array.from({ length: 9 }, (_, index) => `https://img.example/details-${index}.webp`);
    const html = `<details id="details-anchor" name="details-name" data-wz-details-group="spoof" data-wz-details-part="last"><summary>Stable summary</summary><p>${sourceUrls
      .map((src) => `<img src="${src}">`)
      .join('')}</p></details>`;

    const plan = planForumContent(html);
    expect(plan.rows).toHaveLength(4);
    expect(plan.rows[0]).toMatchObject({
      defaultExpanded: false,
      part: 'first',
      semanticId: 'node-0',
      titleLabel: 'Stable summary'
    });
    const slices = plan.rows.slice(1).map((row) => logicalSliceForTag(row, 'details'));
    expect(slices.map((slice) => slice?.semanticId)).toEqual(['node-0', 'node-0', 'node-0']);
    expect(slices.map((slice) => slice?.part)).toEqual(['middle', 'middle', 'last']);
    expect(plan.rows.every((row) => !('html' in row) || !row.html.includes('data-wz-'))).toBe(true);
    expect(plan.rows.flatMap(imageUrlsInPlannedRow)).toEqual(sourceUrls);
  });

  it('keeps one oversized Discourse callout identity while showing its title once', () => {
    const sourceUrls = Array.from({ length: 9 }, (_, index) => `https://img.example/callout-${index}.webp`);
    const html = `<blockquote data-forum-callout="true" data-forum-callout-type="warning" data-forum-callout-fold="collapsed" data-wz-callout-group="spoof" data-wz-callout-part="last"><div class="forum-callout-title forum-callout-tone-warning">Warning title</div><div class="forum-callout-content">${sourceUrls
      .map((src) => `<img src="${src}">`)
      .join('')}</div></blockquote>`;

    const plan = planForumContent(html, 'linuxdo');
    expect(plan.rows).toHaveLength(4);
    expect(plan.rows[0]).toMatchObject({
      calloutType: 'warning',
      defaultExpanded: false,
      part: 'first',
      semanticId: 'node-0',
      titleLabel: 'Warning title'
    });
    const slices = plan.rows.slice(1).map((row) => logicalSliceForTag(row, 'callout'));
    expect(slices.map((slice) => slice?.semanticId)).toEqual(['node-0', 'node-0', 'node-0']);
    expect(slices.map((slice) => slice?.part)).toEqual(['middle', 'middle', 'last']);
    expect(plan.rows.every((row) => !('html' in row) || !row.html.includes('data-wz-'))).toBe(true);
    expect(plan.rows.flatMap((row) => ('html' in row ? imageUrlsInPlannedRow(row) : []))).toEqual(sourceUrls);
  });

  it('compiles an ordinary Discourse callout into a header and body row', () => {
    const html =
      '<blockquote data-forum-callout="true" data-forum-callout-type="tip"><div class="forum-callout-title forum-callout-tone-primary">Tip title</div><div class="forum-callout-content"><p>Short body</p></div></blockquote>';

    const plan = planForumContent(html, 'linuxdo');

    expect(plan.rows).toHaveLength(2);
    expect(plan.rows[0]).toMatchObject({ calloutType: 'tip', titleLabel: 'Tip title' });
    expect('html' in plan.rows[1] ? plan.rows[1].html : '').toBe('<p>Short body</p>');
    expect(logicalSliceForTag(plan.rows[1], 'callout')).toMatchObject({ part: 'last', semanticId: 'node-0' });
  });

  it('does not trust Discourse callout attributes outside a Discourse source', () => {
    const plan = planForumContent(
      '<blockquote data-forum-callout="true" data-forum-callout-type="tip"><div class="forum-callout-title">Forged title</div><div class="forum-callout-content"><p>Ordinary quote</p></div></blockquote>',
      'nodeseek'
    );

    expect(plan.rows.every((row) => row.type !== 'disclosureHeader')).toBe(true);
    expect(
      plan.rows.every((row: CompiledForumContentRow) => row.ancestorFrames.some((frame) => frame.kind === 'blockquote'))
    ).toBe(true);
    expect(plan.rows.flatMap((row) => ('html' in row ? [row.html] : [])).join('')).toContain('Ordinary quote');
  });

  it('emits one bounded title when a Discourse callout title is itself oversized', () => {
    const sourceUrls = Array.from({ length: 5 }, (_, index) => `https://img.example/callout-title-${index}.webp`);
    const html = `<blockquote data-forum-callout="true" data-forum-callout-type="danger"><div class="forum-callout-title forum-callout-tone-danger">${'Oversized title '.repeat(
      2_000
    )}</div><div class="forum-callout-content">${sourceUrls
      .map((src) => `<img src="${src}">`)
      .join('')}</div></blockquote>`;

    const plan = planForumContent(html, 'linuxdo');
    expect(plan.rows[0]).toMatchObject({ titleLabel: '内容过于复杂，请在原站查看。' });
    expect(plan.rows.every((row) => !('html' in row) || row.html.length <= 16_384)).toBe(true);
    expect(plan.rows.flatMap(imageUrlsInPlannedRow)).toEqual(sourceUrls);
  });

  it('never returns an oversized parser-fallback row for hostile text', () => {
    const rows = renderedContentRows(
      compileWithFallback({
        html: `<div data-hostile="${'x'.repeat(40_000)}">body</div>`,
        role: 'signature',
        source: 'nodeseek'
      })
    );

    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.html.length <= 16_384)).toBe(true);
  });

  it('enforces node and depth budgets when the parser fallback receives deep HTML', () => {
    const html = `${'<div>'.repeat(100)}body${'</div>'.repeat(100)}`;
    const rows = renderedContentRows(compileWithFallback({ html, role: 'signature', source: 'nodeseek' }));

    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.html.length <= 16_384)).toBe(true);
    expect(rows.every((row) => domNodeCount(row.html) <= 80)).toBe(true);
    expect(rows.every((row) => maxElementDepth(row.html) <= 64)).toBe(true);
    expect(rows.map((row) => row.html).join('')).not.toBe(html);
  });

  describe.each([
    ['unmatched closing tags', '</div>'.repeat(5_000)],
    ['a comment', `<!--${'comment'.repeat(5_000)}-->`]
  ])('oversized HTML containing %s', (_label, html) => {
    it('bounds output when parsing leaves no renderable nodes', () => {
      const { rows } = planForumContent(html);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.html.length <= 16_384)).toBe(true);
      expect(rows.map((row) => row.html).join('')).not.toBe(html);
    });
    it('discards the trailing markup after safe content', () => {
      const safe = '<p>safe body</p>';
      const { rows } = planForumContent(safe + html);
      expect(rows.every((row) => row.html.length <= 16_384)).toBe(true);
      expect(rows.map((row) => row.html).join('')).toBe(safe);
    });
  });

  it.each(['forum-video', 'video'])('counts a %s source and poster as two potential network media', (tag) => {
    const plan = planForumContent(
      `<${tag} src="https://media.example/demo.mp4" poster="https://media.example/poster.webp"></${tag}>`
    );

    expect(plan.rows[0]?.networkMediaCount).toBe(2);
  });

  it.each(['forum-video', 'video'])('counts a %s source and poster in parser fallback media budgets', (tag) => {
    const plan = compileWithFallback({
      html: `<${tag} src="https://media.example/demo.mp4" poster="https://media.example/poster.webp"></${tag}>`,
      role: 'signature',
      source: 'nodeseek'
    });

    expect(renderedContentRows(plan)[0]?.networkMediaCount).toBe(2);
  });

  it.each([
    [
      'forum sticker',
      'sticker',
      /<forum-sticker\b[^>]*\bsrc="([^"]+)"[^>]*>/gi,
      (urls: string[]) =>
        `<forum-sticker-row>${urls.map((src) => `<forum-sticker src="${src}">sticker</forum-sticker>`).join('')}<forum-sticker>local emoji</forum-sticker></forum-sticker-row>`
    ],
    [
      'canonical inline-image',
      'emoji',
      /<forum-inline-image\b[^>]*\bsrc="([^"]+)"[^>]*>/gi,
      (urls: string[]) =>
        `<forum-inline-media-line>${urls.map((src) => `<forum-inline-image class="emoji" width="20" height="20" src="${src}">emoji</forum-inline-image>`).join('')}<forum-inline-image class="emoji">local emoji</forum-inline-image></forum-inline-media-line>`
    ]
  ] as const)('keeps %s sources bounded in parser fallback rows', (_name, prefix, pattern, wrap) => {
    const sourceUrls = Array.from({ length: 5 }, (_, index) => `https://img.example/fallback-${prefix}-${index}.webp`);
    const rows = renderedContentRows(
      compileWithFallback({ html: wrap(sourceUrls), role: 'signature', source: 'nodeseek' })
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.networkMediaCount <= 4)).toBe(true);
    expect(rows.flatMap((row) => Array.from(row.html.matchAll(pattern), (match) => match[1]))).toEqual(sourceUrls);
  });

  it('counts unquoted link-card artwork in parser fallback media budgets', () => {
    const plan = compileWithFallback({
      html: '<forum-link-card href=https://example.com icon-src=https://cdn.example/icon.webp image-src=https://cdn.example/card.webp></forum-link-card>',
      role: 'signature',
      source: 'nodeseek'
    });

    expect(renderedContentRows(plan)[0]?.networkMediaCount).toBe(2);
  });

  it('detects standalone playable video blocks for native rendering', () => {
    expect(
      compilePost('yaohuo', 'reply', '<forum-video src="https://yaohuo.me/uploads/demo.mp4"></forum-video>').rows
    ).toEqual([expect.objectContaining({ src: 'https://yaohuo.me/uploads/demo.mp4', type: 'video' })]);
  });

  it.each([
    ['parsed', compileForumContent],
    ['fallback', compileWithFallback]
  ] as const)('rejects whitespace-wrapped standalone video policies in %s rows', (_mode, compile) => {
    const [video] = compile({
      html: '<forum-video src="https://media.example/video.mp4" referrerpolicy=" unsafe-url "></forum-video>',
      role: 'reply',
      source: 'yaohuo'
    }).rows;

    expect(video).not.toHaveProperty('referrerPolicy');
  });

  it('preserves a standalone video poster in parser fallback rows', () => {
    expect(
      compileWithFallback({
        html: '<forum-video src="https://media.example/video.mp4" poster="https://media.example/poster.webp"></forum-video>',
        role: 'reply',
        source: 'yaohuo'
      }).rows
    ).toEqual([
      expect.objectContaining({
        poster: 'https://media.example/poster.webp',
        src: 'https://media.example/video.mp4',
        type: 'video'
      })
    ]);
  });

  it('keeps both videos and the text between them readable in parser fallback', () => {
    const first = 'https://media.example/first.mp4';
    const second = 'https://media.example/second.mp4';
    const rows = compileWithFallback({
      html: `<forum-video src="${first}"></forum-video>between<forum-video src="${second}"></forum-video>`,
      role: 'reply',
      source: 'yaohuo'
    }).rows;
    const rendered = rows.map((row) => (row.type === 'video' ? row.src : 'html' in row ? row.html : '')).join('');
    expect(rendered.indexOf(first)).toBeGreaterThanOrEqual(0);
    expect(rendered.indexOf('between')).toBeGreaterThan(rendered.indexOf(first));
    expect(rendered.indexOf(second)).toBeGreaterThan(rendered.indexOf('between'));
  });

  it('keeps a native video atomic without swallowing adjacent rich text', () => {
    expect(
      compilePost(
        'yaohuo',
        'reply',
        '<p>before</p><forum-video src="https://yaohuo.me/uploads/demo.mp4"></forum-video>'
      ).rows.map((row) => row.type)
    ).toEqual(['richText', 'video']);
  });
});

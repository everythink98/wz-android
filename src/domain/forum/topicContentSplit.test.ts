import { describe, expect, it, vi } from 'vitest';
import * as forumHtml from './html';
import { domNodeCount } from '../../../tests/helpers/domNodeCount';
import { maxElementDepth } from '../../../tests/helpers/maxElementDepth';
import { withHtmlWorkBudget } from '../../../tests/helpers/htmlWorkBudget';
import { compiledForumContent } from '../../../tests/helpers/forumContent';
import {
  forumContentRowPlainText,
  forumSelectionPlainText,
  prepareSanitizedForumContent,
  prepareTopicContent,
  requirePreparedForumContent,
  type CompiledForumContent,
  type CompiledForumContentRow,
  type ForumContentLayout,
  type ForumContentAncestorFrame
} from './topicContentSplit';
import { sanitizeContentHtml } from './contentSanitizer';
import { createTestTopic } from '../../../tests/helpers/topicFixtures';

const { parseHtml } = forumHtml;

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

it.each(['1 &lt; 2', 'plain < unsafe & text', '<img src="https://example.org/image.png" alt="1 < 2">'])(
  'recompiles sanitized text and images consistently: %s',
  (html) => {
    const options = { source: 'linuxdo', role: 'reply' } as const;
    const prepared = prepareSanitizedForumContent(html, { ...options, baseUrl: 'https://linux.do/' });
    const restored = compiledForumContent({ html: prepared.contentHtml, ...options });
    expect(restored.previewImages).toEqual(prepared.contentPlan.previewImages);
    expect(restored.rows.map((row) => row.selectionToken)).toEqual(
      prepared.contentPlan.rows.map((row) => row.selectionToken)
    );
  }
);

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
  const restored = compiledForumContent({ ...options, html: prepared.contentHtml });
  expect(selectedTexts(prepared.contentPlan.rows)).toEqual(['To @alice / @alice']);
  const root = parseHtml(renderedContentRows(prepared.contentPlan)[0].html);
  const link = root.querySelector('a')!;
  expect(link.getAttribute('class')).toBe(className);
  expect(link.getAttribute('href')).toBe(href);
  expect(link.textContent).toBe('@alice');
  expect(root.querySelector('em')?.textContent).toBe('@alice');
  expect(restored.rows).toEqual(prepared.contentPlan.rows);
});

type PostInput = Parameters<typeof compiledForumContent>[0];
function compilePost(source: PostInput['source'], role: PostInput['role'], html: PostInput['html']) {
  return compiledForumContent({ source, role, html });
}

function compileWithFallback(options: PostInput, failDocument = false) {
  const parser = vi.spyOn(forumHtml, 'parseForumContentHtml').mockImplementation(() => {
    throw new Error('parser unavailable');
  });
  const documentParser = failDocument
    ? vi.spyOn(forumHtml, 'parseHtml').mockImplementation(() => {
        throw new Error('parser unavailable');
      })
    : undefined;
  try {
    const result = compiledForumContent(options);
    expect(parser).toHaveBeenCalled();
    return result;
  } finally {
    documentParser?.mockRestore();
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

it.each(['opening', 'quoted-reply'] as const)(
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
  const urls = ['https://img.example/a.png', 'https://img.example/b.png'];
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
    expect(renderedContentRows(plan).flatMap(imageUrlsInPlannedRow)).toEqual(urls);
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
  expect(renderedContentRows(mixed).flatMap(imageUrlsInPlannedRow)).toEqual(urls);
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

it.each(['opening', 'reply'] as const)(
  'copies %s code as once-decoded text, including entities cut by child markup',
  (role) => {
    const compilation = compiledForumContent({
      html: '<pre><code>&amp;lt;safe&amp;gt;\n&am<span>p;#32;</span></code></pre>',
      source: 'nodeseek',
      role
    });
    const code = compilation.rows.find((row) => row.type === 'codeBlock');
    expect(code?.type === 'codeBlock' ? code.text : undefined).toBe('&lt;safe&gt;\n&amp;#32;');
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
  expect(rows.filter((row) => row.type === 'codeBlock')).toMatchObject([{ text: 'one & two' }]);
  expect(selectedTexts(rows)).toEqual([snippets.join(' '), 'one & two']);
  expect(reads).toBeLessThan(snippets.length * 512);
});

it.each(['span', 'div'])('keeps the entire selected text through 2048 nested %s elements', (tag) => {
  const depth = 2_048;
  const html = `<${tag}>x`.repeat(depth) + 'last' + `</${tag}>`.repeat(depth);
  const plan = compilePost('nodeseek', 'opening', html);
  const text = selectedTexts(plan.rows).join('').replace(/\s/g, '');
  expect(text.match(/x+|last/g)).toEqual(['x'.repeat(depth), 'last']);
});

it('preserves text order and image previews between separate ANSI report sections', () => {
  const html = sanitizeContentHtml(
    '<p>💻 CPU</p><code class="language-ansi">first</code><p>important explanation</p><img src="https://example.com/proof.png"><p>🌐 Network</p><code class="language-ansi">second</code>',
    'https://www.nodeseek.com/post-1-1'
  );
  const compilation = compiledForumContent({ html, role: 'opening', source: 'nodeseek', topicId: '1' });
  const text = selectedTexts(compilation.rows).join('\n');
  expect(text).toMatch(/first[\s\S]*important explanation[\s\S]*second/);
  expect(compilation.previewImages.map((image) => image.source)).toEqual(['https://example.com/proof.png']);
});

it('makes explicit V2EX floors navigable without changing mention text or copy order', () => {
  const compilation = compiledForumContent({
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

it('does not trust source navigation attributes when parsing falls back', () => {
  const rows = renderedContentRows(
    compileWithFallback(
      {
        html: '<a class="forum-floor-link" href="https://www.v2ex.com/t/945124" data-forum-reply-floor="6" DATA-FORUM-REPLY-AUTHOR=alice>untrusted</a>',
        role: 'reply',
        source: 'v2ex',
        topicId: '945124'
      },
      true
    )
  );
  expect(rows.map((row) => row.html).join('')).not.toMatch(/data-forum-reply-/i);
  expect(rows.map((row) => row.html).join('')).toContain('untrusted');
});

it('does not infer V2EX targets from code, quoted examples, invalid floors or forged attributes', () => {
  const compilation = compiledForumContent({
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
  const first = prepareTopicContent(prepareTopicContent(topic));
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

function imageUrlsInPlannedRow(row: CompiledForumContentRow | { html: string }) {
  if (!('html' in row)) return [];
  return parseHtml(row.html)
    .querySelectorAll('*')
    .filter((image) => ['img', 'forum-inline-image'].includes(image.rawTagName?.toLowerCase() || ''))
    .map((image) => image.getAttribute('src'));
}

function rowHtml(row: CompiledForumContentRow) {
  if (!('html' in row)) throw new Error(`Expected HTML, got ${row.type}`);
  return row.html;
}

function expectSameGroup(ids: readonly (string | undefined)[]) {
  expect(ids[0]).toBeTruthy();
  expect(new Set(ids).size).toBe(1);
}

function logicalSliceForTag(
  row: Pick<CompiledForumContentRow, 'ancestorFrames'>,
  kind: 'blockquote' | 'callout' | 'details' | 'list' | 'listItem'
) {
  return row.ancestorFrames.find((frame) => frame.kind === kind);
}

function pollOrText(row: CompiledForumContentRow) {
  if (row.type === 'poll') return 'POLL';
  if (row.type === 'richText') return parseHtml(row.html).text;
  throw new Error(`Unexpected row type: ${row.type}`);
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
    compiledForumContent({ html, ...options }),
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
  expect(root.querySelectorAll('table')).toHaveLength(1);
  expect(rawHtmlStructure(html).balanced).toBe(true);
  expect(table?.querySelectorAll('tbody')).toHaveLength(1);
  return table!;
}

describe('Android topic content splitting', () => {
  it('strips forged compiler keys while preserving authored attribute values', () => {
    const prepared = prepareSanitizedForumContent(
      '<p title="A &amp; B" data-extra="&lt;keep&gt;" data-wz-node="forged">text</p>',
      { baseUrl: 'https://www.nodeseek.com/', source: 'nodeseek', role: 'opening' }
    );
    expect(selectedTexts(prepared.contentPlan.rows)).toEqual(['text']);
    const paragraph = parseHtml(
      renderedContentRows(prepared.contentPlan)
        .map((row) => row.html)
        .join('')
    ).querySelector('p')!;
    expect(paragraph.getAttribute('title')).toBe('A & B');
    expect(paragraph.getAttribute('data-extra')).toBe('<keep>');
    expect(paragraph.getAttribute('data-wz-node')).toBeUndefined();
  });

  it('keeps safe content in copy order and resolves only safe preview images', () => {
    const html =
      '<p>前<script>unsafe()</script><a href="javascript:unsafe()">链接</a><img src="/image.png" onerror="unsafe()"><b>后</b></p>' +
      '<table><caption>标题</caption><tr><td>A&amp;B</td><td>尾👩‍💻</td></tr></table>' +
      '<pre><code>code &lt; line\nsecond</code></pre>';
    const { contentHtml, contentPlan } = prepareSanitizedForumContent(html, {
      baseUrl: 'https://example.com/',
      source: 'yaohuo',
      role: 'reply'
    });
    expect(selectedTexts(contentPlan.rows).join('\n').replace(/\s+/gu, ' ').trim()).toBe(
      '前链接后 标题 A&B 尾👩‍💻 code < line second'
    );
    expect(contentPlan.previewImages.map((image) => image.source)).toEqual(['https://example.com/image.png']);
    const rendered = renderedContentRows(contentPlan)
      .map((row) => row.html)
      .join('');
    expect(contentHtml + rendered).not.toMatch(/<script|javascript:|onerror=|unsafe\(\)/i);
  });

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

  it.each(['reply', 'signature'] as const)(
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

  it('keeps emoji with adjacent text when previewable images exhaust a row', () => {
    const emoji = '<img src="https://img.example/emoji/joy.png" alt=":joy:">';
    const pictures = Array.from({ length: 5 }, (_, i) => `https://img.example/${i}.webp`);
    const markup = pictures.map((url) => `<img src="${url}">`);
    const html = `<p>${markup.slice(0, 4).join('')}前${emoji.repeat(6)}后${markup[4]}</p>`;
    const plan = compilePost('nodeseek', 'reply', html);

    const emojiRow = plan.rows.find((row) => selectedTexts([row]).includes('前后'));
    expect(emojiRow && imageUrlsInPlannedRow(emojiRow).filter((src) => src?.includes('/emoji/'))).toHaveLength(6);
    expect(plan.rows.reduce((count, row) => count + row.networkMediaCount, 0)).toBe(pictures.length + 6);
    expect(selectedTexts(plan.rows)).toEqual(['前后']);
    expect(plan.previewImages.map((image) => image.source)).toEqual(pictures);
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

    expect(pure.rows.every((row) => row.type === 'richText')).toBe(true);
    const inline = renderedContentRows(pure).map((row) => parseHtml(row.html).querySelectorAll('forum-inline-image'));
    expect(inline.every((images) => images.length > 0 && images.length <= 4)).toBe(true);
    expect(inline.flat().map((image) => image.getAttribute('src'))).toEqual(urls);
    expect(pure.previewImages.map((image) => image.source)).toEqual(urls);
    expect(mixed.rows.map((row) => row.type)).toEqual(['richText']);
    expect(lightbox.rows).toEqual([
      expect.objectContaining({
        type: 'richText',
        html: expect.stringContaining('https://img.example/original.webp')
      })
    ]);
  });

  it('keeps a protected email and its adjacent image in the reply when copied', () => {
    const html =
      '<p>前文 [email protected] <img src="/flow.png" alt="图">' +
      '<span class="__cf_email__" data-cfemail="4230272326273002273a232f322e276c212d2f">[email&nbsp;protected]</span><br>后文</p>';
    const { contentPlan } = prepareSanitizedForumContent(html, {
      baseUrl: 'https://www.nodeseek.com/',
      source: 'nodeseek',
      role: 'reply'
    });
    expect(contentPlan.previewImages.map((image) => image.source)).toEqual(['https://www.nodeseek.com/flow.png']);
    expect(selectedTexts(contentPlan.rows).join('')).toMatch(/前文 \[email protected\].*reader@example.com\s*后文/s);
  });

  it('compiles nested opening quotes and polls into ordered typed parent rows', () => {
    const poll = { name: 'choice', options: [{ id: 'a', label: 'A' }] };
    const html =
      '<section><p>before</p><div><aside class="quote" data-post="8" data-topic="77" data-username="bob"><div class="title">bob:</div><blockquote>preview</blockquote></aside></div><p>after</p></section>' +
      '<forum-discourse-poll name="choice"></forum-discourse-poll><p>end</p>';

    const compilation = compiledForumContent({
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

  it('compiles NodeSeek opening and reply polls at their marker position', () => {
    const poll = { id: '3028', options: [{ id: 'a', label: 'A' }] };
    const html = '<p>投票前</p><forum-nodeseek-poll id="3028"></forum-nodeseek-poll><p>投票后</p>';

    for (const role of ['opening', 'reply'] as const) {
      const rows = compiledForumContent({ html, polls: [poll], role, source: 'nodeseek' }).rows;

      expect(rows.map((row) => row.type)).toEqual(['richText', 'poll', 'richText']);
      expect(rows[1]).toMatchObject({ poll, type: 'poll' });
    }
  });

  it.each(['caption', 'cell'] as const)('keeps a table caption and its %s poll exactly once', (placement) => {
    const poll = { name: 'choice', options: [{ id: 'a', label: 'A' }] };
    const marker = '<forum-discourse-poll name="choice"></forum-discourse-poll>';
    const compilation = compiledForumContent({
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

  it('fail-closes an opaque island instead of moving its typed marker to the end', () => {
    const poll = { name: 'choice', options: [{ id: 'a', label: 'A' }] };
    const html =
      '<p>before</p><forum-link-card href="https://example.com"><span>island-before</span><forum-discourse-poll name="choice"></forum-discourse-poll><span>island-after</span></forum-link-card><p>after</p>';

    const compilation = compiledForumContent({ html, polls: [poll], role: 'reply', source: 'linuxdo' });

    expect(compilation.rows.map((row) => row.type)).toEqual(['richText', 'richText', 'poll', 'richText']);
    expect(compilation.rows.map(pollOrText)).toEqual(['before', '内容过于复杂，请在原站查看。', 'POLL', 'after']);
    expect(renderedContentRows(compilation).every((row) => !row.html.includes('forum-link-card'))).toBe(true);
  });

  it('preserves ancestor identity, disclosure, and ordered-list continuation around typed rows', () => {
    const poll = { name: 'choice', options: [{ id: 'a', label: 'A' }] };
    const html =
      '<details id="panel" name="shared" open><summary>Title</summary><ol id="steps" start="7"><li id="entry">before<forum-discourse-poll name="choice"></forum-discourse-poll>after</li><li>tail</li></ol></details>';

    const rows = compiledForumContent({ html, polls: [poll], role: 'reply', source: 'linuxdo' }).rows;
    expect(rows.map((row) => row.type)).toEqual(['disclosureHeader', 'richText', 'poll', 'richText', 'richText']);
    expect(rows[0]).toMatchObject({
      defaultExpanded: true,
      disclosureKind: 'details',
      part: 'first',
      titleLabel: 'Title'
    });
    const groups = rows.slice(1).map((row) => row.ancestorFrames);
    for (const frames of groups) expect(frames.map((frame) => frame.kind)).toEqual(['details', 'list', 'listItem']);
    expectSameGroup([rows[0].semanticId, ...groups.map(([details]) => details.semanticId)]);
    expectSameGroup(groups.map(([, list]) => list.semanticId));
    const items = groups.map(([, , item]) => item.semanticId);
    expectSameGroup(items.slice(0, 3));
    expect(items[3]).not.toBe(items[0]);
    expect(rows.flatMap((row) => ('html' in row ? [parseHtml(row.html).text] : [])).join('')).toContain(
      'beforeaftertail'
    );
    expect(rows.every((row) => !('html' in row) || !row.html.includes('data-wz-'))).toBe(true);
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
    const compilation = compiledForumContent({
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

  it.each(['opening', 'reply', 'quoted-reply', 'accepted-answer'] as const)(
    'keeps native audio atomic and ordered in %s detail content',
    (role) => {
      const rows = renderedContentRows(
        compiledForumContent({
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

    const compilation = compiledForumContent({ html, polls: [poll], role: 'reply', source: 'linuxdo' });

    expect(compilation.rows.map(pollOrText)).toEqual(
      Array.from({ length: 1_000 }, (_, index) => [`part-${index}`, 'POLL']).flat()
    );
  });

  it('keeps a 2000-image paragraph ordered while bounding every planned row', () => {
    const sourceUrls = Array.from({ length: 2000 }, (_, index) => `https://img.example/${index}.webp`);
    const html = `<p>${sourceUrls.map((src, index) => `<img src="${src}" alt="image-${index}">`).join('')}</p>`;

    const { rows } = compilePost('nodeseek', 'opening', html);
    const urlsByRow = rows.map(imageUrlsInPlannedRow);
    expect(rows.map((row) => row.networkMediaCount)).toEqual(urlsByRow.map((urls) => urls.length));
    expect(urlsByRow.every((urls) => urls.length > 0 && urls.length <= 4)).toBe(true);
    expect(urlsByRow.flat()).toEqual(sourceUrls);
  });

  it.each([
    { label: 'sticker', wrapper: 'forum-sticker-row', tag: 'forum-sticker', attrs: '', size: '' },
    {
      label: 'emoji',
      wrapper: 'forum-inline-media-line',
      tag: 'forum-inline-image',
      attrs: ' class="emoji"',
      size: ' width="20" height="20"'
    }
  ])('counts every $tag source without charging text-only labels', ({ label, wrapper, tag, attrs, size }) => {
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
    if (label === 'emoji') expect(planned).toHaveLength(1);
    else expect(sources.every((row) => row.length <= 4)).toBe(true);
    expect(planned.map((row) => row.networkMediaCount)).toEqual(sources.map((row) => row.length));
    expect(sources.flat()).toEqual(urls);
    expect(rows.map((row) => row.text).join('')).toContain('local-emoji');
  });

  it('keeps oversized code in one complete semantic owner', () => {
    const sourceLines = Array.from({ length: 240 }, (_, index) => `line-${index + 1}:${'x'.repeat(90)}\n`);
    const rows = compilePost('linuxdo', 'reply', `<pre>${sourceLines.join('')}</pre>`).rows;
    const codeRows = rows.filter(
      (row): row is Extract<CompiledForumContentRow, { type: 'codeBlock' }> => row.type === 'codeBlock'
    );

    expect(codeRows).toHaveLength(1);
    expect(codeRows[0]).toMatchObject({
      part: 'only',
      segmentIndex: 0,
      text: sourceLines.join('')
    });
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

  it.each(['opening', 'reply'] as const)(
    'keeps image lines and authored blank lines when copying %s content',
    (role) => {
      const image =
        '<span><a href="https://img.example/a.png"><img alt="图" src="https://img.example/a.png"></a></span>';
      for (const lines of [1, 2, 3]) {
        const breaks = '<br>\n'.repeat(lines);
        const html = `<p>前文${breaks}${(image + breaks).repeat(4)}图注${breaks}${image}${breaks}后文</p>`;
        const { rows } = compilePost('nodeseek', role, html);
        expect(forumSelectionPlainText(rows)).toBe(
          ['前文', '图', '图', '图', '图', '图注', '图', '后文'].join('\n'.repeat(lines))
        );
      }
    }
  );

  const nodeSeekOpening = {
    baseUrl: 'https://www.nodeseek.com/post-1-1',
    source: 'nodeseek',
    role: 'opening',
    topicId: '1'
  } as const;
  const sticker =
    '<img class="sticker" width="120" height="99" alt="X" src="https://www.nodeseek.com/static/image/smiley/xhj032.png">';

  it('keeps author line breaks between runs of inline images and captions', () => {
    const image = '<img alt="图" width="20" height="20" src="https://img.example/a.png">';
    const captions = ['甲', '乙', '丙', '丁', '戊'];
    const html =
      '<div>引言' + image + '</div><div>' + captions.map((caption) => image + caption).join('<br>') + '</div>';
    const { contentPlan } = prepareSanitizedForumContent(html, nodeSeekOpening);
    expect(forumSelectionPlainText(contentPlan.rows)).toBe('引言图\n图甲\n图乙\n图丙\n图丁\n图戊');
  });

  it('copies paragraph and line breaks without adding breaks inside a split sticker row', () => {
    const video =
      '<video class="sticker" alt="Y" width="100" height="100"><source src="https://www.nodeseek.com/static/image/sticker/emoji/00.webm"></video>';
    const photo = '<img alt="I" width="600" height="300" src="https://img.example/a.jpg">';
    const html =
      `<p>左${photo.repeat(5)}<br>${sticker}右</p>` +
      `<p>左　${sticker.repeat(4)}中<br><br>${sticker}右</p>` +
      `<p>第二行<br>${video.repeat(3)}<br>&nbsp;末尾</p>`;
    const { contentPlan } = prepareSanitizedForumContent(html, nodeSeekOpening);
    expect(forumSelectionPlainText(contentPlan.rows)).toBe('左IIIII\nX右\n左　XXXX中\n\nX右\n第二行\nYYY\n\u00a0末尾');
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

  it('preserves nested code highlighting, line breaks, and escaped literals', () => {
    const [row] = compilePost(
      'linuxdo',
      'reply',
      '<pre><code><span style="color: #34d399">&lt;tag&gt;</span><br>next</code></pre>'
    ).rows;

    expect(row).toMatchObject({ text: '<tag>\nnext', type: 'codeBlock' });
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
    expect(forumSelectionPlainText(rows)).toBe(images.map(({ alt }, i) => `第${i}段 👩‍💻\n尾注\n${alt}`).join('\n'));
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
    expect(rows[0].semanticId).not.toBe(rows[1].semanticId);
    for (const row of [code, table]) {
      expect(row?.ancestorFrames).toMatchObject([
        { kind: 'details', semanticId: rows[0].semanticId },
        { kind: 'callout', semanticId: rows[1].semanticId }
      ]);
    }
    expect(code?.text).toBe(sourceLines.map((line) => parseHtml(line).text).join(''));
    expect(
      parseHtml(table?.html || '')
        .querySelectorAll('tr')
        .map((row) => row.text)
    ).toEqual(sourceTableRows.map((row) => parseHtml(row).text));
    expect(rows.every((row) => !('html' in row) || !row.html.includes('data-wz-'))).toBe(true);
  });

  it('caps a logical table column model at the existing DOM-node budget', () => {
    const bodyRows = Array.from(
      { length: 20 },
      (_, index) => `<tr><td colspan="80">row ${index + 1}</td><td colspan="80">value</td></tr>`
    );

    const plan = compilePost('nodeseek', 'opening', `<table><tbody>${bodyRows.join('')}</tbody></table>`);

    expect(plan.rows).toMatchObject([{ type: 'table', columns: 80 }]);
  });

  it('fills a table to the text budget and removes duplicate anchors only on continuations', () => {
    const values = ['a'.repeat(6_000), 'b'.repeat(6_000), 'c', 'd'.repeat(11_999), 'e'];
    const rows = values.map((value) => `<tr><td>${value}</td></tr>`);
    const plan = compilePost(
      'v2ex',
      'opening',
      `<table id="sizes" class="data"><tbody name="values">${rows.join('')}</tbody></table>`
    );
    const tables = plan.rows.map((row) => parsedBalancedTable(rowHtml(row)));
    expect(tables.map((table) => table.querySelectorAll('tr').length)).toEqual([2, 2, 1]);
    expect(tables.map((table) => table.getAttribute('id'))).toEqual(['sizes', undefined, undefined]);
    expect(tables.map((table) => table.querySelector('tbody')?.getAttribute('name'))).toEqual([
      'values',
      undefined,
      undefined
    ]);
    expect(tables.every((table) => table.classList.contains('data'))).toBe(true);
    expect(tables.flatMap((table) => table.querySelectorAll('td').map((cell) => cell.text))).toEqual(values);
    expect(selectedTexts(plan.rows)).toEqual(values);
  });

  it('groups a multi-row table only at complete tr boundaries', () => {
    const sourceUrls = Array.from({ length: 9 }, (_, index) => `https://img.example/table-row-${index}.webp`);
    const sourceRows = sourceUrls.map(
      (src, index) => `<tr data-row="${index}"><td>Row ${index}</td><td><img src="${src}"></td></tr>`
    );
    const html = `<table><tbody>${sourceRows.join('')}</tbody></table>`;

    const plan = compilePost('nodeseek', 'opening', html);
    const tables = plan.rows.map((row) => parsedBalancedTable(rowHtml(row)));

    expect(tables.every((table) => table.querySelectorAll('tr').length > 0)).toBe(true);
    expect(tables.flatMap((table) => table.querySelectorAll('tr').map((row) => row.getAttribute('data-row')))).toEqual(
      sourceUrls.map((_, index) => String(index))
    );
    expect(plan.rows.flatMap(imageUrlsInPlannedRow)).toEqual(sourceUrls);
    expect(plan.rows.every((row) => imageUrlsInPlannedRow(row).length <= 4)).toBe(true);
    expect(plan.rows.every((row) => domNodeCount(rowHtml(row)) <= 80)).toBe(true);
    expect(plan.rows.every((row) => maxElementDepth(rowHtml(row)) <= 64)).toBe(true);
    expect(plan.rows.every((row) => rowHtml(row).length <= 16_384)).toBe(true);
  });

  it.each([
    {
      name: 'a leading occupied column',
      body: '<tr><td rowspan="2">A</td><td>B</td></tr><tr><td>C</td></tr>',
      columns: 2,
      starts: [[0, 1], [1]],
      copy: 'A\tB\n\tC\n'
    },
    {
      name: 'a wider second row',
      body: '<tr><td rowspan="2">A</td><td>B</td></tr><tr><td>C</td><td>D</td></tr>',
      columns: 3,
      starts: [
        [0, 1],
        [1, 2]
      ],
      copy: 'A\tB\n\tC\tD\n'
    },
    {
      name: 'an interior occupied column followed by colspan',
      body: '<tr><td>A</td><th rowspan="2">B</th><td>C</td></tr><tr><td>D</td><td colspan="2">E</td></tr>',
      columns: 4,
      starts: [
        [0, 1, 2],
        [0, 2]
      ],
      copy: 'A\tB\tC\nD\t\tE\t\n'
    },
    {
      name: 'rowspan zero and colspan across adjacent identical row groups',
      body:
        '<tbody><tr><th rowspan="0" colspan="2">A</th><td>B</td></tr><tr><td>C</td><td>D</td></tr></tbody>' +
        '<tbody><tr><td>E</td><td>F</td></tr></tbody>',
      columns: 4,
      starts: [
        [0, 2],
        [2, 3],
        [0, 1]
      ],
      copy: 'A\t\tB\n\t\tC\tD\nE\tF\n'
    }
  ])('aligns rendered and copied table columns for $name (TOPIC-01)', ({ body, columns, starts, copy }) => {
    const [row] = prepareSanitizedForumContent('<table>' + body + '</table>', {
      baseUrl: 'https://linux.do/',
      source: 'linuxdo',
      role: 'opening'
    }).contentPlan.rows;
    if (row?.type !== 'table') throw new Error('Missing compiled table');
    expect(row.columns).toBe(columns);
    expect(row.cellPositions.map((cells) => cells.map((cell) => cell.column))).toEqual(starts);
    expect(parseHtml(row.html).querySelectorAll('tbody')).toHaveLength(
      parseHtml(body).querySelectorAll('tbody').length
    );
    const { owners } = selectionToken(row);
    expect(owners.map(({ text, trailing }) => text + trailing.map((run) => run.text).join('')).join('')).toBe(copy);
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

    const plan = compilePost(
      'nodeseek',
      'opening',
      `<table><tbody>${[...connectedRows, ...independentRows].join('')}</tbody></table>`
    );
    const renderedRowGroups = plan.rows.map((row) => parseHtml(rowHtml(row)).querySelectorAll('tr'));

    expect(renderedRowGroups[0].map((row) => row.text)).toEqual(['connected', '', '', '']);
    expect(
      renderedRowGroups
        .slice(1)
        .flat()
        .map((row) => row.text)
    ).toEqual(Array.from({ length: 4 }, (_, index) => `independent-${index}`));
    expect(plan.rows.every((row) => imageUrlsInPlannedRow(row).length <= 4)).toBe(true);
    expect(plan.rows.flatMap(imageUrlsInPlannedRow)).toEqual(
      ['rowspan', 'after'].flatMap((group) =>
        Array.from({ length: 4 }, (_, index) => `https://img.example/${group}-${index}.webp`)
      )
    );
    expect(renderedRowGroups[0]?.[0]?.querySelector('td')?.getAttribute('rowspan')).toBe('4');
    expectSameGroup(plan.rows.map((row) => row.semanticId));
    expect(plan.rows.map((row) => row.part)).toEqual(['first', 'last']);
  });

  it('fail-closes one table row that cannot be split safely', () => {
    const sourceUrls = Array.from({ length: 9 }, (_, index) => `https://img.example/table-cell-${index}.webp`);
    const html = `<table><tbody><tr id="oversized-row"><td class="label">One logical row</td><td class="media">${sourceUrls
      .map((src) => `<img src="${src}">`)
      .join('')}</td></tr></tbody></table>`;

    const plan = compilePost('nodeseek', 'opening', html);
    expect(plan.rows).toHaveLength(1);
    expect(rowHtml(plan.rows[0])).toBe('<p>内容过于复杂，请在原站查看。</p>');
  });

  it('replaces only the oversized image in both the displayed and copied text', () => {
    const oversized = '<img src="https://img.example/oversized.webp" alt="' + 'x'.repeat(17_000) + '">';
    const html = '<p>前' + sticker.repeat(8) + '后</p><p>' + oversized + '</p><p>末尾</p>';
    const { contentPlan } = prepareSanitizedForumContent(html, nodeSeekOpening);
    const displayed = renderedContentRows(contentPlan)
      .map((row) => row.html)
      .join('');
    expect(displayed).toContain('内容过于复杂，请在原站查看。');
    expect(displayed).not.toContain('oversized.webp');
    expect(forumSelectionPlainText(contentPlan.rows)).toBe('前XXXXXXXX后\n内容过于复杂，请在原站查看。\n末尾');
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

    const [header] = rows;
    if (header.type !== 'terminalReportHeader') throw new Error('Expected a terminal report');
    expect(header.tabs.map((tab) => tab.title)).toEqual(tabs.map((tab) => tab.id));
    expect(header.defaultTabId).toBe(header.tabs[0].id);
    expect(new Set(header.tabs.map((tab) => tab.id)).size).toBe(tabs.length);
    const code = rows.slice(1).map((row) => {
      const frame = row.ancestorFrames.find((ancestor) => ancestor.kind === 'terminalTab');
      if (row.type !== 'codeBlock' || frame?.reportSemanticId !== header.semanticId)
        throw new Error('Expected terminal code');
      return { tabId: frame.tabId, text: row.text };
    });
    tabs.forEach((tab, index) => {
      const lines = code
        .filter((block) => block.tabId === header.tabs[index].id)
        .map((block) => block.text)
        .join('')
        .split('\n');
      expect(lines).toEqual(Array.from({ length: 24 }, (_, line) => `${tab.id}-line-${line}`));
    });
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

    const rows = compiledForumContent({ html, polls: [poll], role: 'opening', source: 'linuxdo' }).rows;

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

    const rows = compilePost('nodeseek', 'opening', html).rows;
    const plannedUrls = rows.flatMap(imageUrlsInPlannedRow);

    expect(rows.every((row) => imageUrlsInPlannedRow(row).length <= 4)).toBe(true);
    expect(rows.every((row) => maxElementDepth(rowHtml(row)) <= 64)).toBe(true);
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

  it('keeps oversized continuous text and its Unicode graphemes in one owner', () => {
    const visibleText = `${'a'.repeat(11_999)}👩‍💻&tail${'b'.repeat(4_500)}`;
    const html = `<p>${visibleText.replace('&', '&amp;')}</p>`;

    const rows = compilePost('nodeseek', 'opening', html).rows;
    expect(rows).toHaveLength(1);
    expect(parseHtml(rowHtml(rows[0])).text).toBe(visibleText);
    expect(rows[0]?.part).toBe('only');
  });

  it('splits a mixed subtree only at discrete media boundaries', () => {
    const leading = '前'.repeat(13_000);
    const trailing = '后'.repeat(13_000);
    const rows = compilePost(
      'nodeseek',
      'opening',
      `<div><p>${leading}</p><img src="https://img.example/discrete.webp"><h2>${trailing}</h2></div>`
    ).rows;

    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.networkMediaCount)).toEqual([0, 1, 0]);
    expect(rows.map((row) => parseHtml(rowHtml(row)).text)).toEqual([leading, '', trailing]);
    expect(imageUrlsInPlannedRow(rows[1])).toEqual(['https://img.example/discrete.webp']);
  });

  it('keeps an anchor identity only on the first continuation row', () => {
    const html = `<div id="target" name="target">${Array.from(
      { length: 12 },
      (_, index) => `<img src="https://img.example/${index}.webp">`
    ).join('')}</div>`;

    const rows = compilePost('nodeseek', 'opening', html).rows;

    expect(rows.length).toBeGreaterThan(1);
    const [first, ...rest] = rows.map(rowHtml);
    expect(first).toContain('id="target"');
    expect(first).toContain('name="target"');
    expect(rest.every((fragment) => !/\s(?:id|name)="target"/.test(fragment))).toBe(true);
  });

  it('continues ordered-list numbering across planned rows', () => {
    const zero = compilePost('nodeseek', 'opening', '<ol><li value="0">zero</li><li>one</li></ol>').rows;
    expect(forumSelectionPlainText(zero)).toBe('zero\none');
    expect(
      zero.map(
        (row) => row.ancestorFrames.find((frame: ForumContentAncestorFrame) => frame.kind === 'listItem')?.marker
      )
    ).toEqual([0, 1]);
    const html = `<ol start="3">${Array.from(
      { length: 9 },
      (_, index) => `<li>item ${index}<img src="https://img.example/list-${index}.webp"></li>`
    ).join('')}</ol>`;

    const rows = compilePost('nodeseek', 'opening', html).rows;

    expect(rows).toHaveLength(9);
    expect(
      rows.map(
        (row) => row.ancestorFrames.find((frame: ForumContentAncestorFrame) => frame.kind === 'listItem')?.marker
      )
    ).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expectSameGroup(rows.map((row) => logicalSliceForTag(row, 'list')?.semanticId));
  });

  it('keeps one logical ordered-list item number across its media continuations', () => {
    const sourceUrls = Array.from({ length: 10 }, (_, index) => `https://img.example/list-continuation-${index}.webp`);
    const html = `<ol start="3"><li id="first-item">${sourceUrls
      .slice(0, 9)
      .map((src) => `<img src="${src}">`)
      .join('')}</li><li id="second-item"><img src="${sourceUrls[9]}"></li></ol>`;

    const rows = compilePost('nodeseek', 'opening', html).rows;
    const itemFrames = rows.map((row) =>
      row.ancestorFrames.find((frame: ForumContentAncestorFrame) => frame.kind === 'listItem')
    );

    expect(rows).toHaveLength(4);
    expect(itemFrames.map((frame) => frame?.marker)).toEqual([3, 3, 3, 4]);
    expect(itemFrames.map((frame) => frame?.part)).toEqual(['first', 'middle', 'last', 'only']);
    expectSameGroup(itemFrames.slice(0, 3).map((frame) => frame?.semanticId));
    expect(itemFrames[3]?.semanticId).not.toBe(itemFrames[0]?.semanticId);
    expect(rows.every((row) => !rowHtml(row).includes('data-wz-'))).toBe(true);
    expect(rows.flatMap(imageUrlsInPlannedRow)).toEqual(sourceUrls);
  });

  it('gives oversized details fragments one stable group and unique part semantics', () => {
    const sourceUrls = Array.from({ length: 9 }, (_, index) => `https://img.example/details-${index}.webp`);
    const html = `<details id="details-anchor" name="details-name" data-wz-details-group="spoof" data-wz-details-part="last"><summary>Stable summary</summary><p>${sourceUrls
      .map((src) => `<img src="${src}">`)
      .join('')}</p></details>`;

    const plan = compilePost('nodeseek', 'opening', html);
    expect(plan.rows).toHaveLength(4);
    expect(plan.rows[0]).toMatchObject({
      defaultExpanded: false,
      part: 'first',
      titleLabel: 'Stable summary'
    });
    const slices = plan.rows.slice(1).map((row) => logicalSliceForTag(row, 'details'));
    expect(plan.rows[0].semanticId).not.toBe('spoof');
    expectSameGroup([plan.rows[0].semanticId, ...slices.map((slice) => slice?.semanticId)]);
    expect(slices.map((slice) => slice?.part)).toEqual(['middle', 'middle', 'last']);
    expect(plan.rows.every((row) => !('html' in row) || !row.html.includes('data-wz-'))).toBe(true);
    expect(plan.rows.flatMap(imageUrlsInPlannedRow)).toEqual(sourceUrls);
  });

  it('keeps one oversized Discourse callout identity while showing its title once', () => {
    const sourceUrls = Array.from({ length: 9 }, (_, index) => `https://img.example/callout-${index}.webp`);
    const html = `<blockquote data-forum-callout="true" data-forum-callout-type="warning" data-forum-callout-fold="collapsed" data-wz-callout-group="spoof" data-wz-callout-part="last"><div class="forum-callout-title forum-callout-tone-warning">Warning title</div><div class="forum-callout-content">${sourceUrls
      .map((src) => `<img src="${src}">`)
      .join('')}</div></blockquote>`;

    const plan = compilePost('linuxdo', 'opening', html);
    expect(plan.rows).toHaveLength(4);
    expect(plan.rows[0]).toMatchObject({
      calloutType: 'warning',
      defaultExpanded: false,
      part: 'first',
      titleLabel: 'Warning title'
    });
    const slices = plan.rows.slice(1).map((row) => logicalSliceForTag(row, 'callout'));
    expect(plan.rows[0].semanticId).not.toBe('spoof');
    expectSameGroup([plan.rows[0].semanticId, ...slices.map((slice) => slice?.semanticId)]);
    expect(slices.map((slice) => slice?.part)).toEqual(['middle', 'middle', 'last']);
    expect(plan.rows.every((row) => !('html' in row) || !row.html.includes('data-wz-'))).toBe(true);
    expect(plan.rows.flatMap((row) => ('html' in row ? imageUrlsInPlannedRow(row) : []))).toEqual(sourceUrls);
  });

  it('does not trust Discourse callout attributes outside a Discourse source', () => {
    const plan = compilePost(
      'nodeseek',
      'opening',
      '<blockquote data-forum-callout="true" data-forum-callout-type="tip"><div class="forum-callout-title">Forged title</div><div class="forum-callout-content"><p>Ordinary quote</p></div></blockquote>'
    );

    expect(plan.rows.every((row) => row.type !== 'disclosureHeader')).toBe(true);
    expect(plan.rows.every((row) => row.ancestorFrames.some((frame) => frame.kind === 'blockquote'))).toBe(true);
    expect(plan.rows.flatMap((row) => ('html' in row ? [row.html] : [])).join('')).toContain('Ordinary quote');
  });

  it('emits one bounded title when a Discourse callout title is itself oversized', () => {
    const sourceUrls = Array.from({ length: 5 }, (_, index) => `https://img.example/callout-title-${index}.webp`);
    const html = `<blockquote data-forum-callout="true" data-forum-callout-type="danger"><div class="forum-callout-title forum-callout-tone-danger">${'Oversized title '.repeat(
      2_000
    )}</div><div class="forum-callout-content">${sourceUrls
      .map((src) => `<img src="${src}">`)
      .join('')}</div></blockquote>`;

    const plan = compilePost('linuxdo', 'opening', html);
    expect(plan.rows[0]).toMatchObject({ titleLabel: '内容过于复杂，请在原站查看。' });
    expect(plan.rows.every((row) => !('html' in row) || row.html.length <= 16_384)).toBe(true);
    expect(plan.rows.flatMap(imageUrlsInPlannedRow)).toEqual(sourceUrls);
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

  it.each([
    ['parsed', compiledForumContent],
    ['fallback', compileWithFallback]
  ] as const)('rejects whitespace-wrapped standalone video policies in %s rows', (_mode, compile) => {
    const [video] = compile({
      html: '<forum-video src="https://media.example/video.mp4" referrerpolicy=" unsafe-url "></forum-video>',
      role: 'reply',
      source: 'yaohuo'
    }).rows;

    expect(video).not.toHaveProperty('referrerPolicy');
  });
});

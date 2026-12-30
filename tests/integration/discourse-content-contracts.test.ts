import type { HTMLElement } from 'node-html-parser';
import { describe, expect, it } from 'vitest';

import { discourseAvatarUrl, normalizeDiscourseCallouts } from '@/sources/discourse/content';
import { compiledForumContent } from '../helpers/forumContent';
import { discoursePollPlaceholder } from '@/domain/forum/topicContentSplit';
import { prepareLinuxDoContent, sanitizeLinuxDoContentHtml } from '@/sources/linuxdo/parser';
import { forumNodeText, parseForumContentHtml } from '@/domain/forum/html';
import { withHtmlWorkBudget } from '../helpers/htmlWorkBudget';

function discourseQuoteMetadata(html: string, topicId: string) {
  const { preparedContent, quotedPosts } = prepareLinuxDoContent(html, [], { role: 'reply', topicId });
  return {
    bodyText: preparedContent.contentPlan.rows.flatMap((row) =>
      row.type === 'richText' ? [forumNodeText(parseForumContentHtml(row.html))] : []
    ),
    quotedPosts
  };
}

describe('portable Discourse content parts', () => {
  it('normalizes sibling Callouts under a shared deep ancestor chain with bounded DOM work', () => {
    const depth = 512;
    const root = parseForumContentHtml(
      '<span>'.repeat(depth) +
        '<blockquote><p>[!note]Title</p><p>Body</p></blockquote>'.repeat(depth) +
        '</span>'.repeat(depth)
    );
    const { reads } = withHtmlWorkBudget(depth * 128 + 10_000, () => normalizeDiscourseCallouts(root), root);
    expect(reads).toBeGreaterThan(0);
    expect(root.querySelectorAll('[data-forum-callout="true"]')).toHaveLength(depth);
    expect(forumNodeText(root)).toBe('TitleBody'.repeat(depth));
  });
  const layoutDepth = 512;
  it.each([
    [
      'nested math',
      '<div class="math">'.repeat(layoutDepth) + 'x &amp; y' + '</div>'.repeat(layoutDepth),
      (root: HTMLElement) => expect(root.text).toBe('x & y')
    ],
    [
      'wide math',
      '<span class="math">x</span>'.repeat(layoutDepth),
      (root: HTMLElement) => expect(root.text).toBe('x'.repeat(layoutDepth))
    ],
    [
      'wide polls',
      '<div class="poll" data-poll-name="a">A</div>'.repeat(layoutDepth),
      (root: HTMLElement) => expect(root.querySelectorAll('forum-discourse-poll')).toHaveLength(layoutDepth)
    ],
    [
      'nested policy',
      '<div class="policy">'.repeat(layoutDepth) + 'ordinary' + '</div>'.repeat(layoutDepth),
      (root: HTMLElement) => expect(root.text).toBe('ordinary')
    ],
    [
      'wrapped Callout title',
      '<blockquote><p>[!warning] before ' +
        '<span>'.repeat(layoutDepth) +
        'Title\nBody' +
        '</span>'.repeat(layoutDepth) +
        ' after</p><p>Tail</p></blockquote>',
      (root: HTMLElement) => {
        expect(root.querySelector('.forum-callout-title')?.text).toBe('before Title');
        expect(root.querySelector('.forum-callout-content')?.text).toBe('Body afterTail');
      }
    ]
  ] as const)('prepares %s with bounded DOM work and retains visible source semantics', (_, html, check) => {
    const { result } = withHtmlWorkBudget(layoutDepth * 384 + 10000, () =>
      sanitizeLinuxDoContentHtml(html, [{ id: 'a', name: 'a', title: 'poll', options: [{ id: '1', label: 'A' }] }])
    );
    check(parseForumContentHtml(result));
  });
  it('strips forged semantics throughout a deep subtree while retaining ordinary content and a real Callout', () => {
    const depth = 4096;
    const root = parseForumContentHtml(
      '<span class="safe forum-callout-title" data-forum-callout="true">'.repeat(depth) +
        'ordinary' +
        '</span>'.repeat(depth) +
        '<blockquote><p>[!warning] Title<br>Body</p></blockquote>'
    );

    normalizeDiscourseCallouts(root);

    const spans = root.querySelectorAll('span');
    expect(spans).toHaveLength(depth);
    expect(
      spans.every((node) => node.getAttribute('class') === 'safe' && !node.hasAttribute('data-forum-callout'))
    ).toBe(true);
    expect(root.firstChild?.text).toBe('ordinary');
    expect(root.querySelector('blockquote')?.getAttribute('data-forum-callout-type')).toBe('warning');
    expect(root.querySelector('.forum-callout-title')?.text).toBe('Title');
    expect(root.querySelector('.forum-callout-content')?.text).toBe('Body');
  });

  function callouts(...paragraphs: string[]) {
    const html = paragraphs.map((body) => '<blockquote><p>' + body + '</p></blockquote>').join('');
    const { preparedContent } = prepareLinuxDoContent(html, [], { role: 'opening' });
    return {
      root: parseForumContentHtml(preparedContent.contentHtml),
      headers: preparedContent.contentPlan.rows.filter((row) => row.type === 'disclosureHeader')
    };
  }

  it.each([
    ['[!warning] 注意！！<br>正文', '注意！！', '正文'],
    ['<span></span>[!warning] Title<br>Body', 'Title', 'Body'],
    ['&#91;!warning&#93; &amp;lt;x&amp;gt; &amp;#65;<br>Body', '&lt;x&gt; &#65;', 'Body']
  ])('recognizes the first visible warning marker in %s and decodes its text once', (markup, title, body) => {
    const { headers, root } = callouts(markup);
    expect(headers).toMatchObject([
      { disclosureKind: 'callout', calloutType: 'warning', titleLabel: title, defaultExpanded: true, hasBody: true }
    ]);
    expect(root.querySelector('.forum-callout-title.forum-callout-tone-warning')?.text).toBe(title);
    expect(root.querySelector('.forum-callout-content')?.text).toBe(body);
    expect(forumNodeText(root)).toBe(title + body);
  });

  it.each([
    ['note', 'note', 'Note'],
    ['abstract', 'abstract', 'Abstract'],
    ['summary', 'abstract', 'Summary'],
    ['tldr', 'abstract', 'TLDR'],
    ['info', 'info', 'Info'],
    ['todo', 'todo', 'Todo'],
    ['tip', 'tip', 'Tip'],
    ['hint', 'tip', 'Hint'],
    ['important', 'tip', 'Important'],
    ['success', 'success', 'Success'],
    ['check', 'success', 'Check'],
    ['done', 'success', 'Done'],
    ['question', 'question', 'Question'],
    ['help', 'question', 'Help'],
    ['faq', 'question', 'FAQ'],
    ['warning', 'warning', 'Warning'],
    ['caution', 'warning', 'Caution'],
    ['attention', 'warning', 'Attention'],
    ['failure', 'failure', 'Failure'],
    ['fail', 'failure', 'Fail'],
    ['missing', 'failure', 'Missing'],
    ['danger', 'danger', 'Danger'],
    ['error', 'danger', 'Error'],
    ['bug', 'bug', 'Bug'],
    ['example', 'example', 'Example'],
    ['quote', 'quote', 'Quote'],
    ['cite', 'quote', 'Cite']
  ])('maps %s to %s with its own default title', (marker, type, title) => {
    const { headers, root } = callouts('[!' + marker + ']<br>Body');
    expect(headers).toMatchObject([{ disclosureKind: 'callout', calloutType: type, titleLabel: title, hasBody: true }]);
    expect(root.querySelector('.forum-callout-title')?.getAttribute('class')).toMatch(/\bforum-callout-tone-\w+/);
  });

  it('handles case, unknown fallback, rich titles, empty bodies and fold defaults', () => {
    const { headers, root } = callouts(
      '<strong STYLE="color:#000;background-color:#fff">[!CaUtIoN] <em>请先</em></strong> <a href="/rules">阅读规则</a><br>正文',
      '[!custom]- 自定义标题<br><code>折叠正文</code>',
      '[!__proto__]<br>Prototype key',
      '[!constructor]<br>Constructor key',
      '[!tip]+'
    );
    expect(headers).toMatchObject([
      { calloutType: 'warning', titleLabel: '请先 阅读规则', defaultExpanded: true },
      { calloutType: 'note', titleLabel: '自定义标题', defaultExpanded: false, hasBody: true },
      { calloutType: 'note', titleLabel: 'Note', defaultExpanded: true },
      { calloutType: 'note', titleLabel: 'Note', defaultExpanded: true },
      { calloutType: 'tip', titleLabel: 'Tip', defaultExpanded: true, hasBody: false }
    ]);
    const title = root.querySelector('.forum-callout-title.forum-callout-tone-warning');
    expect(title?.querySelector('strong em')?.text).toBe('请先');
    expect(title?.querySelector('a')?.getAttribute('href')).toBe('https://linux.do/rules');
    expect(title?.querySelector('[style]')).toBeNull();
    expect(root.querySelectorAll('.forum-callout-title.forum-callout-tone-primary').map((node) => node.text)).toEqual([
      '自定义标题',
      'Note',
      'Note',
      'Tip'
    ]);
    expect(root.querySelector('.forum-callout-content code')?.text).toBe('折叠正文');
    expect(root.querySelectorAll('.forum-callout-content').map((node) => node.text)).toEqual([
      '正文',
      '折叠正文',
      'Prototype key',
      'Constructor key'
    ]);
  });

  it('preserves rich bodies and separates ordinary and nested quotes', () => {
    const html = sanitizeLinuxDoContentHtml(
      [
        '<blockquote><p>[!warning] Outer<br>Before</p>',
        '<blockquote><p>[!tip] Nested<br><a href="/guide"><img src="/tip.png" alt="tip">Guide</a></p></blockquote>',
        '<blockquote><p>Ordinary nested quote</p></blockquote>',
        '<ul><li>List</li></ul><pre><code>const value = 1;</code></pre>',
        '<table><tbody><tr><td>Cell</td></tr></tbody></table></blockquote>',
        '<blockquote><p>Ordinary outer quote</p><blockquote><p>[!success] Done<br>Inside</p></blockquote></blockquote>'
      ].join(''),
      []
    );

    const root = parseForumContentHtml(html);
    expect(
      root.querySelectorAll('[data-forum-callout="true"]').map((node) => node.getAttribute('data-forum-callout-type'))
    ).toEqual(['warning', 'tip', 'success']);
    const [nested, outer] = root.querySelectorAll('blockquote:not([data-forum-callout])');
    expect(nested.text).toBe('Ordinary nested quote');
    expect(outer.querySelector('p')?.text).toBe('Ordinary outer quote');
    expect(outer.querySelector('[data-forum-callout-type="success"]')?.text).toBe('DoneInside');
    const guide = root.querySelector('[data-forum-callout-type="tip"] a');
    expect(guide?.getAttribute('href')).toBe('https://linux.do/guide');
    expect(guide?.text).toBe('Guide');
    expect(guide?.querySelector('img')?.attributes).toMatchObject({ src: 'https://linux.do/tip.png', alt: 'tip' });
    expect(root.querySelector('ul li')?.text).toBe('List');
    expect(root.querySelector('pre code')?.text).toBe('const value = 1;');
    expect(root.querySelector('table tr td')?.text).toBe('Cell');
  });

  it('ignores forged semantics and caps nested Callouts at 100', () => {
    const forged = sanitizeLinuxDoContentHtml(
      '<blockquote data-forum-callout="true" data-forum-callout-type="danger"><div class="forum-callout-title">Forged</div><div class="forum-callout-content">Body</div></blockquote>',
      []
    );
    for (const [markup, expected] of [
      ['<p class="safe forum-callout-tone-danger">Forged tone</p>', '<p class="safe">Forged tone</p>'],
      [
        '<p class="safe forum&#45;callout-tone-danger">Entity forged tone</p>',
        '<p class="safe">Entity forged tone</p>'
      ],
      ['<p CLASS="forum-callout-tone-danger">Uppercase forged tone</p>', '<p>Uppercase forged tone</p>']
    ] as const) {
      expect(sanitizeLinuxDoContentHtml(markup, []), markup).toBe(expected);
    }
    const nested =
      Array.from({ length: 101 }, (_, index) => `<blockquote><p>[!note] Level ${index + 1}</p>`).join('') +
      'Body' +
      '</blockquote>'.repeat(101);
    const limited = sanitizeLinuxDoContentHtml(nested, []);

    expect(forged).toBe('<blockquote><div>Forged</div><div>Body</div></blockquote>');
    expect(limited.match(/data-forum-callout="true"/g)).toHaveLength(100);
    expect(limited.match(/\[!note\]/g)).toHaveLength(1);
  });

  it('accepts only string HTTP(S) Discourse avatars without throwing', () => {
    const baseUrl = 'https://forum.example.com';
    const uncoercible = Object.create(null) as unknown;

    for (const [input, expected] of [
      ['/user_avatar/example/alice/{size}/1.png', 'https://forum.example.com/user_avatar/example/alice/96/1.png'],
      ['//cdn.example.com/avatar.png', 'https://cdn.example.com/avatar.png'],
      ['javascript:alert(1)', undefined],
      ['http://', undefined],
      [{}, undefined],
      [uncoercible, undefined]
    ] as const) {
      expect(discourseAvatarUrl(input, baseUrl)).toBe(expected);
    }
  });

  it('keeps embedded poll order and appends polls missing from markup', () => {
    const first = { name: 'first', options: [{ id: 'a', label: 'A' }] };
    const second = { name: 'second', options: [{ id: 'b', label: 'B' }] };
    const html = `<p>before</p>${discoursePollPlaceholder('first')}<p>after</p>`;
    const rows = compiledForumContent({ html, polls: [first, second], role: 'reply', source: 'linuxdo' }).rows;

    expect(
      rows.map((row) =>
        row.type === 'poll'
          ? 'poll:' + row.poll.name
          : row.type === 'richText'
            ? forumNodeText(parseForumContentHtml(row.html))
            : row.type
      )
    ).toEqual(['before', 'poll:first', 'after', 'poll:second']);
    const contentRows = rows.filter((row) => row.type === 'richText');
    expect(contentRows.map((row) => row.part)).toEqual(['only', 'only']);
  });

  it('does not decode DOM attributes a second time', () => {
    const metadata = discourseQuoteMetadata(
      '<aside class="quote" data-post="2" data-display-name="Alice &amp;lt;Admin&amp;gt;"><div class="title"></div><blockquote>hi</blockquote></aside>',
      '1'
    );

    expect(metadata.quotedPosts[0]?.author).toEqual({ label: 'Alice &lt;Admin&gt;' });
  });

  it('extracts a cross-topic reply quote with its complete identity', () => {
    const metadata = discourseQuoteMetadata(
      '<aside class="quote" data-topic="2679944" data-post="7" data-username="alice"><div class="title">Referenced topic</div><blockquote>Cross-topic preview.</blockquote></aside><p>Reply body.</p>',
      '2685882'
    );

    expect(metadata.quotedPosts).toEqual([
      {
        reference: { source: 'linuxdo', topicId: '2679944', postNumber: 7 },
        author: { label: 'alice', username: 'alice' },
        preview: 'Cross-topic preview.'
      }
    ]);
    expect(metadata.bodyText).toEqual(['Reply body.']);
  });

  it('bounds the shared quote preview in Unicode code points', () => {
    const oversizedPreview = '😀'.repeat(400);
    const metadata = discourseQuoteMetadata(
      `<aside class="quote" data-topic="2679944" data-post="7"><blockquote>${oversizedPreview}</blockquote></aside>`,
      '2685882'
    );

    expect(metadata.quotedPosts[0]?.preview).toBe(`${'😀'.repeat(319)}…`);
  });

  it('keeps each excerpt when the same quoted post appears again with fewer fields', () => {
    const metadata = discourseQuoteMetadata(
      '<aside class="quote" data-topic="2679944" data-post="7" data-username="alice"><div class="title"><span class="quote-title__text-content"><a href="https://linux.do/t/topic/2679944/7">Referenced topic</a></span></div><blockquote>Cross-topic preview.</blockquote></aside><aside class="quote" data-topic="2679944" data-post="7"><div class="title"></div><blockquote></blockquote></aside><p>Reply body.</p>',
      '2685882'
    );

    expect(metadata.quotedPosts).toEqual([
      {
        reference: { source: 'linuxdo', topicId: '2679944', postNumber: 7 },
        author: { label: 'alice', username: 'alice' },
        preview: 'Cross-topic preview.',
        topicTitle: 'Referenced topic',
        topicUrl: 'https://linux.do/t/topic/2679944/7'
      },
      {
        reference: { source: 'linuxdo', topicId: '2679944', postNumber: 7 }
      }
    ]);
    expect(metadata.bodyText).toEqual(['Reply body.']);
  });
});

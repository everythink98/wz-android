import { casePairs } from '../../../tests/helpers/casePairs';
import { HTMLElement } from 'node-html-parser';
import { describe, expect, it } from 'vitest';
import { parseForumContentHtml } from '@/domain/forum/html';
import { forumContentRowPlainText } from '@/domain/forum/topicContentSplit';
import { ACCESS_REQUIREMENT_NOTICE_PATTERN_SOURCE } from '@/domain/forum/accessRequirements';
import { parseNodeSeekPageDocument } from './protocol';
import { withHtmlDecodedInputBudget, withHtmlWorkBudget } from '../../../tests/helpers/htmlWorkBudget';
import {
  mergeRenderedNodeSeekReplies,
  mergeRenderedNodeSeekTopic,
  normalizePostData,
  normalizeRenderedNodeSeekPollRoot,
  parseRenderedNodeSeekTopicHtml,
  prepareNodeSeekForumContent
} from './topicParser';

describe('rendered nested reply rows', () => {
  it.each([
    ['image', '<img class="sticker" src="/static/image/sticker/ac/01.png">', '表情'],
    ['named image', '<img class="sticker" src="/static/image/sticker/ac/01.png" title="ac01">', 'ac01'],
    ['animation', '<video class="sticker"><source src="/static/image/sticker/emoji/13.webm"></video>', '表情'],
    [
      'named animation',
      '<video class="sticker" alt="&lt;笑&gt;"><source src="/static/image/sticker/emoji/13.webm"></video>',
      '<笑>'
    ]
  ])('keeps the same NodeSeek sticker label in text, a disclosure and a standalone row (%s)', (_, sticker, label) => {
    const mixed = `A${sticker}B`;
    const { contentPlan } = prepareNodeSeekForumContent(
      `<p>${mixed}</p><details><summary>${mixed}</summary>正文</details><p>${sticker}</p>`,
      { role: 'reply' }
    );
    const heading = contentPlan.rows.find((row) => row.type === 'disclosureHeader');
    expect(heading?.titleLabel).toBe(`A${label}B`);
    expect(contentPlan.rows.map(forumContentRowPlainText).join('')).toBe(`A${label}BA${label}B正文${label}`);
  });

  it('retains text on both sides of an extremely deep large sticker', () => {
    const html =
      '<p>before' +
      '<b>'.repeat(32_000) +
      '<img class="sticker" height="160" width="160" src="https://x.invalid/image.png">' +
      '</b>'.repeat(32_000) +
      '</p><p>after</p>';
    const { contentPlan } = prepareNodeSeekForumContent(html, { role: 'reply' });
    expect(contentPlan.rows.map(forumContentRowPlainText).join('')).toMatch(/before[\s\S]*after/);
  });

  it('matches by ID before floor and never borrows Markdown from a conflicting ID', () => {
    const row = { author: 'a', contentHtml: '<p>body</p>', createdAt: '' };
    const merged = mergeRenderedNodeSeekReplies(
      [
        { ...row, floor: 1, commentId: 30 },
        { ...row, floor: 1, commentId: 40 },
        { ...row, floor: 1 },
        { ...row, floor: 3, commentId: 60 },
        row
      ],
      [
        { ...row, floor: 1, commentId: 10, contentMarkdown: 'first on floor 1' },
        { ...row, floor: 1, contentMarkdown: 'no ID' },
        { ...row, floor: 3, commentId: 30, contentMarkdown: 'exact ID' }
      ],
      30
    );
    expect(merged.map((reply) => reply.contentMarkdown)).toEqual([
      'exact ID',
      'no ID',
      'first on floor 1',
      undefined,
      undefined
    ]);
    expect(merged.map((reply) => reply.floor)).toEqual([1, 1, 1, 3, 35]);
  });

  function replyRow(commentId: number | null, floor?: number, body = '', signature = '') {
    const id = commentId ? ` data-comment-id="${commentId}"` : '';
    const link = floor ? `<span class="floor-link">${floor}</span>` : '';
    return `<div class="content-item"${id}>${link}<article class="post-content">${body}</article><div class="signature">${signature}</div></div>`;
  }

  function mergeReplyRows(rows: string) {
    const id = '12';
    const rendered = parseRenderedNodeSeekTopicHtml(
      parseNodeSeekPageDocument('<h1>Topic</h1>' + replyRow(1, undefined, 'Opening') + rows),
      id
    )!;
    const embedded = normalizePostData(
      {
        title: 'Topic',
        comments: [
          { commentId: 1, content: 'Opening' },
          { commentId: 2, markdown: 'Actual **reply**', signature: 'Actual **signature**', floorIndex: 1 }
        ]
      },
      id,
      'https://www.nodeseek.com/post-12-1',
      30,
      rendered
    );
    return mergeRenderedNodeSeekTopic(rendered, embedded).replies;
  }

  const copy = (id: number | null, floor?: number) => replyRow(id, floor, 'other copy', 'other signature');
  it.each([
    { name: 'empty', shell: replyRow(2) },
    { name: 'loading', shell: replyRow(2, undefined, '<div class="loading"><br></div>') },
    { name: 'duplicate ID', shell: replyRow(2), later: copy(2) },
    { name: 'same ID and floor', shell: replyRow(2, 1), later: copy(2, 1) },
    { name: 'missing ID on both rows', shell: replyRow(null, 1), later: copy(null, 1) },
    { name: 'missing ID on the later row', shell: replyRow(2, 1), later: copy(null, 1) },
    { name: 'missing ID on the shell', shell: replyRow(null, 1), later: copy(2, 1) },
    { name: 'ID match on a different floor', shell: replyRow(null, 1), later: copy(2, 2) }
  ])('keeps the embedded reply for an empty shell ($name)', ({ shell, later }) => {
    const [reply, other] = mergeReplyRows(shell + (later ?? ''));
    if (later) expect(other).toMatchObject({ contentHtml: 'other copy', signatureHtml: 'other signature' });
    expect(reply.contentHtml).toContain('<strong>reply</strong>');
    expect(reply.preparedContent?.contentHtml).toBe(reply.contentHtml);
    expect(reply.contentMarkdown).toBe('Actual **reply**');
    expect(reply.signatureHtml).toContain('<strong>signature</strong>');
  });

  it('never borrows embedded content from a different explicit ID on the same floor', () => {
    const [shell, other] = mergeReplyRows(replyRow(3, 1) + copy(2, 1));
    expect(shell).toMatchObject({ commentId: 3, contentHtml: '' });
    expect(shell.contentMarkdown).toBeUndefined();
    expect(shell.signatureHtml).toBeUndefined();
    expect(other).toMatchObject({ commentId: 2, contentHtml: 'other copy', contentMarkdown: 'Actual **reply**' });
  });

  it('preserves a Markdown code span in content and editable source inside an HTML details block', () => {
    const markdown = '<details><summary>Example</summary>\n\n**Body**\n\n</details>';
    const topic = normalizePostData(
      {
        title: 'Topic',
        comments: [
          { commentId: 1, content: 'Use `<div>` here' },
          { commentId: 2, markdown }
        ]
      },
      '12',
      'https://www.nodeseek.com/post-12-1'
    );
    expect(topic.contentHtml).toContain('<code>&lt;div&gt;</code>');
    expect(topic.replies[0]?.contentMarkdown).toBe(markdown);
    expect(topic.replies[0]?.contentHtml).toContain('<details>');
    expect(topic.replies[0]?.contentHtml).toContain('<strong>Body</strong>');
  });
  it('keeps editable Markdown source, generic notation and code indentation on a Markdown-only refresh', () => {
    const code = '    Vector<T>  \n';
    const topic = normalizePostData(
      {
        title: '语法',
        comments: [
          { commentId: 1, markdown: code },
          { commentId: 2, poster: { isMe: true }, markdown: code, signature: '签名 `Vector<T>`' },
          { commentId: 3, poster: { isMe: true }, content: '<p>渲染结果</p>', markdown: '我的 Vector<T> 原文' },
          { commentId: 4, poster: { isMe: true }, content: '<p>只有渲染结果</p>' },
          { commentId: 5, poster: { isMe: false }, markdown: code }
        ]
      },
      '12',
      'https://www.nodeseek.com/post-12-1'
    );
    expect(topic.contentHtml).toContain('<pre>');
    expect(topic.replies[0]).toMatchObject({ contentMarkdown: code, canEdit: true });
    expect(topic.replies[0].contentHtml).toContain('<pre>');
    expect(topic.replies[0].contentHtml).toContain('Vector&lt;T&gt;');
    expect(topic.replies[0].signatureHtml).toContain('<code>Vector&lt;T&gt;</code>');
    expect(topic.replies[1]).toMatchObject({ contentMarkdown: '我的 Vector<T> 原文', contentHtml: '<p>渲染结果</p>' });
    expect(topic.replies[2]).not.toHaveProperty('contentMarkdown');
    expect(topic.replies[3].canEdit).toBe(false);
  });
  it('retains embedded creation and reply dates when HTML has no timestamps', () => {
    const rendered = parseRenderedNodeSeekTopicHtml(
      parseNodeSeekPageDocument(
        '<h1>Topic</h1><div class="content-item"><article class="post-content">Body</article></div>'
      ),
      '12'
    )!;
    const embedded = normalizePostData(
      { title: 'Topic', createdDate: '2025-02-01T00:00:00Z', updatedDate: '2025-02-02T00:00:00Z' },
      '12',
      'https://www.nodeseek.com/post-12-1'
    );
    expect(rendered.createdAt).toBe('');
    expect(mergeRenderedNodeSeekTopic(rendered, embedded)).toMatchObject({
      createdAt: '2025-02-01T00:00:00.000Z',
      lastReplyAt: '2025-02-02T00:00:00.000Z'
    });
  });

  it.each([
    { replies: 0, pages: 1, explicit: undefined, expected: undefined },
    { replies: 0, pages: 1, explicit: '2025-02-01T00:00:00Z', expected: undefined },
    { replies: 1, pages: 1, explicit: undefined, expected: '2025-02-02T00:00:00.000Z' },
    { replies: 1, pages: 3, explicit: undefined, expected: undefined },
    { replies: 1, pages: 3, explicit: '2025-02-05T00:00:00Z', expected: '2025-02-05T00:00:00.000Z' }
  ])(
    'uses only confirmed latest activity for $replies replies in $pages pages (explicit $explicit)',
    ({ replies, pages, explicit, expected }) => {
      const opening = { commentId: 1, createdDate: '2025-02-01T00:00:00Z' };
      const raw = {
        title: 'Activity fixture',
        ...(replies === 0 ? { replyCount: 0 } : {}),
        postPageCount: pages,
        updatedDate: explicit,
        comments: replies ? [opening, { commentId: 2, createdDate: '2025-02-02T00:00:00Z' }] : [opening]
      };
      const detail = normalizePostData(raw, '12', 'https://www.nodeseek.com/post-12-1');
      expect(detail.lastReplyAt).toBe(expected);
    }
  );

  it('still validates metadata in embedded replies beyond the local page', () => {
    const data = { comments: [{}, {}, { poster: { uid: '\ud800' } }] };
    expect(() => normalizePostData(data, '42', 'https://www.nodeseek.com/post-42-1', 1)).toThrow(URIError);
  });

  it('keeps the cursor and final time without preparing the next page of rendered or embedded replies', () => {
    const tail = '<p>' + '后一页 &amp; 正文'.repeat(4096) + '</p>';
    const createdDate = '2026-10-12T00:00:00Z';
    const document = parseNodeSeekPageDocument(
      '<h1>Test</h1><div class="content-item"><article class="post-content">主楼</article></div>' +
        '<div class="comment-item" data-comment-id="2"><div class="comment-content">可见</div></div>' +
        `<div class="comment-item" data-comment-id="3"><div class="comment-content">${tail}</div><time datetime="${createdDate}"></time></div>`
    );
    const data = {
      postPageCount: 1,
      comments: [
        { content: '主楼' },
        null,
        { commentId: 2, content: '可见' },
        { commentId: 3, content: tail, createdDate }
      ]
    };
    const parsed = [
      withHtmlDecodedInputBudget(512, () => parseRenderedNodeSeekTopicHtml(document, '42', 1)),
      withHtmlDecodedInputBudget(512, () => normalizePostData(data, '42', 'https://www.nodeseek.com/post-42-1', 1))
    ];
    for (const { result } of parsed) {
      expect(result?.replies.map((item) => item.commentId)).toEqual([2]);
      expect(result).toMatchObject({
        replyHasMore: true,
        replyNextPage: 1,
        replyNextOffset: 1,
        lastReplyAt: '2026-10-12T00:00:00.000Z'
      });
    }
  });

  it('derives every overlapping reply row with bounded DOM work and keeps the local reply cursor', () => {
    const depth = 512;
    const html =
      '<h1>Audit</h1><div class="content-item"><article class="post-content">主楼</article></div>' +
      '<div class="comment-item" data-comment-id="2">'.repeat(depth) +
      '<div class="comment-content">回复</div><time datetime="2026-10-11T00:00:00Z"></time>' +
      '</div>'.repeat(depth);
    const document = parseNodeSeekPageDocument(html);
    const { result } = withHtmlWorkBudget(depth * 512 + 10000, () =>
      parseRenderedNodeSeekTopicHtml(document, '42', depth)
    );
    expect(result?.replies).toHaveLength(depth);
    expect(result?.replies.every((reply) => reply.contentHtml === '回复' && reply.commentId === 2)).toBe(true);
    const limited = parseRenderedNodeSeekTopicHtml(document, '42');
    expect(limited?.replies).toHaveLength(30);
    expect(limited?.replyHasMore).toBe(true);
    expect(limited?.replyNextOffset).toBe(30);
    expect(limited?.lastReplyAt).toBe('2026-10-11T00:00:00.000Z');
  });

  it('does not borrow profile links or avatars from posts, replies or signatures', () => {
    const mention = '<a class="author-name" href="/space/2"><img class="avatar" src="/avatar/2.png">bob</a>';
    const html =
      '<main class="content"><h1>Topic</h1>' +
      '<div class="content-item"><span class="author-name">alice</span><article class="post-content">' +
      mention +
      '</article></div>' +
      '<div class="comment-item" data-comment-id="2"><span class="comment-author">carol</span><div class="comment-content">' +
      mention +
      '</div></div>' +
      '<div class="comment-item" data-comment-id="3"><div class="signature">' +
      mention +
      '</div><a href="/space/4">dan</a><div class="comment-content">reply</div></div></main>';
    const topic = parseRenderedNodeSeekTopicHtml(parseNodeSeekPageDocument(html), '42')!;
    const [reply, named] = topic.replies;
    expect([topic.author, reply.author]).toEqual(['alice', 'carol']);
    for (const item of [topic, reply])
      expect([item.authorId, item.authorUrl, item.authorAvatar]).toEqual([undefined, undefined, undefined]);
    expect(named).toMatchObject({ author: 'dan', authorId: '4', authorUrl: 'https://www.nodeseek.com/space/4' });
    expect(named.authorAvatar).toBeUndefined();
  });

  it('keeps the first eligible avatar and reaction in each nested row', () => {
    const html =
      '<h1>Audit</h1><div class="content-item"><article class="post-content">主楼</article></div>' +
      '<div class="comment-item" data-comment-id="2"><a href="/space/2"><img src="/first.png"></a>' +
      '<div class="comment-menu"><span class="menu-item" title="点赞" data-count="7"></span></div>' +
      '<div class="comment-item" data-comment-id="3"><img class="avatar" src="/inner.png">' +
      '<div class="comment-menu"><div class="menu-item clicked" title="点赞"><span>9</span></div></div></div></div>';
    const topic = parseRenderedNodeSeekTopicHtml(parseNodeSeekPageDocument(html), '42');
    expect(
      topic?.replies.map(({ authorAvatar, upvoteCount, upvoted }) => [authorAvatar, upvoteCount, upvoted])
    ).toEqual([
      ['https://www.nodeseek.com/first.png', 7, undefined],
      ['https://www.nodeseek.com/inner.png', 9, true]
    ]);
  });

  it('keeps row-scoped ancestor requirements for avatars and reaction menus', () => {
    const html =
      '<h1>Audit</h1><div class="content-item"><article class="post-content">主楼</article></div>' +
      '<div class="comment-menu"><div class="comment-author"><div class="comment-item" data-comment-id="2">' +
      '<div class="comment-content">first</div><img src="/outside.png"><a href="/space/42"><img src="/inside.png"></a>' +
      '<div class="menu-item" title="点赞" data-count="9"></div>' +
      '<div class="comment-menu"><div class="menu-item clicked" title="加鸡腿" data-count="3"></div></div>' +
      '</div></div></div>';
    const result = parseRenderedNodeSeekTopicHtml(parseNodeSeekPageDocument(html), '42');
    expect(result?.replies[0].authorAvatar).toBe('https://www.nodeseek.com/inside.png');
    expect(result?.replies[0].upvoteCount).toBeUndefined();
    expect(result?.replies[0].likeCount).toBe(3);
    expect(result?.replies[0].liked).toBe(true);
  });
});

function measureNoticeInput<T>(budget: number, read: () => T) {
  const descriptor = Object.getOwnPropertyDescriptor(String.prototype, 'replace');
  if (!descriptor?.value) throw new Error('Expected the real text replacement method');
  const replace = String.prototype.replace;
  const exec = RegExp.prototype.exec;
  let units = 0;
  // eslint-disable-next-line no-extend-native -- Measure the real string work and restore its descriptor in finally.
  Object.defineProperty(String.prototype, 'replace', {
    ...descriptor,
    value(this: string, search: string | RegExp, replacement: unknown) {
      if (
        search instanceof RegExp &&
        (['\\s+', '<[^>]*>'].includes(search.source) || search.source.startsWith('&(#x'))
      ) {
        units += this.length;
        if (units > budget) throw new Error(`Permission text processing exceeded ${budget} UTF-16 units`);
      }
      return Reflect.apply(replace, this, [search, replacement]);
    }
  });
  // Count real unanchored notice searches too, so moving the repeated scan cannot satisfy the budget.
  // eslint-disable-next-line no-extend-native -- Count the real notice matcher, then restore it in finally.
  RegExp.prototype.exec = function (input) {
    if (!this.global && this.source.length > 40 && ACCESS_REQUIREMENT_NOTICE_PATTERN_SOURCE.includes(this.source)) {
      units += input.length;
      if (units > budget) throw new Error(`Permission text processing exceeded ${budget} UTF-16 units`);
    }
    return exec.call(this, input);
  };
  try {
    return { result: read(), units };
  } finally {
    // eslint-disable-next-line no-extend-native -- Restore the matcher captured before instrumentation.
    RegExp.prototype.exec = exec;
    // eslint-disable-next-line no-extend-native -- Restore the exact descriptor captured before the work probe.
    Object.defineProperty(String.prototype, 'replace', descriptor);
  }
}

function measureRenderedPollWork<T>(
  root: HTMLElement,
  domBudget: number,
  sliceBudget: number,
  read: () => T,
  textBudget = Infinity
) {
  let sliceUnits = 0;
  let textUnits = 0;
  const sliceDescriptor = Object.getOwnPropertyDescriptor(String.prototype, 'slice');
  if (!sliceDescriptor?.configurable || typeof sliceDescriptor.value !== 'function') {
    throw new Error('Expected the real string slice method');
  }
  const textDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'rawText');
  if (!textDescriptor?.configurable || !textDescriptor.get)
    throw new Error('Expected the real element text decoder input');
  const slice = String.prototype.slice;
  const rawText = textDescriptor.get;
  try {
    // eslint-disable-next-line no-extend-native -- Count real copied UTF-16 ranges and restore the exact descriptor.
    Object.defineProperty(String.prototype, 'slice', {
      ...sliceDescriptor,
      value(this: string, ...args: Parameters<typeof slice>) {
        const result = Reflect.apply(slice, this, args);
        sliceUnits += result.length;
        if (sliceUnits > sliceBudget) throw new Error(`Rendered poll replacement exceeded ${sliceBudget} UTF-16 units`);
        return result;
      }
    });
    Object.defineProperty(HTMLElement.prototype, 'rawText', {
      ...textDescriptor,
      get(this: HTMLElement) {
        const result = rawText.call(this);
        textUnits += result.length;
        if (textUnits > textBudget) throw new Error(`Rendered poll text exceeded ${textBudget} UTF-16 units`);
        return result;
      }
    });
    return { ...withHtmlWorkBudget(domBudget, read, root), sliceUnits, textUnits };
  } finally {
    // eslint-disable-next-line no-extend-native -- Restore the original method even when a work budget fails.
    Object.defineProperty(String.prototype, 'slice', sliceDescriptor);
    Object.defineProperty(HTMLElement.prototype, 'rawText', textDescriptor);
  }
}

const pollForm =
  '<form class="vote-form" data-vote-id="7" data-multiple="true">' +
  '<legend>Systems</legend><p>公开投票 已关闭</p>' +
  '<label><input type="checkbox" name="ids" value="71">First <span class="vote-count">12 票</span></label>' +
  '<label><input type="checkbox" name="ids" value="72" checked>Second <span class="vote-count">5 票</span></label>' +
  '</form>';
const placeholder = '<forum-nodeseek-poll id="7"></forum-nodeseek-poll>';

function topicDocument(body: string) {
  return parseNodeSeekPageDocument(
    '<h1>Rendered poll</h1>' +
      '<div class="content-item" data-comment-id="1"><article class="post-content">' +
      body +
      '</article></div>'
  );
}

describe('NodeSeek rendered restricted notices', () => {
  const noticeDepth = 1024;

  function parseBody(content: string) {
    const document = parseNodeSeekPageDocument(`<title>NodeSeek</title><div id="nsk-body">${content}</div>`);
    return parseRenderedNodeSeekTopicHtml(document, '42');
  }

  function expectBoundedRejection(html: string) {
    const document = parseNodeSeekPageDocument(html);
    const { result: topic, units } = measureNoticeInput(html.length * 16, () =>
      parseRenderedNodeSeekTopicHtml(document, '42')
    );
    expect(topic).toBeNull();
    expect(units).toBeLessThan(html.length * 16);
  }

  it('rejects long numeric entity fringes containing notice words without joining every candidate', () => {
    const html =
      '<h1>Notice boundary</h1><div id="nsk-body"><div>&#' +
      '0<div>'.repeat(noticeDepth) +
      '65;&amp;登录经验交流' +
      '</div>'.repeat(noticeDepth) +
      '</div></div>';
    expectBoundedRejection(html);
  });

  it.each([
    ['escaped text', '&amp;', ''],
    ['literal markup', '&lt;x&gt;', ''],
    ['escaped numeric spelling', '&amp;amp;#65;', ' class="notice"'],
    ['quoted tag delimiters', '&lt;q &quot; &gt;', ''],
    ['nested script text', '&lt;script&gt;', '']
  ])('rejects %s containing notice words without rescanning negative boundaries', (_name, prefix, attribute) => {
    const html =
      '<h1>Notice boundary</h1><div id="nsk-body">' +
      `<div${attribute}>${prefix}`.repeat(noticeDepth) +
      '登录经验交流' +
      (prefix === '&lt;script&gt;' ? '&lt;/script&gt;' : '') +
      '</div>'.repeat(noticeDepth) +
      '</div>';
    expectBoundedRejection(html);
  });

  it.each(['&amp;', '&lt;x&gt;'])(
    'rejects distinct %s boundaries without rescanning every full notice candidate',
    (prefix) => {
      const html =
        '<title>NodeSeek</title><div id="nsk-body">' +
        `<div>${prefix}`.repeat(noticeDepth) +
        '页面暂时无法显示，请稍后重试。' +
        '</div>'.repeat(noticeDepth) +
        '</div>';
      expectBoundedRejection(html);
    }
  );

  it.each([
    'restricted',
    'ordinary',
    'ordinary-prefix',
    'explicit-restricted',
    'explicit-ordinary-prefix',
    'readable-empty'
  ] as const)('recognizes deep %s content with bounded DOM reads', (kind) => {
    const depth = 1024;
    const restricted = kind === 'restricted' || kind === 'explicit-restricted';
    const text = restricted
      ? '权限不足，需要等级 2 才能查看该主题。'
      : kind === 'readable-empty'
        ? ''
        : '页面暂时无法显示，请稍后重试。';
    const attribute = kind.startsWith('explicit')
      ? ' class="notice"'
      : kind === 'readable-empty'
        ? ' class="post-content"'
        : '';
    const prefix = kind.endsWith('prefix') ? 'x' : '';
    const document = parseNodeSeekPageDocument(
      '<title>NodeSeek</title><div id="nsk-body"><div id="nsk-body-left">' +
        `<div${attribute}>${prefix}`.repeat(depth) +
        text +
        '</div>'.repeat(depth) +
        '</div></div>'
    );

    const { result: topic, reads } = withHtmlWorkBudget(
      depth * 224,
      () => parseRenderedNodeSeekTopicHtml(document, '42'),
      document.root
    );

    expect(reads).toBeLessThan(depth * 224);
    if (restricted) {
      expect(topic?.title).toBe('受限帖子');
      expect(topic?.contentHtml).toBe(text);
      expect(topic?.accessRequirement).toEqual({ type: 'level', label: '需等级', detail: text });
    } else if (kind === 'readable-empty') {
      expect(topic?.contentHtml).toBe('<div class="post-content">'.repeat(depth - 1) + '</div>'.repeat(depth - 1));
      expect(topic?.accessRequirement).toBeUndefined();
    } else {
      expect(topic).toBeNull();
    }
  });

  it.each([
    ['short explicit notice', '<div class="notice">无权限</div>', '无权限'],
    ['short fallback ignored', '<div><span>无权限</span></div>', undefined],
    ['literal tag across child', '<div>&lt;x<span>权限不足</span>&gt;</div>', '&lt;x权限不足&gt;'],
    ['named entity across child', '<div>&<span>not allowed</span></div>', '&amp;not allowed'],
    ['media content wins', '<div class="post-content"><img></div><div class="notice">权限不足</div>', '<img>'],
    ['candidate media excluded', '<img class="post-content"><div class="notice">权限不足</div>', '权限不足']
  ])('preserves %s precedence and independent text boundaries', (_name, content, expected) => {
    const topic = parseBody(content);
    expect(topic?.contentHtml).toBe(expected);
    if (content.includes('<img>')) expect(topic?.accessRequirement).toBeUndefined();
  });

  it.each([
    '&amp;#26435;&amp;#38480;&amp;#19981;&amp;#36275;',
    '&amp;amp;#26435;&amp;amp;#38480;&amp;amp;#19981;&amp;amp;#36275;',
    '&am<span>p;#26435;</span>&amp;#38480;&amp;#19981;&amp;#36275;'
  ])('keeps escaped and element-separated entity spellings as plain text: %s', (text) => {
    expect(parseBody(`<div class="notice">${text}</div>`)).toBeNull();
  });

  it.each(
    casePairs(
      ['script', 'style'],
      ['权限不足', '&#26435;&#38480;&#19981;&#36275;', '&lt;script&gt;权限不足&lt;/script&gt;'],
      'second'
    )
  )('ignores permission words inside an actual %s element: %s', (tag, content) => {
    expect(parseBody(`<div class="notice"><${tag}>${content}</${tag}>ordinary</div>`)).toBeNull();
  });

  it.each(['script', 'style'])('keeps visible notice text after an actual %s element', (tag) => {
    const topic = parseBody(`<div class="notice"><${tag}>ordinary</${tag}>权限不足</div>`);
    expect(topic?.contentHtml).toBe('权限不足');
    expect(topic?.accessRequirement).toEqual({ type: 'permission', label: '需权限', detail: '权限不足' });
  });

  it('recognizes visible literal markup without interpreting it as another HTML document', () => {
    const topic = parseBody('<div class="notice">&lt;script&gt;权限不足&lt;/script&gt;</div>');
    expect(topic?.contentHtml).toBe('&lt;script&gt;权限不足&lt;/script&gt;');
    expect(topic?.accessRequirement).toEqual({
      type: 'permission',
      label: '需权限',
      detail: '<script>权限不足</script>'
    });
  });

  it('treats a visible escaped whitespace spelling as readable content before a separate notice', () => {
    const topic = parseBody('<div class="post-content">&amp;nbsp;</div><div class="notice">权限不足</div>');
    expect(topic?.contentHtml).toBe('&amp;nbsp;');
    expect(topic?.accessRequirement).toBeUndefined();
  });

  it('checks a notice in a separate text snapshot below a transformed line break', () => {
    const document = parseNodeSeekPageDocument(
      '<title>NodeSeek</title><div id="nsk-body"><div class="notice">ordinary<br></div></div>'
    );
    const lineBreak = document.root.querySelector('br');
    const notice = parseForumContentHtml('<section class="notice">权限不足</section>').firstChild;
    if (!lineBreak || !notice) throw new Error('Expected a transformed line break notice');
    lineBreak.appendChild(notice);
    const topic = parseRenderedNodeSeekTopicHtml(document, '42');
    expect(topic?.contentHtml).toBe('权限不足');
    expect(topic?.accessRequirement).toEqual({ type: 'permission', label: '需权限', detail: '权限不足' });
  });

  it('keeps negative ancestor ranges while separate line-break branches interrupt candidate order', () => {
    const depth = 256;
    const document = parseNodeSeekPageDocument(
      '<h1>Audit</h1><div id="nsk-body">' +
        '<div class="notice">ordinary<br>'.repeat(depth) +
        '登录经验交流' +
        '</div>'.repeat(depth) +
        '</div>'
    );
    for (const lineBreak of document.root.querySelectorAll('br')) {
      const notice = parseForumContentHtml('<section class="notice">登录经验交流</section>').firstChild;
      if (!notice) throw new Error('Expected a separate line-break branch');
      lineBreak.appendChild(notice);
    }
    const { result: topic, units } = measureNoticeInput(depth * 200 + 1000, () =>
      parseRenderedNodeSeekTopicHtml(document, '42')
    );
    expect(topic).toBeNull();
    expect(units).toBeLessThan(depth * 200 + 1000);
  });

  it.each([
    [
      '<div class="post-content">generic</div><section class="post-detail"><div class="post-content">detail</div></section><article><div class="post-content">article</div></article>',
      'article'
    ],
    [
      '<article class="post-content">own</article><section class="post-detail"><div class="post-content">detail</div></section>',
      'detail'
    ],
    [
      '<div class="content-item"><div class="content">first</div></div><article><div class="post-content">article</div></article>',
      'first'
    ],
    ['<div class="post-content">generic</div><section class="post-detail post-content">own</section>', 'generic']
  ])('selects $1 as the opening body using its ancestor context', (content, expected) => {
    const document = parseNodeSeekPageDocument('<h1>Body priority</h1>' + content);
    const body = document.root
      .querySelectorAll('.post-content, .content')
      .find((element) => element.innerHTML === expected);
    if (!body) throw new Error('Expected the selected opening body in the source document');
    const descriptor = Object.getOwnPropertyDescriptor(String.prototype, 'slice');
    if (!descriptor?.value) throw new Error('Expected the real string slice method');
    const slice = String.prototype.slice;
    let rawBodyRangeCopies = 0;
    // eslint-disable-next-line no-extend-native -- Count only the unused original-page body range and restore in finally.
    Object.defineProperty(String.prototype, 'slice', {
      ...descriptor,
      value(this: string, ...args: Parameters<typeof slice>) {
        if (this === document.html && args[0] === body.range[0] && args[1] === body.range[1]) {
          rawBodyRangeCopies += 1;
        }
        return Reflect.apply(slice, this, args);
      }
    });
    try {
      const topic = parseRenderedNodeSeekTopicHtml(document, '42');
      expect(topic?.contentHtml).toBe(expected);
      expect(rawBodyRangeCopies).toBe(0);
    } finally {
      // eslint-disable-next-line no-extend-native -- Restore the exact descriptor after the production parser finishes.
      Object.defineProperty(String.prototype, 'slice', descriptor);
    }
  });
});

describe('NodeSeek rendered poll content', () => {
  it('keeps the body after nested poll panels and the marker for each original form', () => {
    const second = pollForm.replace('data-vote-id="7"', 'data-vote-id="8"');
    const body =
      '<section class="vote-panel">' +
      pollForm +
      '<section class="vote-panel">' +
      second +
      '</section></section><p>Normal text after polls</p>';
    const topic = parseRenderedNodeSeekTopicHtml(topicDocument(body), '42')!;
    expect(topic.contentHtml).toBe(
      placeholder + placeholder.replace('id="7"', 'id="8"') + '<p>Normal text after polls</p>'
    );
    expect(topic.polls?.map((poll) => poll.id)).toEqual(['7', '8']);
  });
  it('keeps the loaded poll when its source marker is repeated within one paragraph', () => {
    const content = prepareNodeSeekForumContent('<p>nsapp://vote?id=7 nsapp://vote?id=7 </p>', {
      role: 'opening',
      polls: [
        {
          id: '7',
          options: [
            { id: 'a', label: 'A' },
            { id: 'b', label: 'B' }
          ]
        }
      ]
    });
    expect(content.contentHtml).toBe(placeholder);
  });

  it.each(['decimal twice end cuts', 'invalid hexadecimal start cuts', 'named prefix start cuts'] as const)(
    'preserves long %s fragments with bounded decoding and ordered shell cleanup',
    (kind) => {
      const depth = 1024;
      const content =
        kind === 'decimal twice end cuts'
          ? '<div>' +
            '<section class="embed-vote">'.repeat(depth) +
            '&amp;#' +
            '0</section>'.repeat(depth) +
            '32;</div>'
          : '<div>' +
            (kind === 'invalid hexadecimal start cuts' ? '&#x' : '&not') +
            (kind === 'invalid hexadecimal start cuts'
              ? '0<section class="vote-panel">'
              : 'i<section class="embed-vote">'
            ).repeat(depth) +
            (kind === 'invalid hexadecimal start cuts'
              ? '110000; ordinary body <img src="https://example.com/proof.png">'
              : 'n; ordinary body') +
            '</section>'.repeat(depth) +
            '</div>';
      const controls =
        '<div class="embed-vote"><span class="form-mask">temporary</span></div>' +
        '<div class="embed-vote"><img class="embed-vote"></div><p><img class="vote-panel"></p><p>ordinary body</p>';
      const root = parseForumContentHtml(content + controls);

      withHtmlDecodedInputBudget(depth * 128, () => normalizeRenderedNodeSeekPollRoot(root, []));

      expect(root.toString()).toBe(content + '<div class="embed-vote"></div><p>ordinary body</p>');
    }
  );

  it.each(['distant', 'none'] as const)('extracts deep forms with bounded work when their panel is %s', (panel) => {
    const depth = 2048;
    const nestedForm = '<span>'.repeat(depth) + pollForm + '</span>'.repeat(depth);
    const content =
      '<p>before</p>' +
      (panel === 'distant' ? `<section class="outer vote-panel">${nestedForm}</section>` : nestedForm) +
      '<p>after</p>';
    const document = topicDocument(content);

    const { result: topic, reads } = withHtmlWorkBudget(
      depth * 224,
      () => parseRenderedNodeSeekTopicHtml(document, '42'),
      document.root
    );

    expect(reads).toBeLessThan(depth * 224);
    expect(topic?.polls).toEqual([
      {
        id: '7',
        title: 'Systems',
        multiple: true,
        public: true,
        closed: true,
        voted: true,
        options: [
          { id: '71', label: 'First', count: 12, selected: false },
          { id: '72', label: 'Second', count: 5, selected: true }
        ]
      }
    ]);
    expect(topic?.contentHtml).toBe(
      panel === 'distant' ? `<p>before</p>${placeholder}<p>after</p>` : content.replace(pollForm, placeholder)
    );
  });

  it.each(['empty', 'text', 'media'] as const)('clears deep %s shells with bounded work', (content) => {
    const depth = 2048;
    const leaf =
      content === 'text'
        ? '<p>ordinary</p>'
        : content === 'media'
          ? '<p><img src="https://example.com/a.png"></p>'
          : '<p> &nbsp; </p>';
    const html = '<div class="embed-vote vote-panel">'.repeat(depth) + leaf + '</div>'.repeat(depth);
    const root = parseForumContentHtml(html);

    const { reads } = withHtmlWorkBudget(depth * 120, () => normalizeRenderedNodeSeekPollRoot(root, []), root);

    expect(reads).toBeLessThan(depth * 120);
    expect(root.toString()).toBe(content === 'empty' ? '' : html);
  });

  it.each([
    ['form itself', pollForm.replace('vote-form', 'vote-form vote-panel'), placeholder],
    [
      'nearest exact panel',
      `<section class="vote-panel">outer<div class="vote-panel">inner${pollForm}</div>tail</section>`,
      `<section class="vote-panel">outer${placeholder}tail</section>`
    ],
    [
      'similar tokens',
      `<section class="vote-panel-extra vote-panelish">${pollForm}</section>`,
      `<section class="vote-panel-extra vote-panelish">${placeholder}</section>`
    ],
    [
      'case-sensitive class',
      `<section class="VOTE-PANEL">${pollForm}</section>`,
      `<section class="VOTE-PANEL">${placeholder}</section>`
    ],
    ['spaced token', `<section class="outer\tvote-panel\ninner">${pollForm}</section>`, placeholder],
    [
      'form without options',
      '<section class="vote-panel">before<form class="vote-form" data-vote-id="7"><legend>broken</legend></form>after</section>',
      '<section class="vote-panel">beforeafter</section>'
    ]
  ])('replaces the right source range for %s', (_name, content, expected) => {
    const topic = parseRenderedNodeSeekTopicHtml(topicDocument(content), '42');
    expect(topic?.contentHtml).toBe(expected);
  });

  it('leaves forms in place when their panel extends beyond the source content range', () => {
    const document = parseNodeSeekPageDocument(
      `<section class="vote-panel"><h1>Rendered poll</h1><div class="content-item" data-comment-id="1"><article class="post-content">${pollForm}</article></div></section>`
    );
    const topic = parseRenderedNodeSeekTopicHtml(document, '42');
    expect(topic?.contentHtml).toBe(pollForm);
    expect(topic?.polls?.[0].id).toBe('7');
  });

  it.each([
    ['mask before embed', '<div class="embed-vote"><span class="form-mask">temporary</span></div>', ''],
    ['embed preorder', '<div class="embed-vote"><img class="embed-vote"></div>', '<div class="embed-vote"></div>'],
    ['embed before panel', '<div class="embed-vote vote-panel"><input class="embed-vote"></div>', ''],
    ['panel before paragraph', '<p><img class="vote-panel"></p>', ''],
    [
      'split named spelling',
      '<div class="embed-vote"><span>&nb</span><span>sp;</span></div>',
      '<div class="embed-vote"><span>&nb</span><span>sp;</span></div>'
    ],
    [
      'escaped named spelling',
      '<div class="vote-panel"><span>&amp;</span><span>nbsp;</span></div>',
      '<div class="vote-panel"><span>&amp;</span><span>nbsp;</span></div>'
    ],
    [
      'partial entity',
      '<div>&nb<span class="vote-panel">sp;</span></div>',
      '<div>&nb<span class="vote-panel">sp;</span></div>'
    ],
    ['partial numeric whitespace', '<div><span class="embed-vote">&#32</span>;</div>', '<div>;</div>'],
    ['partial legacy whitespace', '<div><span class="embed-vote">&nbsp</span>;</div>', '<div>;</div>'],
    [
      'partial numeric content',
      '<div><span class="embed-vote">&#3</span>2;</div>',
      '<div><span class="embed-vote">&#3</span>2;</div>'
    ],
    [
      'partial twice decoded content',
      '<div><span class="embed-vote">&amp;</span>nbsp;</div>',
      '<div><span class="embed-vote">&amp;</span>nbsp;</div>'
    ]
  ])('preserves %s cleanup semantics', (_name, html, expected) => {
    const root = parseForumContentHtml(html);
    normalizeRenderedNodeSeekPollRoot(root, []);
    expect(root.toString()).toBe(expected);
  });

  it('does not treat protected candidates themselves as content', () => {
    const tags = ['img', 'input', 'video', 'audio', 'table', 'pre', 'code', 'svg', 'canvas', 'textarea', 'select'];
    const root = parseForumContentHtml(tags.map((tag) => `<${tag} class="embed-vote"></${tag}>`).join(''));
    normalizeRenderedNodeSeekPollRoot(root, []);
    expect(root.toString()).toBe('');
  });

  it('preserves content in candidates appended below a line break', () => {
    const root = parseForumContentHtml('<br>');
    const candidate = parseForumContentHtml('<section class="vote-panel">ordinary</section>').firstChild;
    const lineBreak = root.querySelector('br');
    if (!lineBreak || !candidate) throw new Error('Expected a line break and a poll shell fixture');
    lineBreak.appendChild(candidate);

    normalizeRenderedNodeSeekPollRoot(root, []);

    expect(root.querySelectorAll('.vote-panel')).toHaveLength(1);
  });
});

describe('NodeSeek rendered poll work', () => {
  function parseBoundedPolls(
    content: string,
    { readsPerElement = 384, copiedPerChar = 24, textPerChar = Infinity } = {}
  ) {
    const document = topicDocument(content);
    const domBudget =
      readsPerElement === Infinity ? Infinity : (document.root.querySelectorAll('*').length + 1) * readsPerElement;
    return measureRenderedPollWork(
      document.root,
      domBudget,
      document.html.length * copiedPerChar,
      () => parseRenderedNodeSeekTopicHtml(document, '42'),
      document.html.length * textPerChar
    ).result;
  }

  const expectedPollIds = (count: number) => Array.from({ length: count }, (_, index) => String(index + 1));

  const controls = '<p>before</p><img src="/safe.png"><pre><code>nsapp://vote?id=99</code></pre><p>after</p>';
  const optionForm = (id: string, count: number, wrapping: boolean) =>
    `<form class="vote-form" data-vote-id="${id}"><legend>Question ${id}</legend>` +
    Array.from({ length: count }, (_, index) => {
      const input = `<input type="radio" name="vote-item" id="p${id}o${index}" value="${index}"${index === 1 ? ' checked' : ''}>`;
      const label = `<span>Option ${index}</span><span class="vote-count">${index + 1} 票</span>`;
      return wrapping
        ? `<label for="p${id}o${index}">${input}${label}</label>`
        : `${input}<label for="p${id}o${index}">${label}</label>`;
    }).join('') +
    '公开投票</form>';
  const assertControls = (html: string | undefined) => {
    expect(html).toContain('<p>before</p>');
    expect(html).toContain('<p>after</p>');
    expect(html).toContain('<img src="/safe.png">');
    expect(html).toContain('<pre><code>nsapp://vote?id=99</code></pre>');
  };

  it.each([
    ['你是否已投票', '是', 'plain'],
    ['Closed', '匿名', 'plain'],
    ['投票', '已关闭', 'plain'],
    ['投票', '已公开', 'plain'],
    ['投票', '是', 'inactive'],
    ['投票', '是', 'unchecked'],
    ['投票', '是', 'unselected']
  ])('ignores poll state words in titles, options and negative classes (%s, %s, %s)', (title, label, className) => {
    const topic = parseBoundedPolls(`<form class="vote-form" data-vote-id="7">
      <h2>${title}</h2>
      <label class="${className}"><input type="radio" name="ids" value="71">${label}</label>
      <label><input type="radio" name="ids" value="72">否</label>
    </form>`);
    const poll = topic?.polls?.[0];
    expect(poll).toMatchObject({
      title,
      options: [
        { label, selected: false },
        { label: '否', selected: false }
      ]
    });
    expect([poll?.closed, poll?.voted, poll?.public]).toEqual([undefined, undefined, undefined]);
  });

  it.each(['', ' class="vote-form"'])(
    'distinguishes option wrappers and poll titles from status text (%s)',
    (attributes) => {
      const topic = parseBoundedPolls(
        '<form' +
          attributes +
          '><legend>Poll closed?</legend>' +
          '<div><input type="radio" name="other" value="1">已投票</div>' +
          '<div><input type="radio" name="other" value="2">否</div>' +
          '<label>公开</label></form>'
      );
      const poll = topic?.polls?.[0];
      expect(poll).toMatchObject({
        title: 'Poll closed?',
        public: true,
        options: [{ label: '已投票' }, { label: '否' }]
      });
      expect([poll?.voted, poll?.closed]).toEqual([undefined, undefined]);
    }
  );

  it.each([false, true])('keeps the first split linked id and hidden-id precedence (%s)', (hidden) => {
    const document = topicDocument(
      '<form class="ordinary" id="poll-9">' +
        (hidden ? '<input type="hidden" name="vote_id" value="008">' : '') +
        '<label for="">wrong empty id</label><label><input type="radio" name="other" value="a">A</label>' +
        '<input type="radio" name="other" id="b" value="b"><label for="b">First B</label><label for="b">Second B</label>' +
        'Ns<span>App://Vo</span>Te?Id=<span>001</span>23 nsapp://vote?id=999 ' +
        '<span>不公</span>开 <span>投票</span>关闭 <span>VO</span>TED</form>'
    );
    const topic = parseRenderedNodeSeekTopicHtml(document, '42');

    expect(topic?.polls?.[0]).toMatchObject({
      id: hidden ? '008' : '00123',
      public: false,
      closed: true,
      voted: true,
      options: [
        { id: 'a', label: 'A', selected: false },
        { id: 'b', label: 'First B', selected: false }
      ]
    });
  });

  it.each([false, true])('reads wide option labels once while preserving wrapped-label priority (%s)', (wrapping) => {
    const count = 512;
    const topic = parseBoundedPolls(controls + optionForm('7', count, wrapping));

    expect(topic?.polls?.[0].options).toEqual(
      Array.from({ length: count }, (_, index) => ({
        id: String(index),
        label: `Option ${index}`,
        count: index + 1,
        selected: index === 1
      }))
    );
    expect(topic?.polls?.[0].voted).toBe(true);
    assertControls(topic?.contentHtml);
  });

  it.each(['none', 'distant'] as const)('finds the shared %s panel without walking every form ancestor', (panel) => {
    const depth = 512;
    const count = 128;
    const forms = Array.from({ length: count }, (_, index) => optionForm(String(index + 1), 2, false)).join('');
    const nested = '<section>'.repeat(depth) + forms + '</section>'.repeat(depth);
    const content = panel === 'distant' ? `<div class="vote-panel">${nested}</div>` : nested;
    const topic = parseBoundedPolls(controls + content, { copiedPerChar: Infinity });
    expect(topic?.polls?.map((poll) => poll.id)).toEqual(expectedPollIds(count));
    const placeholders = Array.from(
      { length: count },
      (_, index) => `<forum-nodeseek-poll id="${index + 1}"></forum-nodeseek-poll>`
    ).join('');
    expect(topic?.contentHtml).toBe(
      controls +
        (panel === 'distant' ? placeholders : '<section>'.repeat(depth) + placeholders + '</section>'.repeat(depth))
    );
  });

  it('replaces many disjoint form ranges with bounded copied text and preserves source order', () => {
    const count = 256;
    const content =
      controls +
      Array.from({ length: count }, (_, index) => optionForm(String(index + 1), 2, false) + `separator${index}`).join(
        ''
      );
    const topic = parseBoundedPolls(content, { readsPerElement: Infinity });
    expect(topic?.polls?.map((poll) => poll.id)).toEqual(expectedPollIds(count));
    expect(topic?.contentHtml).toBe(
      controls +
        Array.from(
          { length: count },
          (_, index) => `<forum-nodeseek-poll id="${index + 1}"></forum-nodeseek-poll>separator${index}`
        ).join('')
    );
  });

  it.each(['form-mask', 'embed-vote', 'vote-panel', 'paragraph'] as const)(
    'removes wide %s shells without repeatedly copying their sibling array',
    (kind) => {
      const count = 1024;
      const shell = kind === 'paragraph' ? '<p>&nbsp;</p>' : `<div class="${kind}">&nbsp;</div>`;
      const root = parseForumContentHtml(shell.repeat(count) + controls);
      const elementCount = root.querySelectorAll('*').length + 1;
      measureRenderedPollWork(root, elementCount * 80, Infinity, () => normalizeRenderedNodeSeekPollRoot(root, []));

      expect(root.toString()).toBe(controls);
    }
  );

  it.each(['ordinary', 'double entity', 'linked state'] as const)(
    'extracts nested %s forms without rescanning shared descendants or complete text',
    (kind) => {
      const depth = 512;
      const prefix = kind === 'double entity' ? '&amp;amp;' : 'ordinary';
      const open = Array.from(
        { length: depth },
        (_, index) =>
          `<form class="vote-form"${kind === 'linked state' ? '' : ` data-vote-id="${index + 1}"`}>${prefix}`
      ).join('');
      const options =
        '<label><input type="radio" name="vote-item" value="a">A</label><label><input type="radio" name="vote-item" value="b">B</label>';
      const state = kind === 'linked state' ? '不公开 已关闭 已选择 nsapp://vote?id=77' : '公开投票';
      const topic = parseBoundedPolls(controls + open + options + state + '</form>'.repeat(depth), { textPerChar: 16 });

      expect(topic?.polls?.map((poll) => poll.id)).toEqual(
        Array.from({ length: depth }, (_, index) => (kind === 'linked state' ? '77' : String(index + 1)))
      );
      expect(
        topic?.polls?.every(
          (poll) => poll.options.length === 2 && poll.options[0].label === 'A' && poll.options[1].label === 'B'
        )
      ).toBe(true);
      expect(topic?.polls?.every((poll) => poll.public === (kind !== 'linked state'))).toBe(true);
      if (kind === 'linked state') expect(topic?.polls?.every((poll) => poll.closed && poll.voted)).toBe(true);
      assertControls(topic?.contentHtml);
    }
  );

  it('reuses deep label and title text shared by nested forms while keeping input selection', () => {
    const count = 256;
    const depth = 512;
    const content =
      Array.from({ length: count }, (_, index) => `<form class="vote-form" data-vote-id="${index + 1}">`).join('') +
      `<legend>${'<span>'.repeat(depth)}Question${'</span>'.repeat(depth)}</legend>` +
      ['a', 'b']
        .map(
          (id) =>
            `<label>${'<span>'.repeat(depth)}<input type="radio" name="vote-item" value="${id}"${id === 'b' ? ' checked' : ''}>${id.toUpperCase()}<span class="vote-count">1 票</span>${'</span>'.repeat(depth)}</label>`
        )
        .join('') +
      '</form>'.repeat(count);
    const topic = parseBoundedPolls(controls + content, { textPerChar: 16 });

    expect(topic?.polls).toHaveLength(count);
    expect(topic?.polls?.every((poll) => poll.title === 'Question')).toBe(true);
    expect(topic?.polls?.[0].options).toEqual([
      { id: 'a', label: 'A', count: 1, selected: false },
      { id: 'b', label: 'B', count: 1, selected: true }
    ]);
    assertControls(topic?.contentHtml);
  });
});

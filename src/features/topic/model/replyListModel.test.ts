import { preparedReply } from '../../../../tests/helpers/preparedReply';
import { describe, expect, it } from 'vitest';
import {
  buildReplyListItems,
  buildVirtualizedReplyItems,
  createReplyListProjector,
  getReplyKey,
  imagePreviewDescriptorsForReplies,
  topicListItemSpacing,
  type TopicReplyListItem
} from './replyListModel';
import { replyQuotedPostInstanceKey, topicOpeningPostAsReply } from '@/domain/forum/quotedPosts';
import type { Reply, Source, TopicDetail } from '@/domain/forum/models';
import { prepareForumContentHtml, prepareReplyContent } from '@/domain/forum/topicContentSplit';
import { prepareLinuxDoContent } from '@/sources/linuxdo/parser';
import { createTestReply } from '../../../../tests/helpers/topicFixtures';

function preparedReplyRows(options: Parameters<typeof buildVirtualizedReplyItems>[0]) {
  const source = options.source;
  if (!source) return buildVirtualizedReplyItems(options);
  options.replies.forEach((reply) => preparedReply(reply, source));
  Object.entries(options.loadedQuotedReplies).forEach(([key, reply]) =>
    preparedReply(reply, key.split(':')[0] as Source)
  );
  return buildVirtualizedReplyItems(options);
}

function replyListOptions(source: Source, topicId: string, replies: Reply[]) {
  return {
    expandedQuotes: {},
    loadedQuotedReplies: {},
    loadingQuotedFloors: {},
    replies,
    repliesByFloor: new Map<number, Reply>(),
    source,
    topicId
  };
}

const reply: Reply = createTestReply(2, 'alice', '<p>Hello</p>', { createdAt: '2026-07-03T00:00:00.000Z' });
const replyItem: TopicReplyListItem = {
  type: 'reply',
  key: 'reply-floor-2',
  reply,
  replyFloor: 2
};
const listCases: [string, boolean, TopicReplyListItem[], boolean, TopicReplyListItem[]][] = [
  ['visible replies', true, [replyItem], false, [{ type: 'replyControls', key: 'reply-controls' }, replyItem]],
  [
    'empty replies',
    true,
    [],
    false,
    [
      { type: 'replyControls', key: 'reply-controls' },
      { type: 'emptyReplies', key: 'empty-replies' }
    ]
  ],
  ['access notice', true, [replyItem], true, []]
];

function nodeSeekReply(commentId: number, contentHtml: string, signatureHtml?: string) {
  const input: Reply = { ...reply, commentId, contentHtml };
  if (signatureHtml !== undefined) input.signatureHtml = signatureHtml;
  return { input, items: preparedReplyRows(replyListOptions('nodeseek', String(commentId), [input])) };
}

function imageParagraph(count: number, prefix = '') {
  const images = Array.from(
    { length: count },
    (_, index) => `<img src="https://img.example.com/${prefix}${index}.jpg">`
  );
  return `<p>${images.join('')}</p>`;
}

function expandedQuoteRows(markup: (label: string) => string, postNumber: number) {
  const reference = { source: 'linuxdo' as const, topicId: 'quoted', postNumber };
  const owner: Reply = {
    ...reply,
    commentId: 90,
    contentHtml: markup('body'),
    quotedPosts: [{ reference }],
    signatureHtml: markup('signature')
  };
  const instanceKey = replyQuotedPostInstanceKey(getReplyKey(owner), reference);
  return preparedReplyRows({
    ...replyListOptions('linuxdo', 'owner', [owner]),
    expandedQuotes: { [instanceKey]: true },
    loadedQuotedReplies: {
      [`linuxdo:quoted:${postNumber}`]: { ...reply, contentHtml: markup('quote'), floor: postNumber }
    },
    primedQuoteContentTokens: new Map([[instanceKey, 'unused']])
  });
}

describe('topic reply list model', () => {
  it('indexes all body and signature images before filtering without materializing the reply rows', () => {
    const media = prepareReplyContent(
      {
        ...reply,
        contentHtml: '<img src="https://images.invalid/body.webp">',
        signatureHtml: '<img src="https://images.invalid/signature.webp">'
      },
      'linuxdo'
    );
    let rowReads = 0;
    for (const plan of [media.preparedContent.contentPlan, media.preparedSignature!.contentPlan]) {
      const rows = plan.rows;
      Object.defineProperty(plan, 'rows', {
        get() {
          rowReads++;
          return rows;
        }
      });
    }
    expect(imagePreviewDescriptorsForReplies([media], 'linuxdo', '42').map((item) => item.source)).toEqual([
      'https://images.invalid/body.webp',
      'https://images.invalid/signature.webp'
    ]);
    expect(rowReads).toBe(0);
    const items = buildVirtualizedReplyItems(replyListOptions('linuxdo', '42', [media]));
    expect(items).toMatchObject([{ type: 'reply', networkMediaCount: 2, plannedRowCount: 2 }]);
    expect(rowReads).toBeGreaterThan(0);
  });

  it('keeps reply image descriptors stable for the same reading origin', () => {
    const reply = preparedReply(
      createTestReply(2, 'reader', '<img src="https://images.invalid/photo.webp">'),
      'linuxdo'
    );
    const first = imagePreviewDescriptorsForReplies([reply], 'linuxdo', '42');
    expect(imagePreviewDescriptorsForReplies([reply], 'linuxdo', '42')[0]).toBe(first[0]);
    expect(first[0].readingOrigin).toEqual({ topicId: '42', floor: 2 });
    expect(imagePreviewDescriptorsForReplies([reply], 'linuxdo', '43')[0].readingOrigin).toEqual({
      topicId: '43',
      floor: 2
    });
    reply.floor = 3;
    expect(imagePreviewDescriptorsForReplies([reply], 'linuxdo', '43')[0].readingOrigin).toEqual({
      topicId: '43',
      floor: 3
    });
    expect(imagePreviewDescriptorsForReplies([reply], 'linuxdo')[0].readingOrigin).toBeUndefined();
  });

  it('rejects non-empty reply content without a gateway content plan', () => {
    const unprepared = { ...reply, preparedContent: undefined };
    expect(() => buildVirtualizedReplyItems(replyListOptions('nodeseek', '42', [unprepared]))).toThrow(
      '论坛内容缺少匹配的预编译计划'
    );
  });

  it('preserves terminal rows in reply, signature, and expanded complete-quote consumers', () => {
    const report = (label: string) =>
      `<forum-terminal-report><forum-terminal-tab title="${label}"><div class="forum-terminal-code">${label} result</div></forum-terminal-tab></forum-terminal-report>`;
    const items = expandedQuoteRows(report, 4);
    const types = (kind: 'replyContent' | 'replyQuoteContent' | 'replySignatureContent') =>
      items.flatMap((item) => (item.type === kind && 'content' in item ? [item.content.type] : []));

    expect(types('replyContent')).toEqual(['terminalReportHeader', 'codeBlock']);
    expect(types('replySignatureContent')).toEqual(['terminalReportHeader', 'codeBlock']);
    expect(types('replyQuoteContent')).toEqual(['terminalReportHeader', 'codeBlock']);
  });

  it('treats absent signature content as a neutral single-cell budget', () => {
    const plain = { ...reply };
    const items = preparedReplyRows(replyListOptions('nodeseek', '42', [plain]));

    expect(items).toEqual([expect.objectContaining({ plannedRowCount: 1, reply: plain, type: 'reply' })]);
  });

  it('promotes a poll-only reply into a parent-list content row', () => {
    const poll = { name: 'choice', options: [{ id: 'yes', label: 'Yes' }] };
    const items = preparedReplyRows(replyListOptions('linuxdo', '42', [{ ...reply, contentHtml: '', polls: [poll] }]));

    expect(items.map((item) => item.type)).toEqual(['replyStart', 'replyContent', 'replyEnd']);
    expect(items[1]).toMatchObject({ content: { poll, type: 'poll' }, type: 'replyContent' });
  });

  it('promotes a giant nested reply body into bounded parent-list rows', () => {
    const { items } = nodeSeekReply(863650, imageParagraph(2000));

    expect(items[0]?.type).toBe('replyStart');
    expect(topicListItemSpacing(items[0]!, items[1]!)).toBe(8);
    expect(items.at(-1)?.type).toBe('replyEnd');
    const bodyRows = items.filter((item) => item.type === 'replyContent');
    expect(bodyRows).toHaveLength(500);
    expect(bodyRows.map((item) => item.content.networkMediaCount)).toEqual(Array.from({ length: 500 }, () => 4));
    expect(
      bodyRows.every(
        (item) =>
          item.content.type === 'richText' &&
          (item.content.html.match(/<(?:img|forum-inline-image)\b/g)?.length || 0) <= 4
      )
    ).toBe(true);
    expect(
      bodyRows.reduce(
        (count, item) =>
          count + ('html' in item.content ? item.content.html.match(/<(?:img|forum-inline-image)\b/g)?.length || 0 : 0),
        0
      )
    ).toBe(2000);
  });

  it('never combines independently safe body and signature media into one oversized reply cell', () => {
    const { items } = nodeSeekReply(863652, imageParagraph(4, 'body-'), imageParagraph(4, 'signature-'));

    expect(items.map((item) => item.type)).toEqual(['replyStart', 'replyContent', 'replySignatureContent', 'replyEnd']);
    expect(items.find((item) => item.type === 'replyContent')?.content).toMatchObject({
      networkMediaCount: 4,
      type: 'richText'
    });
    expect(items.find((item) => item.type === 'replySignatureContent')).toMatchObject({
      content: { networkMediaCount: 4, type: 'richText' }
    });
  });

  it('keeps a cheap body and short signature on the ordinary single-cell path', () => {
    const { items, input: cheapReply } = nodeSeekReply(
      863653,
      '<p>body <img src="https://img.example.com/body.jpg"></p>',
      '<p>short signature</p>'
    );

    expect(items).toEqual([
      expect.objectContaining({ networkMediaCount: 1, plannedRowCount: 2, reply: cheapReply, type: 'reply' })
    ]);
  });

  it('keeps a short reply with inline emoji in one list item while counting each image request', () => {
    const emoji = '<img class="emoji" src="https://img.example.com/joy.png" alt=":joy:" width="20" height="20">';
    const contentHtml = `<p>正文${emoji.repeat(5)}</p>`;
    const items = preparedReplyRows(
      replyListOptions('nodeseek', '42', [{ ...reply, contentHtml, signatureHtml: `<p>签名${emoji}</p>` }])
    );

    expect(items.map((item) => item.type)).toEqual(['reply']);
    expect(items[0]).toMatchObject({ networkMediaCount: 6, plannedRowCount: 2 });
  });

  it.each([
    {
      body: `<p>${'<span></span>'.repeat(40)}</p>`,
      label: 'DOM-node',
      signature: `<p>${'<span></span>'.repeat(40)}</p>`
    },
    {
      body: `<p data-note="${'b'.repeat(9_000)}">body</p>`,
      label: 'serialized-size',
      signature: `<p data-note="${'s'.repeat(9_000)}">signature</p>`
    }
  ])('applies the combined $label budget before using one reply cell', ({ body, signature }) => {
    const { items } = nodeSeekReply(863654, body, signature);

    expect(items.map((item) => item.type)).toEqual(['replyStart', 'replyContent', 'replySignatureContent', 'replyEnd']);
  });

  it('combines sibling-region depth by maximum instead of summing independent trees', () => {
    const nested = (label: string) => `${'<span>'.repeat(38)}${label}${'</span>'.repeat(38)}`;
    const { items, input: deepReply } = nodeSeekReply(863655, nested('body'), nested('signature'));

    expect(items).toEqual([expect.objectContaining({ reply: deepReply, type: 'reply' })]);
  });

  it('propagates planner groups through split reply body, signature, and quote rows', () => {
    const oversizedDetails = (prefix: string) =>
      `<details><summary>${prefix}</summary>${imageParagraph(9, prefix + '-')}</details>`;
    const items = expandedQuoteRows(oversizedDetails, 2);

    const body = items.filter((item) => item.type === 'replyContent');
    const signature = items.filter((item) => item.type === 'replySignatureContent');
    const quote = items.filter((item) => item.type === 'replyQuoteContent');

    for (const rows of [body, signature]) {
      expect(rows).toHaveLength(4);
      expect(rows.map((item) => item.content.type)).toEqual(['disclosureHeader', 'richText', 'richText', 'richText']);
    }
    expect(quote.map((item) => item.content.type)).toEqual(['disclosureHeader', 'richText']);
    [body, signature, quote].forEach((contentRows) => {
      expect(contentRows[0]?.content.semanticId).toBe('node-0');
      expect(
        contentRows
          .slice(1)
          .every((item) =>
            item.content.ancestorFrames.some((frame) => frame.kind === 'details' && frame.semanticId === 'node-0')
          )
      ).toBe(true);
    });
  });

  it.each([
    {
      label: 'reply body',
      contentHtml: `<p data-oversized="${'x'.repeat(20_000)}">safe reply body</p>`,
      signatureHtml: '<p>safe signature</p>'
    },
    {
      label: 'reply signature',
      contentHtml: '<p>safe reply body</p>',
      signatureHtml: `<p data-oversized="${'x'.repeat(20_000)}">safe signature</p>`
    }
  ])('renders planner output when an oversized $label attribute is rewritten', ({ contentHtml, signatureHtml }) => {
    const { items } = nodeSeekReply(863651, contentHtml, signatureHtml);

    expect(items).toHaveLength(1);
    const rendered = items[0];
    expect(rendered).toMatchObject({ networkMediaCount: 0, plannedRowCount: 2, type: 'reply' });
    if (rendered?.type !== 'reply') throw new Error('Expected a coalesced reply item.');
    expect(rendered.bodyContent).toMatchObject({ type: 'richText', networkMediaCount: 0 });
    for (const [content, expected] of [
      [rendered.bodyContent, 'safe reply body'],
      [rendered.signatureContent, 'safe signature']
    ] as const) {
      const html = content && 'html' in content ? content.html : '';
      expect(html).toContain(expected);
      expect(html).toContain('class="forum-reply-content"');
    }
  });

  it('keeps replies with the same display floor as distinct list items', () => {
    const imageReply: Reply = {
      ...reply,
      commentId: 17900145,
      floor: 68,
      contentHtml: '<p>image reply</p><img src="https://example.com/tall.jpg" />'
    };
    const textReply: Reply = {
      ...reply,
      commentId: 17900159,
      floor: 68,
      contentHtml: '<p>text reply</p>'
    };

    expect(getReplyKey(imageReply)).not.toBe(getReplyKey(textReply));
  });

  it('keeps the same reply identity when its display floor changes', () => {
    const original: Reply = { ...reply, commentId: 17900159, floor: 68 };

    expect(getReplyKey({ ...original, floor: 69 })).toBe(getReplyKey(original));
  });

  it('falls back to the display floor when a source has no comment id', () => {
    const withoutCommentId: Reply = { ...reply, floor: 68 };

    expect(getReplyKey({ ...withoutCommentId, contentHtml: '<p>refreshed</p>' })).toBe(getReplyKey(withoutCommentId));
    expect(getReplyKey({ ...withoutCommentId, floor: 69 })).not.toBe(getReplyKey(withoutCommentId));
  });

  it.each(listCases)(
    'builds FlashList data for %s',
    (_label, canShowReplies, replyItems, topicShowsAccessNotice, expected) => {
      expect(buildReplyListItems({ canShowReplies, replyItems, topicShowsAccessNotice })).toEqual(expected);
    }
  );

  it('uses the prepared quote cache when the local opening projection has no content plan', () => {
    const contentHtml = '<p>Complete opening post.</p>';
    const topic: TopicDetail = {
      source: 'linuxdo',
      id: '42',
      title: 'Topic',
      author: 'alice',
      url: 'https://linux.do/t/topic/42',
      createdAt: '2026-07-03T00:00:00.000Z',
      replyCount: 1,
      contentHtml,
      preparedContent: prepareForumContentHtml(contentHtml, {
        role: 'opening',
        source: 'linuxdo',
        topicId: '42'
      }),
      replies: []
    };
    const reference = { source: 'linuxdo' as const, topicId: topic.id, postNumber: 1 };
    const quotingReply: Reply = {
      ...reply,
      commentId: 2,
      floor: 2,
      quotedPosts: [{ reference }]
    };
    const localOpening = topicOpeningPostAsReply(topic);
    const loadedOpening = topicOpeningPostAsReply(topic);
    const instanceKey = replyQuotedPostInstanceKey(getReplyKey(quotingReply), reference);
    const items = preparedReplyRows({
      ...replyListOptions('linuxdo', topic.id, [quotingReply]),
      expandedQuotes: { [instanceKey]: true },
      loadedQuotedReplies: { 'linuxdo:42:1': loadedOpening },
      repliesByFloor: new Map([[1, localOpening]])
    });

    expect(localOpening.preparedContent).toBeUndefined();
    expect(items.find((item) => item.type === 'replyQuoteSummary')).toMatchObject({
      expanded: true,
      hasContent: true,
      quotedReply: loadedOpening
    });
    expect(items.find((item) => item.type === 'replyQuoteContent')).toMatchObject({
      content: { type: 'richText' },
      first: true,
      last: true,
      reference
    });

    const afterSessionChange = preparedReplyRows({
      ...replyListOptions('linuxdo', topic.id, [quotingReply]),
      expandedQuotes: { [instanceKey]: true },
      loadingQuotedFloors: { [instanceKey]: true },
      repliesByFloor: new Map([[1, localOpening]])
    });
    expect(afterSessionChange.find((item) => item.type === 'replyQuoteSummary')).toMatchObject({
      expanded: true,
      loading: true,
      hasContent: false
    });
    expect(afterSessionChange.some((item) => item.type === 'replyQuoteContent')).toBe(false);
  });

  it('preserves the source order and independent expansion of two excerpts from the same reply', () => {
    const excerpt = (preview: string) =>
      `<aside class="quote" data-post="5"><blockquote>${preview}</blockquote></aside>`;
    const parsed = prepareLinuxDoContent('<p>A</p>' + excerpt('First') + '<p>B</p>' + excerpt('Second'), [], {
      role: 'reply',
      topicId: '80'
    });
    const quoting = {
      ...reply,
      commentId: 12,
      contentHtml: parsed.preparedContent.contentHtml,
      preparedContent: parsed.preparedContent,
      quotedPosts: parsed.quotedPosts
    };
    const options = {
      ...replyListOptions('linuxdo', '80', [quoting]),
      loadedQuotedReplies: { 'linuxdo:80:5': preparedReply({ ...reply, floor: 5 }, 'linuxdo') }
    };
    const projectRows = createReplyListProjector();
    const rows = projectRows(options);
    const visible = rows.flatMap((row) =>
      row.type === 'replyQuoteSummary'
        ? [row.quote.preview]
        : row.type === 'replyContent' && 'html' in row.content
          ? [row.content.html.includes('>A<') ? 'A' : 'B']
          : []
    );
    expect(visible).toEqual(['A', 'First', 'B', 'Second']);
    const quotes = rows.filter((row) => row.type === 'replyQuoteSummary');
    expect(quotes[0].key).not.toBe(quotes[1].key);
    const expanded = projectRows({ ...options, expandedQuotes: { [quotes[1].key]: true } });
    expect(expanded.filter((row) => row.type === 'replyQuoteContent').map((row) => row.instanceKey)).toEqual([
      quotes[1].key
    ]);
    const expandedByKey = new Map(expanded.map((row) => [row.key, row]));
    for (const row of rows) {
      if (row.type !== 'replyQuoteSummary') expect(expandedByKey.get(row.key)).toBe(row);
    }
    const moreReplies = [...options.replies, preparedReply({ ...reply, floor: 13 }, 'linuxdo')];
    expect(projectRows({ ...options, replies: moreReplies })[0]).toBe(rows[0]);
    expect(projectRows({ ...options, replies: [] })).toEqual([]);
    expect(projectRows(options)).toEqual(rows);
  });

  it('keeps multiple quote rows ordered and removes only collapsed content', () => {
    const firstReference = { source: 'linuxdo' as const, topicId: '100', postNumber: 1 };
    const secondReference = { source: 'linuxdo' as const, topicId: '200', postNumber: 2 };
    const quotingReply: Reply = {
      ...reply,
      floor: 3,
      quotedPosts: [
        { reference: firstReference, preview: 'first preview' },
        { reference: secondReference, preview: 'second preview' }
      ]
    };
    const quotedReply: Reply = {
      ...reply,
      contentHtml: '<p>first chunk</p><p>second chunk</p>',
      floor: 2
    };
    const common = {
      ...replyListOptions('linuxdo', '300', [quotingReply]),
      loadedQuotedReplies: { 'linuxdo:200:2': quotedReply }
    };
    const secondInstanceKey = replyQuotedPostInstanceKey(getReplyKey(quotingReply), secondReference);
    const expandSecond = () => preparedReplyRows({ ...common, expandedQuotes: { [secondInstanceKey]: true } });
    const expanded = expandSecond();

    expect(expanded.map((item) => item.type)).toEqual([
      'replyStart',
      'replyQuoteSummary',
      'replyQuoteSummary',
      'replyQuoteContent',
      'replyContent',
      'replyEnd'
    ]);
    const content = expanded.find((item) => item.type === 'replyQuoteContent');
    expect(content).toMatchObject({ first: true, last: true, reference: secondReference });
    expect(expanded.slice(0, -1).map((item, index) => topicListItemSpacing(item, expanded[index + 1]))).toEqual([
      8, 12, 0, 0, 8
    ]);

    const collapsed = preparedReplyRows({ ...common, expandedQuotes: {} });
    expect(collapsed.map((item) => item.type)).toEqual([
      'replyStart',
      'replyQuoteSummary',
      'replyQuoteSummary',
      'replyContent',
      'replyEnd'
    ]);
    expect(collapsed[1].key).toBe(expanded[1].key);
    expect(collapsed[2].key).toBe(expanded[2].key);

    const expandedAgain = expandSecond();
    expect(expandedAgain.find((item) => item.type === 'replyQuoteContent')?.content).toBe(content?.content);
  });

  it('binds quote rows and expansion to the reply entity', () => {
    const reference = { source: 'linuxdo' as const, topicId: '200', postNumber: 2 };
    const first: Reply = { ...reply, commentId: 101, floor: 68, quotedPosts: [{ reference }] };
    const second: Reply = { ...reply, commentId: 202, floor: 68, quotedPosts: [{ reference }] };
    const firstInstanceKey = replyQuotedPostInstanceKey(getReplyKey(first), reference);
    const items = preparedReplyRows({
      ...replyListOptions('linuxdo', '300', [first, second]),
      expandedQuotes: { [firstInstanceKey]: true },
      loadedQuotedReplies: { 'linuxdo:200:2': { ...reply, floor: 2 } }
    });
    const summaries = items.filter((item) => item.type === 'replyQuoteSummary');

    expect(summaries.map((item) => item.key)).toEqual([
      firstInstanceKey,
      replyQuotedPostInstanceKey(getReplyKey(second), reference)
    ]);
    expect(summaries.map((item) => item.expanded)).toEqual([true, false]);
    expect(items.filter((item) => item.type === 'replyQuoteContent')).toHaveLength(1);
  });

  it('materializes two cold quote rows before the measured instance expands fully', () => {
    const reference = { source: 'linuxdo' as const, topicId: '342888', postNumber: 1 };
    const first: Reply = { ...reply, commentId: 301, quotedPosts: [{ reference }] };
    const second: Reply = { ...reply, commentId: 302, quotedPosts: [{ reference }] };
    const quotedReply: Reply = {
      ...reply,
      floor: 1,
      contentHtml: Array.from({ length: 6 }, (_, index) => `<p>quote ${index} ${'safe text '.repeat(260)}</p>`).join('')
    };
    const firstInstanceKey = replyQuotedPostInstanceKey(getReplyKey(first), reference);
    const secondInstanceKey = replyQuotedPostInstanceKey(getReplyKey(second), reference);
    const common = {
      ...replyListOptions('linuxdo', '2685882', [first, second]),
      expandedQuotes: { [firstInstanceKey]: true, [secondInstanceKey]: true },
      loadedQuotedReplies: { 'linuxdo:342888:1': quotedReply }
    };
    const cold = preparedReplyRows({
      ...common,
      primedQuoteContentTokens: new Map<string, string>()
    });
    const coldRows = cold.filter((item) => item.type === 'replyQuoteContent');

    expect(coldRows).toHaveLength(4);
    expect(coldRows.filter((item) => item.instanceKey === firstInstanceKey)).toHaveLength(2);
    expect(coldRows.filter((item) => item.instanceKey === secondInstanceKey)).toHaveLength(2);
    expect(coldRows.every((item) => item.measureForMaterialization)).toBe(true);
    const contentToken = coldRows[0]?.contentToken;
    expect(contentToken).toBeTruthy();

    const primed = preparedReplyRows({
      ...common,
      primedQuoteContentTokens: new Map([[firstInstanceKey, contentToken!]])
    });
    const primedRows = primed.filter((item) => item.type === 'replyQuoteContent');
    const firstRows = primedRows.filter((item) => item.instanceKey === firstInstanceKey);
    const secondRows = primedRows.filter((item) => item.instanceKey === secondInstanceKey);

    expect(firstRows).toHaveLength(6);
    expect(firstRows.every((item) => !item.measureForMaterialization)).toBe(true);
    expect(firstRows.slice(0, 2).map((item) => item.key)).toEqual(
      coldRows.filter((item) => item.instanceKey === firstInstanceKey).map((item) => item.key)
    );
    expect(secondRows).toHaveLength(2);

    const changed = preparedReplyRows({
      ...common,
      loadedQuotedReplies: {
        'linuxdo:342888:1': { ...quotedReply, contentHtml: `${quotedReply.contentHtml}<p>changed</p>` }
      },
      primedQuoteContentTokens: new Map([[firstInstanceKey, contentToken!]])
    });
    expect(
      changed.filter((item) => item.type === 'replyQuoteContent' && item.instanceKey === firstInstanceKey)
    ).toHaveLength(2);
  });
});

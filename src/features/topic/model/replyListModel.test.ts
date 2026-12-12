import { preparedReply } from '../../../../tests/helpers/preparedReply';
import { describe, expect, it } from 'vitest';
import {
  buildReplyListItems,
  buildVirtualizedReplyItems as buildVirtualizedReplyItemsFromPlan,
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

function buildVirtualizedReplyItems(options: Parameters<typeof buildVirtualizedReplyItemsFromPlan>[0]) {
  const source = options.source;
  if (!source) return buildVirtualizedReplyItemsFromPlan(options);
  options.replies.forEach((reply) => preparedReply(reply, source));
  Object.entries(options.loadedQuotedReplies).forEach(([key, reply]) =>
    preparedReply(reply, key.split(':')[0] as Source)
  );
  return buildVirtualizedReplyItemsFromPlan(options);
}

const reply: Reply = {
  author: 'alice',
  contentHtml: '<p>Hello</p>',
  createdAt: '2026-07-03T00:00:00.000Z',
  floor: 2
};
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
    const items = buildVirtualizedReplyItemsFromPlan({
      replies: [media],
      source: 'linuxdo',
      topicId: '42',
      expandedQuotes: {},
      loadedQuotedReplies: {},
      loadingQuotedFloors: {},
      repliesByFloor: new Map()
    });
    expect(items).toMatchObject([{ type: 'reply', networkMediaCount: 2, plannedRowCount: 2 }]);
    expect(rowReads).toBeGreaterThan(0);
  });

  it('keeps reply image descriptors stable for the same reading origin', () => {
    const reply = preparedReply(
      { author: 'reader', contentHtml: '<img src="https://images.invalid/photo.webp">', createdAt: '', floor: 2 },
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
    expect(() =>
      buildVirtualizedReplyItemsFromPlan({
        expandedQuotes: {},
        loadedQuotedReplies: {},
        loadingQuotedFloors: {},
        replies: [unprepared],
        repliesByFloor: new Map(),
        source: 'nodeseek',
        topicId: '42'
      })
    ).toThrow('论坛内容缺少匹配的预编译计划');
  });

  it('preserves terminal rows in reply, signature, and expanded complete-quote consumers', () => {
    const report = (label: string) =>
      `<forum-terminal-report><forum-terminal-tab title="${label}"><div class="forum-terminal-code">${label} result</div></forum-terminal-tab></forum-terminal-report>`;
    const reference = { source: 'linuxdo' as const, topicId: 'quoted', postNumber: 4 };
    const owner: Reply = {
      ...reply,
      commentId: 90,
      contentHtml: report('body'),
      quotedPosts: [{ reference }],
      signatureHtml: report('signature')
    };
    const instanceKey = replyQuotedPostInstanceKey(getReplyKey(owner), reference);
    const items = buildVirtualizedReplyItems({
      expandedQuotes: { [instanceKey]: true },
      loadedQuotedReplies: {
        'linuxdo:quoted:4': { ...reply, contentHtml: report('quote'), floor: 4 }
      },
      loadingQuotedFloors: {},
      primedQuoteContentTokens: new Map([[instanceKey, 'unused']]),
      replies: [owner],
      repliesByFloor: new Map(),
      source: 'linuxdo',
      topicId: 'owner'
    });
    const types = (kind: 'replyContent' | 'replyQuoteContent' | 'replySignatureContent') =>
      items.flatMap((item) => (item.type === kind && 'content' in item ? [item.content.type] : []));

    expect(types('replyContent')).toEqual(['terminalReportHeader', 'codeBlock']);
    expect(types('replySignatureContent')).toEqual(['terminalReportHeader', 'codeBlock']);
    expect(types('replyQuoteContent')).toEqual(['terminalReportHeader', 'codeBlock']);
  });

  it('treats absent signature content as a neutral single-cell budget', () => {
    const items = buildVirtualizedReplyItems({
      expandedQuotes: {},
      loadedQuotedReplies: {},
      loadingQuotedFloors: {},
      replies: [reply],
      repliesByFloor: new Map(),
      source: 'nodeseek',
      topicId: '42'
    });

    expect(items).toEqual([expect.objectContaining({ plannedRowCount: 1, reply, type: 'reply' })]);
  });

  it('promotes a poll-only reply into a parent-list content row', () => {
    const poll = { name: 'choice', options: [{ id: 'yes', label: 'Yes' }] };
    const items = buildVirtualizedReplyItems({
      expandedQuotes: {},
      loadedQuotedReplies: {},
      loadingQuotedFloors: {},
      replies: [{ ...reply, contentHtml: '', polls: [poll] }],
      repliesByFloor: new Map(),
      source: 'linuxdo',
      topicId: '42'
    });

    expect(items.map((item) => item.type)).toEqual(['replyStart', 'replyContent', 'replyEnd']);
    expect(items[1]).toMatchObject({ content: { poll, type: 'poll' }, type: 'replyContent' });
  });

  it('promotes a giant nested reply body into bounded parent-list rows', () => {
    const imageReply: Reply = {
      ...reply,
      commentId: 863650,
      contentHtml: `<p>${Array.from(
        { length: 2000 },
        (_, index) => `<img src="https://img.example.com/${index}.jpg">`
      ).join('')}</p>`
    };
    const items = buildVirtualizedReplyItems({
      expandedQuotes: {},
      loadedQuotedReplies: {},
      loadingQuotedFloors: {},
      replies: [imageReply],
      repliesByFloor: new Map(),
      source: 'nodeseek',
      topicId: '863650'
    });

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
    const images = (prefix: string) =>
      Array.from({ length: 4 }, (_, index) => `<img src="https://img.example.com/${prefix}-${index}.jpg">`).join('');
    const mediaReply: Reply = {
      ...reply,
      commentId: 863652,
      contentHtml: `<p>${images('body')}</p>`,
      signatureHtml: `<p>${images('signature')}</p>`
    };

    const items = buildVirtualizedReplyItems({
      expandedQuotes: {},
      loadedQuotedReplies: {},
      loadingQuotedFloors: {},
      replies: [mediaReply],
      repliesByFloor: new Map(),
      source: 'nodeseek',
      topicId: '863652'
    });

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
    const cheapReply: Reply = {
      ...reply,
      commentId: 863653,
      contentHtml: '<p>body <img src="https://img.example.com/body.jpg"></p>',
      signatureHtml: '<p>short signature</p>'
    };

    const items = buildVirtualizedReplyItems({
      expandedQuotes: {},
      loadedQuotedReplies: {},
      loadingQuotedFloors: {},
      replies: [cheapReply],
      repliesByFloor: new Map(),
      source: 'nodeseek',
      topicId: '863653'
    });

    expect(items).toEqual([
      expect.objectContaining({ networkMediaCount: 1, plannedRowCount: 2, reply: cheapReply, type: 'reply' })
    ]);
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
    const combinedReply: Reply = {
      ...reply,
      commentId: 863654,
      contentHtml: body,
      signatureHtml: signature
    };

    const items = buildVirtualizedReplyItems({
      expandedQuotes: {},
      loadedQuotedReplies: {},
      loadingQuotedFloors: {},
      replies: [combinedReply],
      repliesByFloor: new Map(),
      source: 'nodeseek',
      topicId: '863654'
    });

    expect(items.map((item) => item.type)).toEqual(['replyStart', 'replyContent', 'replySignatureContent', 'replyEnd']);
  });

  it('combines sibling-region depth by maximum instead of summing independent trees', () => {
    const nested = (label: string) => `${'<span>'.repeat(38)}${label}${'</span>'.repeat(38)}`;
    const deepReply: Reply = {
      ...reply,
      commentId: 863655,
      contentHtml: nested('body'),
      signatureHtml: nested('signature')
    };

    const items = buildVirtualizedReplyItems({
      expandedQuotes: {},
      loadedQuotedReplies: {},
      loadingQuotedFloors: {},
      replies: [deepReply],
      repliesByFloor: new Map(),
      source: 'nodeseek',
      topicId: '863655'
    });

    expect(items).toEqual([expect.objectContaining({ reply: deepReply, type: 'reply' })]);
  });

  it('propagates planner groups through split reply body, signature, and quote rows', () => {
    const oversizedDetails = (prefix: string) =>
      `<details><summary>${prefix}</summary><p>${Array.from(
        { length: 9 },
        (_, index) => `<img src="https://img.example.com/${prefix}-${index}.jpg">`
      ).join('')}</p></details>`;
    const reference = { source: 'linuxdo' as const, topicId: 'quoted', postNumber: 2 };
    const owner: Reply = {
      ...reply,
      commentId: 90,
      contentHtml: oversizedDetails('body'),
      quotedPosts: [{ reference }],
      signatureHtml: oversizedDetails('signature')
    };
    const instanceKey = replyQuotedPostInstanceKey(getReplyKey(owner), reference);
    const items = buildVirtualizedReplyItems({
      expandedQuotes: { [instanceKey]: true },
      loadedQuotedReplies: {
        'linuxdo:quoted:2': { ...reply, contentHtml: oversizedDetails('quote'), floor: 2 }
      },
      loadingQuotedFloors: {},
      primedQuoteContentTokens: new Map([[instanceKey, 'unused']]),
      replies: [owner],
      repliesByFloor: new Map(),
      source: 'linuxdo',
      topicId: 'owner'
    });

    const body = items.filter(
      (item): item is Extract<TopicReplyListItem, { type: 'replyContent' }> => item.type === 'replyContent'
    );
    const signature = items.filter((item) => item.type === 'replySignatureContent');
    const quote = items.filter(
      (item): item is Extract<TopicReplyListItem, { type: 'replyQuoteContent' }> => item.type === 'replyQuoteContent'
    );

    expect(body).toHaveLength(4);
    expect(body.map((item) => item.content.type)).toEqual(['disclosureHeader', 'richText', 'richText', 'richText']);
    expect(signature).toHaveLength(4);
    expect(signature.map((item) => item.content.type)).toEqual([
      'disclosureHeader',
      'richText',
      'richText',
      'richText'
    ]);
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
    const unsafeReply: Reply = {
      ...reply,
      commentId: 863651,
      contentHtml,
      signatureHtml
    };

    const items = buildVirtualizedReplyItems({
      expandedQuotes: {},
      loadedQuotedReplies: {},
      loadingQuotedFloors: {},
      replies: [unsafeReply],
      repliesByFloor: new Map(),
      source: 'nodeseek',
      topicId: '863651'
    });

    expect(items).toHaveLength(1);
    const rendered = items[0];
    expect(rendered).toMatchObject({ networkMediaCount: 0, plannedRowCount: 2, type: 'reply' });
    if (rendered?.type !== 'reply') throw new Error('Expected a coalesced reply item.');
    expect(rendered.bodyContent).toMatchObject({ type: 'richText', networkMediaCount: 0 });
    expect(rendered.bodyContent && 'html' in rendered.bodyContent ? rendered.bodyContent.html : '').toContain(
      'safe reply body'
    );
    expect(rendered.bodyContent && 'html' in rendered.bodyContent ? rendered.bodyContent.html : '').toContain(
      'class="forum-reply-content"'
    );
    expect(
      rendered.signatureContent && 'html' in rendered.signatureContent ? rendered.signatureContent.html : ''
    ).toContain('safe signature');
    expect(
      rendered.signatureContent && 'html' in rendered.signatureContent ? rendered.signatureContent.html : ''
    ).toContain('class="forum-reply-content"');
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
    const items = buildVirtualizedReplyItems({
      expandedQuotes: { [instanceKey]: true },
      loadedQuotedReplies: { 'linuxdo:42:1': loadedOpening },
      loadingQuotedFloors: {},
      replies: [quotingReply],
      repliesByFloor: new Map([[1, localOpening]]),
      source: 'linuxdo',
      topicId: topic.id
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

    const afterSessionChange = buildVirtualizedReplyItems({
      expandedQuotes: { [instanceKey]: true },
      loadedQuotedReplies: {},
      loadingQuotedFloors: { [instanceKey]: true },
      replies: [quotingReply],
      repliesByFloor: new Map([[1, localOpening]]),
      source: 'linuxdo',
      topicId: topic.id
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
      replies: [quoting],
      repliesByFloor: new Map<number, Reply>(),
      source: 'linuxdo' as const,
      topicId: '80',
      loadedQuotedReplies: { 'linuxdo:80:5': preparedReply({ ...reply, floor: 5 }, 'linuxdo') },
      expandedQuotes: {},
      loadingQuotedFloors: {}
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
      loadedQuotedReplies: { 'linuxdo:200:2': quotedReply },
      loadingQuotedFloors: {},
      replies: [quotingReply],
      repliesByFloor: new Map<number, Reply>(),
      source: 'linuxdo' as const,
      topicId: '300'
    };
    const secondInstanceKey = replyQuotedPostInstanceKey(getReplyKey(quotingReply), secondReference);
    const expanded = buildVirtualizedReplyItems({
      ...common,
      expandedQuotes: { [secondInstanceKey]: true }
    });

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

    const collapsed = buildVirtualizedReplyItems({ ...common, expandedQuotes: {} });
    expect(collapsed.map((item) => item.type)).toEqual([
      'replyStart',
      'replyQuoteSummary',
      'replyQuoteSummary',
      'replyContent',
      'replyEnd'
    ]);
    expect(collapsed[1].key).toBe(expanded[1].key);
    expect(collapsed[2].key).toBe(expanded[2].key);

    const expandedAgain = buildVirtualizedReplyItems({
      ...common,
      expandedQuotes: { [secondInstanceKey]: true }
    });
    expect(expandedAgain.find((item) => item.type === 'replyQuoteContent')?.content).toBe(content?.content);
  });

  it('binds quote rows and expansion to the reply entity', () => {
    const reference = { source: 'linuxdo' as const, topicId: '200', postNumber: 2 };
    const first: Reply = { ...reply, commentId: 101, floor: 68, quotedPosts: [{ reference }] };
    const second: Reply = { ...reply, commentId: 202, floor: 68, quotedPosts: [{ reference }] };
    const firstInstanceKey = replyQuotedPostInstanceKey(getReplyKey(first), reference);
    const items = buildVirtualizedReplyItems({
      expandedQuotes: { [firstInstanceKey]: true },
      loadedQuotedReplies: { 'linuxdo:200:2': { ...reply, floor: 2 } },
      loadingQuotedFloors: {},
      replies: [first, second],
      repliesByFloor: new Map<number, Reply>(),
      source: 'linuxdo',
      topicId: '300'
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
      expandedQuotes: { [firstInstanceKey]: true, [secondInstanceKey]: true },
      loadedQuotedReplies: { 'linuxdo:342888:1': quotedReply },
      loadingQuotedFloors: {},
      replies: [first, second],
      repliesByFloor: new Map<number, Reply>(),
      source: 'linuxdo' as const,
      topicId: '2685882'
    };
    const cold = buildVirtualizedReplyItems({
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

    const primed = buildVirtualizedReplyItems({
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

    const changed = buildVirtualizedReplyItems({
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

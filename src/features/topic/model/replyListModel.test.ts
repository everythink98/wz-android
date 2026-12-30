import { describe, expect, it } from 'vitest';
import { topicListContentScope, topicListReadingFloor } from './topicListModel';
import {
  createReplyListProjector,
  getReplyKey,
  imagePreviewDescriptorsForReplies,
  replyCopyText,
  topicListItemSpacing
} from './replyListModel';
import { createReplySearchCache, filterRepliesByQuery } from './replySearch';
import {
  quotedPostReferenceKey,
  replyQuotedPostInstanceKey,
  topicOpeningPostAsReply
} from '@/domain/forum/quotedPosts';
import { parseHtml } from '@/domain/forum/html';
import type { Reply, Source, TopicDetail } from '@/domain/forum/models';
import { prepareForumContentHtml, prepareReplyContent } from '@/domain/forum/topicContentSplit';
import { prepareLinuxDoContent } from '@/sources/linuxdo/parser';
import { createTestReply } from '../../../../tests/helpers/topicFixtures';

function preparedReplyRows(options: Parameters<ReturnType<typeof createReplyListProjector>>[0] & { source: Source }) {
  const { source, replies, loadedQuotedReplies } = options;
  return createReplyListProjector()({
    ...options,
    replies: replies.map((reply) => prepareReplyContent(reply, source)),
    loadedQuotedReplies: Object.fromEntries(
      Object.entries(loadedQuotedReplies).map(([key, reply]) => [
        key,
        prepareReplyContent(reply, source, 'quoted-reply')
      ])
    )
  });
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
      [quotedPostReferenceKey(reference)]: { ...reply, contentHtml: markup('quote'), floor: postNumber }
    },
    primedQuoteContentTokens: new Map([[instanceKey, 'unused']])
  });
}

describe('topic reply list model', () => {
  it('uses the updated version of a quoted post for both rows and expanded copy', () => {
    const reference = { source: 'linuxdo' as const, topicId: '200', postNumber: 1 };
    const owner = prepareReplyContent({ ...reply, quotedPosts: [{ reference }] }, 'linuxdo');
    const instance = replyQuotedPostInstanceKey(getReplyKey(owner), reference);
    const prepare = (body: string) =>
      prepareReplyContent({ ...reply, floor: 1, contentHtml: `<p>${body}</p>` }, 'linuxdo', 'quoted-reply');
    const quoted = prepare('before');
    const options = {
      ...replyListOptions('linuxdo', '42', [owner]),
      expandedQuotes: { [instance]: true },
      loadedQuotedReplies: { [quotedPostReferenceKey(reference)]: quoted }
    };
    const project = createReplyListProjector();
    for (const body of ['before', 'after']) {
      if (body === 'after') Object.assign(quoted, prepare(body));
      expect(replyCopyText(owner, options, options)).toBe(`${body}\nHello`);
      expect(project(options).find((row) => row.type === 'replyQuoteContent')).toMatchObject({
        content: { html: expect.stringContaining(body) }
      });
    }
  });

  it('changes the displayed body, gallery, search and clipboard together after a prepared edit', () => {
    const prepare = (label: string) =>
      prepareReplyContent(
        { ...reply, contentHtml: `<p>${label} &amp; text<img src="https://images.invalid/${label}.webp"></p>` },
        'linuxdo'
      );
    const edited = prepare('first');
    const options = replyListOptions('linuxdo', '42', [edited]);
    const project = createReplyListProjector();
    const search = createReplySearchCache();
    for (const label of ['first', 'second']) {
      if (label === 'second') Object.assign(edited, prepare(label));
      expect(filterRepliesByQuery([edited], label, search)).toEqual([edited]);
      expect(replyCopyText(edited, options, options)).toContain(`${label} & text`);
      expect(project(options)[0]).toMatchObject({ bodyContent: { html: expect.stringContaining(label) } });
      expect(imagePreviewDescriptorsForReplies([edited], 'linuxdo', '42')[0]).toMatchObject({
        source: `https://images.invalid/${label}.webp`
      });
    }
  });

  it.each([
    { hidden: true },
    { systemAction: true },
    { postType: 4 },
    { replyLocationConflict: 'floor' },
    { replyLocationConflict: 'identity' }
  ] satisfies Partial<Reply>[])('excludes %o from reading even with a cached preview', (patch) => {
    const reply = prepareReplyContent(createTestReply(10, 'reader', imageParagraph(1)), 'linuxdo');
    const row = { type: 'reply', key: 'row', reply, replyFloor: 10 } as const;
    const preview = () => imagePreviewDescriptorsForReplies([reply], 'linuxdo', '42')[0];
    expect(topicListReadingFloor(row)).toBe(10);
    const before = preview();
    expect(before.readingOrigin).toEqual({ topicId: '42', floor: 10 });
    Object.assign(reply, patch);
    expect(topicListReadingFloor(row)).toBeUndefined();
    const after = preview();
    expect(after.source).toBe(before.source);
    expect(after.readingOrigin).toBeUndefined();
    expect(before.readingOrigin).toEqual({ topicId: '42', floor: 10 });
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

  it('exposes every reply image in a bounded parent-list row', () => {
    const { items } = nodeSeekReply(863650, imageParagraph(9));
    expect(items[0].type).toBe('replyStart');
    expect(topicListItemSpacing(items[0], items[1])).toBe(8);
    expect(items.at(-1)?.type).toBe('replyEnd');
    const images = items.slice(1, -1).flatMap((item) => {
      if (item.type !== 'replyContent' || item.content.type !== 'richText') throw new Error('Missing reply content');
      const urls = parseHtml(item.content.html)
        .querySelectorAll('img, forum-inline-image')
        .map((image) => image.getAttribute('src'));
      expect(urls.length).toBeLessThanOrEqual(4);
      expect(item.content.networkMediaCount).toBe(urls.length);
      return urls;
    });
    expect(images).toEqual(Array.from({ length: 9 }, (_, i) => 'https://img.example.com/' + i + '.jpg'));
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

  it('propagates planner groups through split reply body, signature, and quote rows', () => {
    const oversizedDetails = (prefix: string) =>
      `<details><summary>${prefix}</summary>${imageParagraph(9, prefix + '-')}</details>`;
    const items = expandedQuoteRows(oversizedDetails, 2);

    const body = items.filter((item) => item.type === 'replyContent');
    const signature = items.filter((item) => item.type === 'replySignatureContent');
    const quote = items.filter((item) => item.type === 'replyQuoteContent');

    for (const rows of [body, signature]) {
      expect(rows.map((item) => item.content.type)).toEqual(['disclosureHeader', 'richText', 'richText', 'richText']);
    }
    expect(quote.map((item) => item.content.type)).toEqual(['disclosureHeader', 'richText']);
    const summary = items.find((row) => row.type === 'replyQuoteSummary')!;
    expect(topicListContentScope(summary)).toBe('');
    const mediaScope = topicListContentScope(summary, 'media');
    expect(mediaScope).toBeTruthy();
    for (const row of quote) expect(topicListContentScope(row, 'media')).toBe(mediaScope);
    for (const row of [...body, ...signature]) expect(topicListContentScope(row, 'media')).not.toBe(mediaScope);
    for (const [header, ...children] of [body, signature, quote]) {
      for (const { content } of children) {
        expect(content.ancestorFrames).toContainEqual(
          expect.objectContaining({ kind: 'details', semanticId: header.content.semanticId })
        );
      }
    }
  });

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
      loadedQuotedReplies: { [quotedPostReferenceKey(reference)]: loadedOpening },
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
      loadingQuotedFloors: { [quotedPostReferenceKey(reference)]: true },
      repliesByFloor: new Map([[1, localOpening]])
    });
    expect(afterSessionChange.find((item) => item.type === 'replyQuoteSummary')).toMatchObject({
      expanded: true,
      loading: true,
      hasContent: false
    });
    expect(afterSessionChange.some((item) => item.type === 'replyQuoteContent')).toBe(false);
  });

  it('preserves stickers and list boundaries with and without an inline quote', () => {
    const sticker = '<img class="sticker" width="120" height="99" alt="X" src="https://img.example/sticker.png">';
    const html = '<p>左' + sticker.repeat(5) + '右</p><ul><li>甲</li><li>乙</li></ul>末段';
    const expected = '左XXXXX右\n甲\n乙\n末段';
    const direct = prepareReplyContent({ ...reply, contentHtml: html }, 'linuxdo');
    const directOptions = replyListOptions('linuxdo', '80', [direct]);
    expect(replyCopyText(direct, directOptions, directOptions)).toBe(expected);
    const { preparedContent, quotedPosts } = prepareLinuxDoContent(
      '<aside class="quote" data-post="5"><blockquote>摘录</blockquote></aside>' + html,
      [],
      { role: 'reply', topicId: '80' }
    );
    const quoting = { ...reply, contentHtml: preparedContent.contentHtml, preparedContent, quotedPosts };
    const options = replyListOptions('linuxdo', '80', [quoting]);
    expect(replyCopyText(quoting, options, options)).toBe('摘录\n' + expected);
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
      loadedQuotedReplies: {
        [quotedPostReferenceKey(parsed.quotedPosts[0].reference)]: prepareReplyContent(
          { ...reply, floor: 5 },
          'linuxdo'
        )
      }
    };
    const projectRows = createReplyListProjector();
    const rows = projectRows(options);
    const visible = rows.flatMap((row) =>
      row.type === 'replyQuoteSummary'
        ? [row.quote.preview]
        : row.type === 'replyContent' && 'html' in row.content
          ? parseHtml(row.content.html)
              .querySelectorAll('p')
              .map((paragraph) => paragraph.textContent)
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
    const moreReplies = [...options.replies, prepareReplyContent({ ...reply, floor: 13 }, 'linuxdo')];
    expect(projectRows({ ...options, replies: moreReplies })[0]).toBe(rows[0]);
    expect(projectRows({ ...options, replies: [] })).toEqual([]);
    expect(projectRows(options)).toEqual(rows);
  });

  it('binds quote rows and expansion to the reply entity', () => {
    const reference = { source: 'linuxdo' as const, topicId: '200', postNumber: 2 };
    const first: Reply = { ...reply, commentId: 101, floor: 68, quotedPosts: [{ reference }] };
    const second: Reply = { ...reply, commentId: 202, floor: 68, quotedPosts: [{ reference }] };
    const firstInstanceKey = replyQuotedPostInstanceKey(getReplyKey(first), reference);
    const items = preparedReplyRows({
      ...replyListOptions('linuxdo', '300', [first, second]),
      expandedQuotes: { [firstInstanceKey]: true },
      loadedQuotedReplies: { [quotedPostReferenceKey(reference)]: { ...reply, floor: 2 } }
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
      loadedQuotedReplies: { [quotedPostReferenceKey(reference)]: quotedReply }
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

    const sameLayout = preparedReplyRows({
      ...common,
      loadedQuotedReplies: {
        [quotedPostReferenceKey(reference)]: {
          ...quotedReply,
          contentHtml: quotedReply.contentHtml.replaceAll('quote ', 'other ')
        }
      },
      primedQuoteContentTokens: new Map([[firstInstanceKey, contentToken!]])
    }).filter((row) => row.type === 'replyQuoteContent' && row.instanceKey === firstInstanceKey);
    expect(sameLayout).toHaveLength(6);
    expect(sameLayout[5]).toMatchObject({ content: { html: expect.stringContaining('other 5') } });

    const changed = preparedReplyRows({
      ...common,
      loadedQuotedReplies: {
        [quotedPostReferenceKey(reference)]: { ...quotedReply, contentHtml: `${quotedReply.contentHtml}<p>changed</p>` }
      },
      primedQuoteContentTokens: new Map([[firstInstanceKey, contentToken!]])
    });
    expect(
      changed.filter((item) => item.type === 'replyQuoteContent' && item.instanceKey === firstInstanceKey)
    ).toHaveLength(2);
  });
});

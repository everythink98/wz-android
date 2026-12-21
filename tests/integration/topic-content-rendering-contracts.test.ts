import { casePairs } from '../helpers/casePairs';
import { describe, expect, it } from 'vitest';
import { sanitizeContentHtml } from '@/domain/forum/contentSanitizer';
import { parseForumContentHtml, textContentFromHtml } from '@/domain/forum/html';
import { stripHtml } from '@/domain/forum/text';
import { highlightHtml } from '@/ui/text/highlight';
import type { Reply, TopicDetail } from '@/domain/forum/models';
import { applyPollVoteToTopic } from '@/domain/forum/topicActionState';
import {
  type ForumContentLayout,
  type CompiledForumContentRow,
  compileForumContent,
  forumContentRowPlainText,
  prepareSanitizedForumContent,
  requirePreparedForumContent
} from '@/domain/forum/topicContentSplit';
import { imagePreviewDescriptorsForReplies } from '@/features/topic/model/replyListModel';
import { prepareLinuxDoContent } from '@/sources/linuxdo/parser';
import { preparedReply } from '../helpers/preparedReply';
import { createTestTopic } from '../helpers/topicFixtures';
import {
  imagePreviewItemAt,
  imagePreviewListFromCatalog,
  prepareImagePreviewCatalog,
  projectImagePreviewCatalog
} from '@/platform/media/imagePreviewCatalog';

function previewCatalog(
  descriptors: Parameters<typeof prepareImagePreviewCatalog>[0],
  contentWidth: number,
  pixelRatio: number,
  mediaContext?: Parameters<typeof projectImagePreviewCatalog>[1]
) {
  return projectImagePreviewCatalog(prepareImagePreviewCatalog(descriptors, contentWidth, pixelRatio), mediaContext);
}

function rowsHtml(rows: readonly (ForumContentLayout['rows'][number] | CompiledForumContentRow)[]) {
  return rows.flatMap((row) => ('html' in row ? [row.html] : [])).join('');
}

function renderLinuxDo(html: string, role: 'opening' | 'reply') {
  const options = { role, topicId: '42' };
  const { preparedContent } = prepareLinuxDoContent(html, [], options);
  const { contentHtml } = preparedContent;
  const plan = requirePreparedForumContent(preparedContent, contentHtml, { ...options, source: 'linuxdo' });
  return { plan, contentHtml, renderedHtml: rowsHtml(plan.rows) };
}

describe('topic content rendering contracts', () => {
  it.each(['opening', 'reply'] as const)(
    'keeps the linux.do %s links, selection and quote stable across a poll vote (TOPIC-01/02/03, WRITE-03)',
    (role) => {
      const topicId = '42';
      const polls = [
        { name: 'choice', postId: '501', participantCount: 0, options: [{ id: 'a', label: 'A', count: 0 }] }
      ];
      const mention = '@<a class="mention" href="/u/alice">@alice</a>';
      const { preparedContent, quotedPosts } = prepareLinuxDoContent(
        `<p>问问${mention} 和 @<a href="https://example.com/u/alice">@alice</a></p>` +
          '<div class="poll" data-poll-name="choice">A</div>' +
          `<aside class="quote" data-topic="42" data-post="3"><blockquote>${mention}</blockquote></aside>` +
          `<pre><code>${mention} &amp;lt;x&amp;gt;</code></pre>`,
        polls,
        { role, topicId }
      );
      const post = { contentHtml: preparedContent.contentHtml, polls, preparedContent };
      const topic: TopicDetail = {
        ...createTestTopic('linuxdo', topicId, {}),
        ...(role === 'opening'
          ? { ...post, replies: [] }
          : { contentHtml: '', replies: [{ ...post, author: 'bob', createdAt: '', quotedPosts }] })
      };
      const voted = applyPollVoteToTopic(topic, { pollName: 'choice', pollPostId: '501', optionIds: ['a'] });
      const updated = role === 'opening' ? voted : voted.replies[0];
      const before = preparedContent.contentPlan.rows;
      const after = requirePreparedForumContent(updated.preparedContent, updated.contentHtml, {
        polls: updated.polls,
        role,
        source: 'linuxdo',
        topicId
      }).rows;

      expect(before.map((row) => row.type)).toEqual(['richText', 'poll', 'quote', 'codeBlock']);
      const [prose] = before;
      if (prose.type !== 'richText') throw new Error('Expected the paragraph before the poll');
      expect(forumContentRowPlainText(prose)).toBe('问问@alice 和 @@alice');
      const paragraph = parseForumContentHtml(prose.html).querySelector('p')!;
      expect(paragraph.textContent).toBe('问问@alice 和 @@alice');
      expect(paragraph.querySelectorAll('a').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
        ['@alice', 'https://linux.do/u/alice'],
        ['@alice', 'https://example.com/u/alice']
      ]);
      expect(before[2]).toMatchObject({ quote: { preview: '@alice', reference: { topicId, postNumber: 3 } } });
      expect(before[3]).toMatchObject({ copyText: '@@alice &lt;x&gt;' });
      expect(after[1]).toMatchObject({
        type: 'poll',
        poll: { voted: true, participantCount: 1, options: [{ selected: true, count: 1 }] }
      });
      expect(updated.preparedContent).toBe(preparedContent);
      expect(after.filter((row) => row.type !== 'poll')).toEqual(before.filter((row) => row.type !== 'poll'));
      expect(after[2]).toBe(before[2]);
    }
  );

  it.each(['reply', 'opening'] as const)('keeps the five Discourse emoji in one %s paragraph (TOPIC-01/03)', (role) => {
    // linux.do /t/topic/3381279/4 has one trailing space and five adjacent copies of the same image.
    const text = '把这个chat和work合并了 ';
    const emoji =
      '<img src="https://cdn.ldstatic.com/images/emoji/twemoji/sob.png?v=16" title=":sob:" class="emoji" alt=":sob:" width="20" height="20">';
    const prepared = prepareLinuxDoContent(`<p>${text}${emoji.repeat(5)}</p>`, [], { role }).preparedContent;
    const { rows, previewImages } = prepared.contentPlan;

    expect(rows).toHaveLength(1);
    const [row] = rows;
    if (row?.type !== 'richText') throw new Error('Expected one paragraph');
    const paragraph = parseForumContentHtml(row.html).querySelector('p')!;
    expect(paragraph.querySelectorAll('forum-inline-image')).toHaveLength(5);
    expect(paragraph.querySelectorAll('br')).toHaveLength(0);
    expect(row.networkMediaCount).toBe(5);
    expect(previewImages).toEqual([]);
    expect(JSON.parse(row.selectionToken).owners).toMatchObject([
      { text, tape: Array(5).fill({ at: text.length, text: ':sob:' }) }
    ]);
    expect(compileForumContent({ source: 'linuxdo', role, html: prepared.contentHtml }).rows).toEqual(rows);
  });

  it.each(casePairs(['opening', 'reply'], ['first', 'after text']))(
    'keeps a %s lightbox %s without adding an empty paragraph',
    (role, position) => {
      const prefix = position === 'after text' ? '<p>before</p>' : '';
      const expectedParagraphs = position === 'after text' ? ['before'] : [];
      const paragraphs = (html: string) =>
        parseForumContentHtml(html)
          .querySelectorAll('p')
          .map((node) => node.innerHTML);

      for (const { lightbox, previewImages } of [
        {
          lightbox:
            '<div class="lightbox-wrapper"><a class="lightbox" href="https://img.example/original.jpg">' +
            '<img src="https://img.example/display.jpg" alt="photo" width="640" height="360"></a></div>',
          previewImages: [
            { source: 'https://img.example/display.jpg', lightboxOriginal: 'https://img.example/original.jpg' }
          ]
        },
        { lightbox: '<div class="lightbox-wrapper"></div>', previewImages: [] }
      ]) {
        for (const markup of [lightbox, `<p>${lightbox}</p>`, `<P \t\n> \t\n\f\r ${lightbox}</p>`]) {
          const { plan, contentHtml, renderedHtml } = renderLinuxDo(`${prefix}${markup}`, role);

          expect(plan.previewImages).toMatchObject(previewImages);
          expect(parseForumContentHtml(renderedHtml).querySelectorAll('img')).toHaveLength(previewImages.length);
          expect(paragraphs(contentHtml)).toEqual(expectedParagraphs);
          expect(paragraphs(renderedHtml)).toEqual(expectedParagraphs);
        }
      }
    }
  );

  it.each(['opening', 'reply'] as const)(
    'keeps consecutive Discourse lightboxes a single block break apart in %s',
    (role) => {
      const lightbox = (name: string) =>
        `<div class="lightbox-wrapper"><a class="lightbox" href="https://img.example/${name}-original.jpg">` +
        `<img src="https://img.example/${name}.jpg" alt="${name}" width="640" height="360"></a></div>`;
      const prepare = (html: string) => prepareLinuxDoContent(html, [], { role, topicId: '42' }).preparedContent;
      const markup = (separator: string) => `<p>${lightbox('first')}${separator}${lightbox('second')}</p>`;
      const adjacent = prepare(markup(''));
      const singleBreak = prepare(markup('\n<br>\n'));

      expect(singleBreak.contentPlan.rows).toEqual(adjacent.contentPlan.rows);
      expect(singleBreak.contentPlan.previewImages).toEqual(adjacent.contentPlan.previewImages);
      expect(singleBreak.contentPlan.previewImages).toHaveLength(2);

      const separated = prepare(markup('<br><br>'));
      expect(separated.contentHtml).toContain('<br><br>');
      expect(separated.contentPlan.rows.map(forumContentRowPlainText).join('\n')).toBe('first\n\nsecond');
      expect(singleBreak.contentPlan.rows.map(forumContentRowPlainText).join('\n')).toBe('first\nsecond');
      for (const separator of ['<br id="image-break">', '<p>配图说明</p><br>']) {
        const { rows } = prepare(markup(separator)).contentPlan;
        expect(rowsHtml(rows)).toContain(separator);
      }
    }
  );

  it.each([
    ['nodeseek', 'opening', false],
    ['v2ex', 'reply', false],
    ['yaohuo', 'reply', true]
  ] as const)('keeps %s stacked images on separate blocks without an extra blank line', (source, role, linked) => {
    const image = (name: string) => {
      const src = `https://img.example/${name}.jpg`;
      const markup = `<img src="${src}" alt="${name}" width="400" height="240">`;
      return linked ? `<a href="${src}">${markup}</a>` : markup;
    };
    const render = (separator: string) => {
      const prepared = prepareSanitizedForumContent(`<p>${image('first')}${separator}${image('second')}</p>`, {
        baseUrl: 'https://forum.example/',
        role,
        source
      });
      const rows = prepared.contentPlan.rows;
      return {
        source: parseForumContentHtml(prepared.contentHtml),
        rendered: parseForumContentHtml(rowsHtml(rows)),
        copy: rows.map(forumContentRowPlainText).join('\n')
      };
    };
    const adjacent = render('<br>');
    expect(adjacent.rendered.querySelectorAll('img').map((element) => element.getAttribute('alt'))).toEqual([
      'first',
      'second'
    ]);
    expect(adjacent.rendered.querySelectorAll('br')).toHaveLength(0);
    expect(adjacent.copy).toBe('first\nsecond');
    const separated = render('<br><br>');
    expect(separated.source.querySelectorAll('br')).toHaveLength(2);
    expect(separated.copy).toBe('first\n\nsecond');
    expect(render('说明文字<br>').rendered.querySelectorAll('br')).toHaveLength(1);
  });

  it.each(['opening', 'reply'] as const)('preserves authored paragraph spacing and breaks in %s content', (role) => {
    const lightbox = '<div class="lightbox-wrapper"><img src="https://img.example/lightbox.jpg" alt="photo"></div>';
    const paragraphs = [
      '<p>before<br>after</p>',
      '<p></p>',
      '<p/>',
      '<p>&nbsp;</p>',
      '<p>\u00a0</p>',
      '<p>\u00a0',
      '<p><br></p>',
      '<p><br>',
      '<p id="keep-anchor">',
      '<p title="> </p>">',
      '<p>before',
      '<p><img src="https://img.example/paragraph.jpg" alt="paragraph photo" width="640" height="360"></p>'
    ];
    const paragraphContent = (html: string) =>
      parseForumContentHtml(html)
        .querySelectorAll('p')
        .map((node) => ({
          attributes: node.attributes,
          breaks: node.querySelectorAll('br').length,
          images: node.querySelectorAll('img').map((image) => image.getAttribute('src')),
          text: node.rawText
        }));

    for (const paragraph of paragraphs) {
      const { plan, contentHtml, renderedHtml } = renderLinuxDo(`${paragraph}${lightbox}`, role);

      expect(paragraphContent(contentHtml), paragraph).toEqual(paragraphContent(paragraph));
      expect(paragraphContent(renderedHtml), paragraph).toEqual(paragraphContent(paragraph));
      expect(plan.previewImages.map((image) => image.source)).toEqual([
        ...(paragraph.includes('<img') ? ['https://img.example/paragraph.jpg'] : []),
        'https://img.example/lightbox.jpg'
      ]);
    }
  });

  it('isolates block formulas while keeping inline formulas in text flow and copy text', () => {
    const prepared = prepareLinuxDoContent(
      '<p>before</p><div class="math">x^2 + y^2</div><p>after <span class="math">z^2</span></p>',
      [],
      { role: 'reply' }
    ).preparedContent;
    const rows = requirePreparedForumContent(prepared, prepared.contentHtml, {
      role: 'reply',
      source: 'linuxdo'
    }).rows;

    expect(rows).toHaveLength(3);
    expect(rows[1]).toMatchObject({
      html: expect.stringContaining('<forum-math-block>x^2 + y^2</forum-math-block>'),
      type: 'richText'
    });
    expect(rows[2]).toMatchObject({
      html: expect.stringContaining('<p>after <forum-math-inline>z^2</forum-math-inline></p>'),
      type: 'richText'
    });
    expect(JSON.parse(rows[1]!.selectionToken)).toEqual({
      owners: [],
      prefix: [
        { kind: 'media', text: 'x^2 + y^2' },
        { kind: 'separator', text: '\n' }
      ],
      version: 1
    });
    expect(JSON.parse(rows[2]!.selectionToken).owners[0]).toMatchObject({
      tape: [{ at: 'after '.length, text: 'z^2' }],
      text: 'after '
    });
  });

  it('keeps sanitized unsafe lazy candidates out of the active preview catalog', () => {
    const compilation = compileForumContent({
      html: sanitizeContentHtml(
        '<img src="/safe.png" data-original="javascript:x.png">',
        'https://linux.do/t/example/1'
      ),
      role: 'reply',
      source: 'linuxdo'
    });

    expect(previewCatalog(compilation.previewImages, 300, 2).items).toEqual([
      {
        displayUri: 'https://linux.do/safe.png',
        originalUri: 'https://linux.do/safe.png'
      }
    ]);
  });

  it('does not reparse decoded image labels or expand their media budget', () => {
    const compilation = compileForumContent({
      html: '<p><img src="https://cdn.example.com/photo.jpg" alt="&lt;img src=x onerror=boom&gt;"></p>',
      role: 'reply',
      source: 'linuxdo'
    });
    const html = rowsHtml(compilation.rows);

    expect(compilation.previewImages).toHaveLength(1);
    expect(compilation.rows.reduce((count, row) => count + row.networkMediaCount, 0)).toBe(1);
    expect(html).toContain('&lt;img src=x onerror=boom&gt;');
    expect(html).not.toContain('<img src=x');
  });

  it('keeps an untrusted external face-path image in the ordinary preview catalog', () => {
    const source = 'https://cdn.example.com/face/photo.jpg';
    const compilation = compileForumContent({
      html: `<p><img src="${source}" alt="photo"></p>`,
      role: 'reply',
      source: 'yaohuo'
    });

    expect(compilation.previewImages).toEqual([expect.objectContaining({ source })]);
  });

  it('publishes a complete 2000-image preview catalog from the compiler output', () => {
    const urls = Array.from({ length: 2_000 }, (_, index) => `https://img.example/${index}.webp`);
    const compilation = compileForumContent({
      html: [
        '<img class="emoji" width="20" height="20" src="https://img.example/emoji.webp">',
        `<a class="lightbox" href="https://img.example/original.webp"><img src="${urls[0]}" srcset="https://img.example/0-640.webp 640w, https://img.example/0-1280.webp 1280w" data-src="https://img.example/0-lazy.webp" data-original="https://img.example/0-data-original.webp" width="640" height="360" referrerpolicy="no-referrer"></a>`,
        ...urls.slice(1).map((url) => `<img src="${url}">`)
      ].join(''),
      role: 'opening',
      source: 'nodeseek'
    });
    const catalog = previewCatalog(compilation.previewImages, 360, 2);
    const preview = imagePreviewListFromCatalog(catalog, 'nodeseek', urls[1_380]);
    const duplicateCatalog = previewCatalog([...compilation.previewImages, compilation.previewImages[0]!], 360, 2);

    expect(catalog.items).toHaveLength(2_000);
    expect(catalog.items.map((item) => item.originalUri)).toEqual([
      'https://img.example/original.webp',
      ...urls.slice(1)
    ]);
    expect(duplicateCatalog.items).toHaveLength(2_000);
    expect(catalog.items[0]).toEqual({
      displaySize: { height: 360, width: 640 },
      displayUri: 'https://img.example/0-1280.webp',
      originalUri: 'https://img.example/original.webp',
      referrerPolicy: 'no-referrer'
    });
    for (const alias of ['https://img.example/0-lazy.webp', 'https://img.example/0-640.webp']) {
      expect(imagePreviewListFromCatalog(catalog, 'nodeseek', alias, undefined, undefined, 'no-referrer').index).toBe(
        0
      );
    }
    expect(preview.index).toBe(1_380);
    expect(preview.items).toBe(catalog.items);
    expect(preview.items[preview.index]?.originalUri).toBe(urls[1_380]);
    expect(imagePreviewItemAt(preview, preview.index)?.originalUri).toBe(urls[1_380]);
  });

  it('preserves source reply body and signature order independently of list presentation', () => {
    const replies: Reply[] = [
      {
        author: 'first',
        createdAt: '2026-08-14T00:00:00.000Z',
        contentHtml: '<img src="https://img.example/reply-1.webp">',
        signatureHtml: '<img src="https://img.example/signature-1.webp">'
      },
      {
        author: 'second',
        createdAt: '2026-08-14T00:01:00.000Z',
        contentHtml: '<img src="https://img.example/reply-2.webp">'
      }
    ].map((reply) => preparedReply(reply, 'nodeseek'));

    const catalog = previewCatalog(imagePreviewDescriptorsForReplies(replies, 'nodeseek'), 360, 2);

    expect(catalog.items.map((item) => item.originalUri)).toEqual([
      'https://img.example/reply-1.webp',
      'https://img.example/signature-1.webp',
      'https://img.example/reply-2.webp'
    ]);
  });

  it('keeps sanitized media URLs and alt attributes single-decoded and preserves links and image src during search highlighting', () => {
    const rawHtml =
      '<![if !vml]><p><a [foo]="boards" href="https://forum.example/guides/boards?label=&amp;copy;">Read boards &amp;copy;</a></p><![endif]>' +
      '<p><img src="https://img.example/guides/boards.png?label=&amp;copy;" alt="&amp;copy; boards" data-original="https://img.example/guides/boards-full.png?label=&amp;copy;"></p>' +
      '<pre><code>x<y &amp; boards</code></pre>';
    const prepared = prepareSanitizedForumContent(rawHtml, {
      baseUrl: 'https://forum.example/',
      role: 'opening',
      source: 'linuxdo'
    });

    expect(prepared.contentPlan.previewImages).toEqual([
      expect.objectContaining({
        source: 'https://img.example/guides/boards.png?label=&copy;',
        alt: '&copy; boards',
        dataOriginal: 'https://img.example/guides/boards-full.png?label=&copy;',
        originalSource: 'https://img.example/guides/boards-full.png?label=&copy;'
      })
    ]);

    const richHtml = rowsHtml(prepared.contentPlan.rows);
    const highlighted = highlightHtml(richHtml, 'boards');
    const highlightedRoot = parseForumContentHtml(highlighted);

    expect(highlightedRoot.querySelector('a')?.getAttribute('href')).toBe(
      'https://forum.example/guides/boards?label=&copy;'
    );
    expect(highlightedRoot.querySelector('img')?.getAttribute('src')).toBe(
      'https://img.example/guides/boards.png?label=&copy;'
    );
    expect(highlightedRoot.querySelector('img')?.getAttribute('alt')).toBe('&copy; boards');
    expect(highlighted).toContain('<mark>boards</mark>');
    expect(stripHtml(highlighted)).toBe(stripHtml(richHtml));
    expect(textContentFromHtml(highlighted)).toBe(textContentFromHtml(richHtml));
  });
});

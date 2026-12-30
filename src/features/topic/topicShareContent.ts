import { forumImagePixels } from '@/platform/media/imageDisplayDimensions';
import {
  contentPart,
  forumPollMarker,
  standaloneTopicPolls,
  prepareSanitizedForumContent,
  type CompiledForumContentRow
} from '@/domain/forum/topicContentSplit';
import { safeCssColor } from '@/domain/forum/safeCssColor';
import { resolveSafeImageUrl } from '@/domain/forum/safeUrls';
import {
  isTopicAccessNotice,
  requireOpeningContent,
  type TopicRenderableContentRow
} from './model/topicOpeningPresentation';
import { FORUM_TERMINAL_CODE_CLASS, resolvePictureSources } from '@/domain/forum/contentSanitizer';
import {
  FORUM_AUDIO_TAG,
  FORUM_DISCOURSE_POLL_TAG,
  FORUM_LINK_CARD_TAG,
  FORUM_MATH_BLOCK_TAG,
  FORUM_MATH_INLINE_TAG,
  FORUM_NODESEEK_POLL_TAG,
  FORUM_NODESEEK_STARDUST_TAG,
  FORUM_REPLY_REFERENCE_TAG,
  FORUM_SHARE_EMBED_TAG,
  FORUM_TERMINAL_REPORT_TAG,
  FORUM_TERMINAL_TAB_TAG,
  FORUM_VIDEO_STICKER_TAG,
  FORUM_VIDEO_TAG
} from '@/domain/forum/contentTags';
import {
  FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE,
  FORUM_FLOW_AFTER,
  FORUM_FLOW_BEFORE,
  FORUM_INLINE_MEDIA_LINE_TAG,
  FORUM_STICKER_ROW_TAG,
  FORUM_STICKER_TAG,
  INLINE_FORUM_IMAGE_TAG,
  isInlineForumImage,
  markYaohuoFaceImages,
  selectImageOriginalSource
} from '@/domain/forum/forumContentMedia';
import {
  absoluteUrl,
  createClosestElementLookup,
  createForumElementReplacements,
  escapeHtmlAttribute,
  escapeHtmlText,
  htmlElementAttribute,
  htmlElementAttributes,
  parseForumContentHtml,
  setHtmlElementAttribute,
  textContentFromHtml
} from '@/domain/forum/html';
import type { TopicDetail, TopicPoll } from '@/domain/forum/models';

const MAX_CONTENT_LENGTH = 150_000;
export const MAX_SHARE_IMAGE_WIDTH = 1440;
export const MAX_SHARE_IMAGE_HEIGHT = 10_000;
const IMAGE_TAGS = new Set(['img', INLINE_FORUM_IMAGE_TAG, FORUM_STICKER_TAG]);
const MEDIA_LAYOUT_TAGS = new Set([FORUM_STICKER_ROW_TAG, FORUM_INLINE_MEDIA_LINE_TAG]);
const COMMON_ATTRIBUTES = new Set(['style', 'class', FORUM_FLOW_BEFORE, FORUM_FLOW_AFTER]);
const IMAGE_ATTRIBUTES = [
  'src',
  'alt',
  'title',
  'role',
  'referrerpolicy',
  'data-forum-sticker-row',
  FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE
];
const TAG_ATTRIBUTES = new Map([
  ['a', ['href']],
  ['td', ['colspan', 'rowspan']],
  ['th', ['colspan', 'rowspan']],
  ['ol', ['start', 'reversed', 'type']],
  ['li', ['value']]
]);

function assertContentSize(length: number) {
  if (length > MAX_CONTENT_LENGTH) throw new Error('正文过长，无法生成完整分享图片，请分享链接。');
}

function shareImageDimensions(attributes: Record<string, string | undefined>) {
  const width = forumImagePixels(attributes.width);
  const height = forumImagePixels(attributes.height);
  if (width > MAX_SHARE_IMAGE_WIDTH || height > MAX_SHARE_IMAGE_HEIGHT) return undefined;
  return { width: width || undefined, height: height || undefined };
}

function imageHtml(src: string, alt = '', referrerPolicy = '', dimensions?: ReturnType<typeof shareImageDimensions>) {
  return src
    ? `<img src="${escapeHtmlAttribute(src)}" alt="${escapeHtmlAttribute(alt)}" referrerpolicy="${escapeHtmlAttribute(referrerPolicy)}"${dimensions?.width ? ` width="${dimensions.width}"` : ''}${dimensions?.height ? ` height="${dimensions.height}"` : ''}>`
    : '';
}

function linkedNotice(label: string, url: string) {
  return `<p>${escapeHtmlText(label)}${url ? ` · <a href="${escapeHtmlAttribute(url)}">${escapeHtmlText(url)}</a>` : '，请在原站查看'}</p>`;
}

function pollHtml(poll: TopicPoll, showCounts = false) {
  return `<section><p><strong>${escapeHtmlText(poll.title || '投票')}</strong></p><ul>${poll.options
    .map(
      (option) =>
        `<li>${escapeHtmlText(option.label)}${showCounts && Number.isSafeInteger(option.count) ? ` · ${option.count} 票` : ''}</li>`
    )
    .join('')}</ul></section>`;
}

// Direct callers (including offline exports) may only have the original markup.
// A live topic already has the reader's validated content plan, including its paragraph boundaries.
function openingRows(topic: TopicDetail) {
  const reading = topic.preparedContent ? requireOpeningContent(topic).rows : undefined;
  if (reading && !standaloneTopicPolls(topic)) return reading;
  // Yaohuo keeps polls outside its sanitized article. Compile only the
  // separate poll markup, retaining the reader's original article rows.
  const preparedContent = prepareSanitizedForumContent(reading ? '' : topic.contentHtml, {
    baseUrl: topic.url,
    source: topic.source,
    role: 'opening',
    topicId: topic.id,
    afterSanitizeRoot: topic.source === 'yaohuo' ? markYaohuoFaceImages : undefined,
    transformRoot(content) {
      const changes = createForumElementReplacements();
      // Detached HTML can contain markers from either import format with no bound reader rows.
      const included = new Set<TopicPoll>();
      const markers = content.querySelectorAll(`${FORUM_DISCOURSE_POLL_TAG}, ${FORUM_NODESEEK_POLL_TAG}`);
      if (markers.length) {
        const byKey = new Map<string, TopicPoll>();
        for (const poll of topic.polls ?? []) {
          for (const field of ['id', 'name'] as const) {
            const key = field + ':' + poll[field];
            if (poll[field] && !byKey.has(key)) byKey.set(key, poll);
          }
        }
        for (const marker of markers) {
          const field = marker.rawTagName.toLowerCase() === FORUM_NODESEEK_POLL_TAG ? 'id' : 'name';
          const value = htmlElementAttribute(marker, field);
          const poll = value && byKey.get(field + ':' + value);
          if (poll) included.add(poll);
          changes.replace(marker, poll ? pollHtml(poll) : linkedNotice('投票', ''));
        }
      }
      for (const poll of topic.polls ?? []) {
        if (!included.has(poll)) content.insertAdjacentHTML('beforeend', pollHtml(poll, topic.source === 'yaohuo'));
      }
      for (const tab of content.querySelectorAll(FORUM_TERMINAL_TAB_TAG)) {
        if (tab.parentNode?.rawTagName?.toLowerCase() === FORUM_TERMINAL_REPORT_TAG) continue;
        tab.tagName = 'section';
        tab.insertAdjacentHTML(
          'afterbegin',
          '<p><strong>' + escapeHtmlText(htmlElementAttribute(tab, 'title') || '') + '</strong></p>'
        );
      }
      // Keep safe embeds as visible references before the reading sanitizer removes unsupported players.
      for (const frame of content.querySelectorAll('iframe')) {
        changes.replace(
          frame,
          `<${FORUM_SHARE_EMBED_TAG} href="${escapeHtmlAttribute(htmlElementAttribute(frame, 'src') || '')}"></${FORUM_SHARE_EMBED_TAG}>`
        );
      }
      changes.applyAll();
      for (const image of content.querySelectorAll([...IMAGE_TAGS].join(', '))) {
        if (image.rawTagName.toLowerCase() !== 'img') {
          if (!htmlElementAttribute(image, 'alt') && image.textContent) {
            setHtmlElementAttribute(image, 'alt', image.textContent);
          }
          image.set_content('');
        }
        for (const name of ['data-src', 'data-original', 'data-forum-original-src']) {
          const value = absoluteUrl(htmlElementAttribute(image, name), topic.url);
          if (value) setHtmlElementAttribute(image, name, value);
        }
      }
    }
  });
  const additional = requireOpeningContent({
    ...topic,
    preparedContent,
    contentHtml: preparedContent.contentHtml,
    polls: undefined
  }).rows;
  return reading
    ? [...reading, ...additional.map((row) => ({ ...row, keySuffix: 'poll:' + row.keySuffix }))]
    : additional;
}

export type ShareImageSource = {
  readonly uri: string;
  readonly svg: boolean;
  readonly attributes: Record<string, string | undefined>;
};

function staticMarkup(
  markup: string,
  images: ShareImageSource[],
  topic: TopicDetail,
  marker?: ReturnType<typeof forumPollMarker>
) {
  const baseUrl = topic.url;
  const root = parseForumContentHtml(markup);
  const changes = createForumElementReplacements();
  const svgCandidates = root.querySelector('picture') ? resolvePictureSources(root, baseUrl) : undefined;
  const stickerRow = createClosestElementLookup(FORUM_STICKER_ROW_TAG);
  for (const node of root.querySelectorAll('*').reverse()) {
    changes.apply(node);
    const tag = node.rawTagName.toLowerCase();
    const attribute = (name: string) => htmlElementAttribute(node, name) || '';
    if (tag === 'source' && node.parentNode?.rawTagName?.toLowerCase() === 'picture') {
      changes.replace(node, []);
    } else if (tag === FORUM_LINK_CARD_TAG) {
      changes.replace(
        node,
        `<section><p><strong>${escapeHtmlText(attribute('title') || attribute('site'))}</strong></p>` +
          `<p>${escapeHtmlText(attribute('description'))}</p>` +
          imageHtml(attribute('image-src'), attribute('title'), attribute('image-referrerpolicy')) +
          linkedNotice(attribute('site') || '链接', attribute('href')) +
          '</section>'
      );
    } else if (tag === FORUM_VIDEO_STICKER_TAG && attribute('data-fallback-src') && stickerRow(node)) {
      // A sticker has a still frame. Inserting a video notice here would close the surrounding paragraph.
      node.tagName = FORUM_STICKER_TAG;
      setHtmlElementAttribute(node, 'src', attribute('data-fallback-src'));
    } else if (
      tag === FORUM_AUDIO_TAG ||
      tag === FORUM_VIDEO_TAG ||
      tag === FORUM_VIDEO_STICKER_TAG ||
      tag === 'iframe' ||
      tag === FORUM_SHARE_EMBED_TAG
    ) {
      const label =
        tag === FORUM_AUDIO_TAG ? '音频' : tag === 'iframe' || tag === FORUM_SHARE_EMBED_TAG ? '嵌入内容' : '视频';
      changes.replace(
        node,
        imageHtml(
          attribute('poster') || attribute('data-fallback-src'),
          attribute('alt'),
          attribute('referrerpolicy'),
          shareImageDimensions(htmlElementAttributes(node))
        ) +
          linkedNotice(label, tag === FORUM_SHARE_EMBED_TAG ? attribute('href') : attribute('src')) +
          (tag === FORUM_AUDIO_TAG ? node.innerHTML : '')
      );
    } else if (tag === FORUM_DISCOURSE_POLL_TAG || tag === FORUM_NODESEEK_POLL_TAG) {
      // Quotes and headings can retain the reader's marker instead of emitting a separate poll row.
      const index = marker?.tag === tag ? marker.polls?.get(attribute(marker.attribute)) : undefined;
      const poll = index === undefined ? undefined : topic.polls?.[index];
      changes.replace(node, poll ? pollHtml(poll) : linkedNotice('投票', ''));
    } else if (tag === FORUM_MATH_BLOCK_TAG || tag === FORUM_MATH_INLINE_TAG) {
      node.tagName = tag === FORUM_MATH_BLOCK_TAG ? 'pre' : 'code';
    } else if (tag === FORUM_TERMINAL_TAB_TAG) {
      changes.replace(
        node,
        `<section><p><strong>${escapeHtmlText(attribute('title'))}</strong></p>${node.innerHTML}</section>`
      );
    } else if (node.classList.contains(FORUM_TERMINAL_CODE_CLASS)) {
      node.tagName = 'pre';
    } else if (tag === FORUM_REPLY_REFERENCE_TAG) {
      changes.replace(
        node,
        `<span>${escapeHtmlText([attribute('data-mention'), attribute('data-floor')].filter(Boolean).join(' '))}</span>`
      );
    } else if (tag === FORUM_NODESEEK_STARDUST_TAG) {
      changes.replace(
        node,
        `<span>星尘支付${attribute('amount') ? ` · ${escapeHtmlText(attribute('amount'))} 星尘` : ''}，请在原站查看</span>`
      );
    } else if (tag === 'summary') {
      node.tagName = 'p';
    } else if (tag === 'details' || (tag.startsWith('forum-') && !IMAGE_TAGS.has(tag) && !MEDIA_LAYOUT_TAGS.has(tag))) {
      node.tagName = 'div';
    }
  }
  changes.apply(root);
  for (const node of root.querySelectorAll('*')) {
    const tag = node.rawTagName.toLowerCase();
    if (tag === 'font') {
      const color = safeCssColor(htmlElementAttribute(node, 'color') || '');
      const style = htmlElementAttribute(node, 'style');
      if (color) setHtmlElementAttribute(node, 'style', style ? `color: ${color}; ${style}` : `color: ${color}`);
    }
    const imageAttributes = IMAGE_TAGS.has(tag) ? htmlElementAttributes(node) : undefined;
    if (imageAttributes) {
      if (tag === 'img' && isInlineForumImage(imageAttributes)) node.tagName = INLINE_FORUM_IMAGE_TAG;

      if (!imageAttributes.alt && node.textContent) setHtmlElementAttribute(node, 'alt', node.textContent);
      // The text renderer drops empty runs. Keep one object replacement character per inline attachment.
      node.set_content(node.rawTagName === INLINE_FORUM_IMAGE_TAG ? '\uFFFC' : '');
    }
    const allowed = imageAttributes ? IMAGE_ATTRIBUTES : TAG_ATTRIBUTES.get(tag);
    for (const name of Object.keys(node.rawAttributes)) {
      const key = name.toLowerCase();
      if (COMMON_ATTRIBUTES.has(key) || allowed?.includes(key)) continue;
      if (tag === 'font' && key === 'size' && /^(?:[1-7]|[+-]\d+)$/.test(htmlElementAttribute(node, name) || ''))
        continue;
      node.removeAttribute(name);
    }
    if (imageAttributes) {
      const src = selectImageOriginalSource(imageAttributes) || resolveSafeImageUrl(imageAttributes.src, baseUrl);
      if (src) {
        const dimensions = shareImageDimensions(imageAttributes);
        node.setAttribute('data-share-image-index', String(images.length));
        images.push({
          uri: src,
          svg: !!svgCandidates?.get(node)?.some(({ url }) => url === src),
          attributes: {
            ...htmlElementAttributes(node),
            width: dimensions?.width?.toString(),
            height: dimensions?.height?.toString()
          }
        });
      } else
        changes.replace(node, `<span>${escapeHtmlText(htmlElementAttribute(node, 'alt') || '图片地址无效')}</span>`);
    }
  }
  changes.applyAll();
  return root.toString();
}

type ShareRow = Extract<TopicRenderableContentRow, { type: 'richText' | 'table' | 'codeBlock' | 'video' }>;

// A tab bar labels all panels at once. On paper each label belongs immediately above its panel.
function expandedRows(rows: readonly CompiledForumContentRow[]) {
  if (!rows.some((row) => row.type === 'terminalReportHeader' || row.type === 'disclosureHeader')) {
    return rows;
  }
  const expanded: CompiledForumContentRow[] = [];
  let cursor = 0;
  // Header groups precede their panels in source order. Consume each tab's consecutive
  // rows here so nested reports finish their empty tabs before the next outer label.
  function appendRows(tabId?: string, depth = 0) {
    while (cursor < rows.length) {
      const row = rows[cursor];
      if (tabId && row.ancestorFrames[depth]?.semanticId !== tabId) return;
      cursor++;
      if (row.type === 'poll' && row.includedInHeading) continue;
      if (row.type === 'terminalReportHeader') {
        const headers = [row];
        while (cursor < rows.length) {
          const next = rows[cursor];
          if (next.type !== 'terminalReportHeader' || next.semanticId !== row.semanticId) break;
          headers.push(next);
          cursor++;
        }
        for (const header of headers) {
          for (const tab of header.tabs) {
            const frame = {
              kind: 'terminalTab' as const,
              part: 'only' as const,
              semanticId: tab.id,
              tabId: tab.id,
              reportSemanticId: header.semanticId,
              defaultTabId: header.defaultTabId
            };
            expanded.push({
              ...header,
              tabs: [tab],
              keySuffix: tab.id,
              ancestorFrames: [...header.ancestorFrames, frame]
            });
            appendRows(tab.id, header.ancestorFrames.length);
          }
        }
      } else if (row.type === 'disclosureHeader') {
        const frame = {
          part: row.hasBody ? ('first' as const) : ('only' as const),
          semanticId: row.semanticId,
          defaultExpanded: row.defaultExpanded
        };
        expanded.push({
          ...row,
          ancestorFrames: [
            ...row.ancestorFrames,
            row.calloutType
              ? { ...frame, kind: 'callout' as const, calloutType: row.calloutType }
              : { ...frame, kind: 'details' as const }
          ]
        });
      } else expanded.push(row);
    }
  }
  appendRows();
  // An inserted label can open a list item or close it after a trailing empty tab.
  // Only the first and last printed rows of each ancestor own its edges.
  for (const [index, row] of expanded.entries()) {
    if (!row.ancestorFrames.length) continue;
    const ancestorFrames = row.ancestorFrames.map((frame, depth) => {
      const part = contentPart(
        expanded[index - 1]?.ancestorFrames[depth]?.semanticId === frame.semanticId,
        expanded[index + 1]?.ancestorFrames[depth]?.semanticId === frame.semanticId
      );
      return part === frame.part ? frame : { ...frame, part };
    });
    if (ancestorFrames.some((frame, i) => frame !== row.ancestorFrames[i]))
      expanded[index] = { ...row, ancestorFrames };
  }
  return expanded;
}

export function prepareTopicShareContent(topic: TopicDetail) {
  if (topic.isPrivateMessage || topic.postType === 4) throw new Error('私信和悄悄话无法生成分享图片。');
  assertContentSize(topic.contentHtml.length);
  if (isTopicAccessNotice(topic)) throw new Error('当前没有权限读取正文，无法生成分享图片。');
  if (!topic.contentHtml.trim() && !standaloneTopicPolls(topic)) throw new Error('正文尚未加载，无法生成分享图片。');

  const images: ShareImageSource[] = [];
  const rows: ShareRow[] = [];
  const marker = topic.polls && forumPollMarker(topic.source, topic.polls);
  let size = 0;
  let hasText = false;
  for (const row of expandedRows(openingRows(topic))) {
    let printed: ShareRow;
    if (
      row.type === 'codeBlock' ||
      (row.type === 'richText' &&
        row.expandedHtml === undefined &&
        !/<(?:forum-|img\b|picture\b|iframe\b|font\b|details\b|summary\b|table\b)/i.test(row.html))
    ) {
      printed = row;
    } else {
      const markup = rowMarkup(row);
      if (markup == null) throw new Error('正文过于复杂，无法生成完整分享图片，请分享链接。');
      const html = staticMarkup(markup, images, topic, marker);
      printed = 'html' in row ? { ...row, html } : { ...row, type: 'richText', html };
    }
    rows.push(printed);
    size += printed.type === 'codeBlock' ? printed.text.length : printed.html.length;
    assertContentSize(size);
    hasText ||= !!(printed.type === 'codeBlock' ? printed.text.trim() : textContentFromHtml(printed.html));
  }
  if (!images.length && !hasText) throw new Error('正文没有可分享的文字或图片。');
  return { rows, images };
}

// Non-interactive equivalents of controls, galleries and collapsed previews. Keep the row's ancestor frames.
function rowMarkup(row: Exclude<CompiledForumContentRow, { type: 'codeBlock' }>) {
  if (row.expandedHtml === null) return null;
  switch (row.type) {
    case 'richText':
    case 'table':
    case 'video':
      return row.expandedHtml || row.html;
    case 'quote':
      return row.expandedHtml;
    case 'poll':
      return pollHtml(row.poll);
    case 'disclosureHeader':
      return '<strong>' + (row.expandedHtml || row.titleHtml || escapeHtmlText(row.titleLabel)) + '</strong>';
    case 'imageGallery':
      return row.slides.join('');
    case 'terminalReportHeader':
      return row.tabs.map((tab) => '<strong>' + escapeHtmlText(tab.title) + '</strong>').join('');
  }
}

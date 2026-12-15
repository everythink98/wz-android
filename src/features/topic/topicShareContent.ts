import { accessRequirementFromNoticeText } from '@/domain/forum/accessRequirements';
import { FORUM_TERMINAL_CODE_CLASS, sanitizeContentHtmlWithRoot } from '@/domain/forum/contentSanitizer';
import {
  FORUM_AUDIO_TAG,
  FORUM_DISCOURSE_POLL_TAG,
  FORUM_NODESEEK_POLL_TAG,
  FORUM_SHARE_EMBED_TAG,
  FORUM_VIDEO_STICKER_TAG,
  FORUM_VIDEO_TAG
} from '@/domain/forum/contentTags';
import {
  FORUM_INLINE_MEDIA_LINE_TAG,
  FORUM_STICKER_ROW_TAG,
  FORUM_STICKER_TAG,
  INLINE_FORUM_IMAGE_TAG,
  isInlineForumImage,
  knownForumStickerSourceDimensions,
  normalizeForumContentMediaNodes,
  selectImageOriginalSource
} from '@/domain/forum/forumContentMedia';
import {
  absoluteUrl,
  createForumElementReplacements,
  escapeHtmlAttribute,
  escapeHtmlText,
  htmlElementAttribute,
  htmlElementAttributes,
  setHtmlElementAttribute,
  textContentFromHtml
} from '@/domain/forum/html';
import type { TopicDetail, TopicPoll } from '@/domain/forum/models';

const MAX_CONTENT_LENGTH = 150_000;
const IMAGE_TAGS = new Set(['img', INLINE_FORUM_IMAGE_TAG, FORUM_STICKER_TAG]);
const MEDIA_LAYOUT_TAGS = new Set([FORUM_STICKER_ROW_TAG, FORUM_INLINE_MEDIA_LINE_TAG]);

function assertContentSize(html: string) {
  if (html.length > MAX_CONTENT_LENGTH) throw new Error('正文过长，无法生成完整分享图片，请分享链接。');
}

function smallImageDimensions(attributes: Record<string, string | undefined>) {
  const dimension = (value = '') => {
    if (!/^\d+(?:\.\d+)?(?:px)?$/i.test(value.trim())) return undefined;
    const number = Number.parseFloat(value);
    return number > 0 && number <= 256 ? number : undefined;
  };
  const known = knownForumStickerSourceDimensions(attributes);
  const width = dimension(attributes.width) || known?.width;
  const height = dimension(attributes.height) || known?.height;
  return {
    width: width || (!height && isInlineForumImage(attributes) ? 24 : undefined),
    height
  };
}

function imageHtml(src: string, alt = '', referrerPolicy = '', dimensions?: ReturnType<typeof smallImageDimensions>) {
  return src
    ? `<img src="${escapeHtmlAttribute(src)}" alt="${escapeHtmlAttribute(alt)}" referrerpolicy="${escapeHtmlAttribute(referrerPolicy)}"${dimensions?.width ? ` width="${dimensions.width}"` : ''}${dimensions?.height ? ` height="${dimensions.height}"` : ''}>`
    : '';
}

function linkedNotice(label: string, url: string) {
  return `<p>${escapeHtmlText(label)}${url ? ` · <a href="${escapeHtmlAttribute(url)}">${escapeHtmlText(url)}</a>` : '，请在原站查看'}</p>`;
}

function pollHtml(poll: TopicPoll) {
  return `<section><p><strong>${escapeHtmlText(poll.title || '投票')}</strong></p><ul>${poll.options
    .map((option) => `<li>${escapeHtmlText(option.label)}</li>`)
    .join('')}</ul></section>`;
}

export function prepareTopicShareContent(topic: TopicDetail): { html: string; imageCount: number } {
  assertContentSize(topic.contentHtml);
  if (topic.accessRequirement) {
    const text = textContentFromHtml(topic.contentHtml);
    if (!text || accessRequirementFromNoticeText(text)) throw new Error('当前没有权限读取正文，无法生成分享图片。');
  }
  if (!topic.contentHtml.trim()) throw new Error('正文尚未加载，无法生成分享图片。');

  const changes = createForumElementReplacements();
  const { root, svgCandidates } = sanitizeContentHtmlWithRoot(topic.contentHtml, topic.url, (content) => {
    // Keep safe embeds as visible references before the reading sanitizer removes unsupported players.
    for (const frame of content.querySelectorAll('iframe')) {
      changes.replace(
        frame,
        `<${FORUM_SHARE_EMBED_TAG} href="${escapeHtmlAttribute(htmlElementAttribute(frame, 'src') || '')}"></${FORUM_SHARE_EMBED_TAG}>`
      );
    }
    changes.applyAll();
    for (const image of content.querySelectorAll('img, forum-inline-image, forum-sticker')) {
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
    for (const font of content.querySelectorAll('font[color]')) {
      const color = htmlElementAttribute(font, 'color') || '';
      const style = htmlElementAttribute(font, 'style') || '';
      setHtmlElementAttribute(font, 'style', `color: ${color}; ${style}`);
    }
  });
  normalizeForumContentMediaNodes(root);
  const includedPolls = new Set<TopicPoll>();
  const byId = new Map<string, TopicPoll>();
  const byName = new Map<string, TopicPoll>();
  for (const poll of topic.polls ?? []) {
    const { id, name } = poll;
    if (id && !byId.has(id)) byId.set(id, poll);
    if (name && !byName.has(name)) byName.set(name, poll);
  }
  for (const node of root.querySelectorAll('*').reverse()) {
    changes.apply(node);
    const tag = node.rawTagName.toLowerCase();
    const attribute = (name: string) => htmlElementAttribute(node, name) || '';
    if (tag === 'source' && node.parentNode?.rawTagName?.toLowerCase() === 'picture') {
      changes.replace(node, []);
    } else if (tag === 'forum-link-card') {
      changes.replace(
        node,
        `<section><p><strong>${escapeHtmlText(attribute('title') || attribute('site'))}</strong></p>` +
          `<p>${escapeHtmlText(attribute('description'))}</p>` +
          imageHtml(attribute('image-src'), attribute('title'), attribute('image-referrerpolicy')) +
          linkedNotice(attribute('site') || '链接', attribute('href')) +
          '</section>'
      );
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
          smallImageDimensions(htmlElementAttributes(node))
        ) +
          linkedNotice(label, tag === FORUM_SHARE_EMBED_TAG ? attribute('href') : attribute('src')) +
          (tag === FORUM_AUDIO_TAG ? node.innerHTML : '')
      );
    } else if (tag === FORUM_DISCOURSE_POLL_TAG || tag === FORUM_NODESEEK_POLL_TAG) {
      const field = tag === FORUM_NODESEEK_POLL_TAG ? 'id' : 'name';
      const value = attribute(field);
      const poll = value && (field === 'id' ? byId : byName).get(value);
      if (poll) includedPolls.add(poll);
      changes.replace(node, poll ? pollHtml(poll) : linkedNotice('投票', ''));
    } else if (tag === 'forum-math-block' || tag === 'forum-math-inline') {
      node.tagName = tag === 'forum-math-block' ? 'pre' : 'code';
    } else if (tag === 'forum-terminal-tab') {
      changes.replace(
        node,
        `<section><p><strong>${escapeHtmlText(attribute('title'))}</strong></p>${node.innerHTML}</section>`
      );
    } else if (node.classList.contains(FORUM_TERMINAL_CODE_CLASS)) {
      node.tagName = 'pre';
    } else if (tag === 'forum-reply-reference') {
      changes.replace(
        node,
        `<span>${escapeHtmlText([attribute('data-mention'), attribute('data-floor')].filter(Boolean).join(' '))}</span>`
      );
    } else if (tag === 'forum-nodeseek-stardust') {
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
  for (const poll of topic.polls || []) {
    if (!includedPolls.has(poll)) root.insertAdjacentHTML('beforeend', pollHtml(poll));
  }

  let imageCount = 0;
  for (const node of root.querySelectorAll('*')) {
    const tag = node.rawTagName.toLowerCase();
    const isImage = IMAGE_TAGS.has(tag);
    const imageAttributes = isImage ? htmlElementAttributes(node) : undefined;
    const dimensions = imageAttributes ? smallImageDimensions(imageAttributes) : undefined;
    if (imageAttributes) {
      const source = selectImageOriginalSource(imageAttributes);
      if (source) setHtmlElementAttribute(node, 'src', source);
      if (!imageAttributes.alt && node.textContent) setHtmlElementAttribute(node, 'alt', node.textContent);
      node.set_content('');
      if (tag === 'img' && isInlineForumImage(htmlElementAttributes(node))) node.tagName = INLINE_FORUM_IMAGE_TAG;
    }
    const allowedAttributes = [
      'style',
      'class',
      ...(isImage
        ? ['src', 'alt', 'referrerpolicy']
        : tag === 'a'
          ? ['href']
          : tag === 'td' || tag === 'th'
            ? ['colspan', 'rowspan']
            : tag === 'ol'
              ? ['start', 'reversed', 'type']
              : tag === 'li'
                ? ['value']
                : tag === 'font' && /^[1-7]$/.test(htmlElementAttribute(node, 'size') || '')
                  ? ['size']
                  : [])
    ];
    for (const name of Object.keys(node.rawAttributes)) {
      if (!allowedAttributes.includes(name.toLowerCase())) node.removeAttribute(name);
    }
    if (isImage) {
      const src = htmlElementAttribute(node, 'src');
      if (src) {
        node.setAttribute('data-share-image-index', String(imageCount++));
        if (svgCandidates?.get(node)?.some(({ url }) => url === src)) node.setAttribute('data-share-svg', 'true');
        if (dimensions?.width) node.setAttribute('data-share-width', String(dimensions.width));
        if (dimensions?.height) node.setAttribute('data-share-height', String(dimensions.height));
      } else
        changes.replace(node, `<span>${escapeHtmlText(htmlElementAttribute(node, 'alt') || '图片地址无效')}</span>`);
    }
  }
  changes.applyAll();
  const html = root.toString();
  assertContentSize(html);
  if (!imageCount && !textContentFromHtml(html)) throw new Error('正文没有可分享的文字或图片。');
  return { html, imageCount };
}

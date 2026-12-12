import { parseHtml } from '@/domain/forum/html';
import {
  forumImagePreviewDescriptorFromAttributes,
  isForumStickerImage,
  isInlineForumImage,
  ORIGINAL_IMAGE_SOURCE_ATTR,
  selectImageOriginalSource,
  type ForumImagePreviewDescriptor
} from '@/domain/forum/forumContentMedia';
import type { NotificationDetail } from '@/domain/notifications/models';

function resolveImageUrl(value: string | undefined, baseUrl: string | undefined) {
  if (!value) return undefined;
  try {
    return new URL(value, baseUrl).href;
  } catch {
    return value;
  }
}

function resolveImageAttributes(attributes: Record<string, string>, baseUrl: string | undefined) {
  return {
    ...attributes,
    [ORIGINAL_IMAGE_SOURCE_ATTR]: resolveImageUrl(attributes[ORIGINAL_IMAGE_SOURCE_ATTR], baseUrl),
    'data-original': resolveImageUrl(attributes['data-original'], baseUrl),
    'data-src': resolveImageUrl(attributes['data-src'], baseUrl),
    src: resolveImageUrl(attributes.src, baseUrl)
  };
}

export function notificationImageOriginalSource(
  attributes: Record<string, string>,
  lightboxHref: string | undefined,
  baseUrl: string | undefined
) {
  return selectImageOriginalSource(resolveImageAttributes(attributes, baseUrl), resolveImageUrl(lightboxHref, baseUrl));
}

export function notificationImagePreviewDescriptors(detail: NotificationDetail | undefined, baseUrl: string) {
  const descriptors: ForumImagePreviewDescriptor[] = [];
  const collect = (html?: string) => {
    if (!html || !/img|forum-sticker/i.test(html)) return;
    for (const image of parseHtml(html).querySelectorAll('img, forum-sticker')) {
      const attributes = image.attributes;
      if (image.rawTagName !== 'forum-sticker' && !isForumStickerImage(attributes) && isInlineForumImage(attributes))
        continue;
      const descriptor = forumImagePreviewDescriptorFromAttributes(
        resolveImageAttributes(attributes, baseUrl),
        resolveImageUrl(image.closest('a.lightbox')?.getAttribute('href'), baseUrl)
      );
      if (descriptor) descriptors.push(descriptor);
    }
  };
  collect(detail?.contentHtml);
  for (const message of detail?.messages ?? []) collect(message.contentHtml);
  return descriptors;
}

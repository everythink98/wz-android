import { createClosestElementLookup, parseHtml } from '@/domain/forum/html';
import {
  forumImagePreviewDescriptorFromAttributes,
  isForumStickerImage,
  isInlineForumImage,
  ORIGINAL_IMAGE_SOURCE_ATTR,
  selectImageOriginalSource,
  type ForumImagePreviewDescriptor
} from '@/domain/forum/forumContentMedia';
import type { NotificationDetail, NotificationMessage } from '@/domain/notifications/models';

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

function imagesFromHtml(html: string, baseUrl: string) {
  const descriptors: ForumImagePreviewDescriptor[] = [];
  const lightbox = createClosestElementLookup('a.lightbox');
  for (const image of parseHtml(html).querySelectorAll('img, forum-sticker')) {
    const attributes = image.attributes;
    if (image.rawTagName !== 'forum-sticker' && !isForumStickerImage(attributes) && isInlineForumImage(attributes))
      continue;
    const descriptor = forumImagePreviewDescriptorFromAttributes(
      resolveImageAttributes(attributes, baseUrl),
      resolveImageUrl(lightbox(image)?.getAttribute('href'), baseUrl)
    );
    if (descriptor) descriptors.push(descriptor);
  }

  return descriptors;
}

const imageMarkup = /img|forum-sticker/i;

export function createNotificationImagePreviewReader(baseUrl: string) {
  let previous: WeakMap<NotificationMessage, { html: string; images?: ForumImagePreviewDescriptor[] }> | undefined;
  return (detail: NotificationDetail | undefined) => {
    const body = detail?.contentHtml;
    const descriptors = body && imageMarkup.test(body) ? imagesFromHtml(body, baseUrl) : [];
    const messages = detail?.messages ?? [];
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i];
      const html = message.contentHtml;
      if (!html) {
        previous?.delete(message);
        continue;
      }
      previous ??= new WeakMap();
      let entry = previous.get(message);
      if (entry?.html !== html) {
        entry = { html, images: imageMarkup.test(html) ? imagesFromHtml(html, baseUrl) : undefined };
        previous.set(message, entry);
      }
      if (entry?.images) for (const image of entry.images) descriptors.push({ ...image });
    }
    return descriptors;
  };
}

export function notificationImagePreviewDescriptors(detail: NotificationDetail | undefined, baseUrl: string) {
  return createNotificationImagePreviewReader(baseUrl)(detail);
}

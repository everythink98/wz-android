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

export function createNotificationImagePreviewReader(baseUrl: string, exposure: 'copy' | 'readonly' = 'copy') {
  let previous: WeakMap<NotificationMessage, { html: string; images?: ForumImagePreviewDescriptor[] }> | undefined;
  let original: { html: string; images: ForumImagePreviewDescriptor[] } | undefined;
  return (detail: NotificationDetail | undefined) => {
    const body = detail?.contentHtml;
    if (original?.html !== body)
      original = body && imageMarkup.test(body) ? { html: body, images: imagesFromHtml(body, baseUrl) } : undefined;
    const descriptors: ForumImagePreviewDescriptor[] = [];
    const append = (images?: ForumImagePreviewDescriptor[]) => {
      if (images) for (const image of images) descriptors.push(exposure === 'readonly' ? image : { ...image });
    };
    append(original?.images);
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
      append(entry?.images);
    }
    return descriptors;
  };
}

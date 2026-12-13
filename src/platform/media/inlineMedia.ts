import { safeImageScale } from './imageDisplayDimensions';
import {
  INLINE_EMOJI_MAX_SIZE,
  forumImageAttributeValue as attributeValue,
  isBoundedInlineForumImage,
  isForumStickerImage as isForumStickerImageAttributes,
  isInlineForumImage as isInlineForumImageAttributes,
  knownForumStickerSourceDimensions,
  parseForumImageDimension as parseImageDimension
} from '@/domain/forum/forumContentMedia';
import type { ImageDisplaySize } from './imagePreviewCatalog';

const STICKER_ROW_ATTR = 'data-forum-sticker-row';
const INLINE_STICKER_DEFAULT_SIZE = 48;
const INLINE_STICKER_MAX_SIZE = 64;
const STICKER_ROW_DEFAULT_SIZE = 100;
const STICKER_ROW_MAX_SIZE = 160;
const STICKER_ROW_CONTENT_WIDTH_RATIO = 0.55;
const STICKER_DISPLAY_MAX_SIZE = 100;
const INLINE_ATTACHMENT_HORIZONTAL_INSET = 2;
const BOUNDED_INLINE_IMAGE_MAX_SIZE = 100;

export function inlineForumImageDisplaySize(
  attributes: Record<string, string | undefined>,
  scale = 1,
  contentWidth = 0,
  naturalDimensions?: ImageDisplaySize
) {
  const width = parseImageDimension(attributeValue(attributes, 'width'));
  const height = parseImageDimension(attributeValue(attributes, 'height'));
  const isSticker = isForumStickerImageAttributes(attributes);
  const isBounded = !isSticker && isBoundedInlineForumImage(attributes);
  const scalesWithText = isSticker || (!isBounded && isInlineForumImageAttributes(attributes));
  const isStickerRow = scalesWithText && /^true$/i.test(attributeValue(attributes, STICKER_ROW_ATTR));
  const naturalWidth = safeImageDimension(naturalDimensions?.width || 0);
  const naturalHeight = safeImageDimension(naturalDimensions?.height || 0);
  const hasNaturalDimensions = naturalWidth > 0 && naturalHeight > 0;
  const usesNaturalDimensions = !width && !height && hasNaturalDimensions;
  const intrinsic =
    scalesWithText && (!width || !height) && !hasNaturalDimensions
      ? knownForumStickerSourceDimensions(attributes)
      : { width: naturalWidth, height: naturalHeight };
  const stickerSize = isStickerRow ? STICKER_ROW_DEFAULT_SIZE : INLINE_STICKER_DEFAULT_SIZE;
  const fallbackSize = isSticker ? stickerSize : isBounded ? BOUNDED_INLINE_IMAGE_MAX_SIZE : 20;
  let displayWidth = width || intrinsic?.width || height || fallbackSize;
  let displayHeight = height || intrinsic?.height || width || fallbackSize;
  if (intrinsic?.width && intrinsic.height) {
    if (height && !width) displayWidth = (height * intrinsic.width) / intrinsic.height || displayWidth;
    if (width && !height) displayHeight = (width * intrinsic.height) / intrinsic.width || displayHeight;
  }

  function resize(ratio: number) {
    displayWidth *= ratio;
    displayHeight *= ratio;
  }
  function capLongestSide(limit: number) {
    const longest = Math.max(displayWidth, displayHeight);
    if (longest > limit) resize(limit / longest);
  }

  if (scalesWithText) {
    if (!isSticker) capLongestSide(INLINE_EMOJI_MAX_SIZE);
    else if (isStickerRow) capLongestSide(STICKER_ROW_MAX_SIZE);
    else capLongestSide(usesNaturalDimensions ? STICKER_DISPLAY_MAX_SIZE : INLINE_STICKER_MAX_SIZE);
    const longest = Math.max(displayWidth, displayHeight);
    if (longest < 12) resize(12 / Math.max(longest, 1));
    resize(safeImageScale(scale));
    if (usesNaturalDimensions) capLongestSide(STICKER_DISPLAY_MAX_SIZE);
    if (isStickerRow && Number.isFinite(contentWidth) && contentWidth > 0) {
      const rowMaxSize = Math.max(64, contentWidth * STICKER_ROW_CONTENT_WIDTH_RATIO);
      capLongestSide(Math.min(STICKER_DISPLAY_MAX_SIZE, rowMaxSize));
    }
  } else {
    const contentMaxWidth = Number.isFinite(contentWidth) && contentWidth > 4 ? contentWidth - 4 : displayWidth;
    const maxWidth = isBounded ? Math.min(BOUNDED_INLINE_IMAGE_MAX_SIZE, contentMaxWidth) : contentMaxWidth;
    if (displayWidth > maxWidth) resize(maxWidth / displayWidth);
    if (isBounded) capLongestSide(BOUNDED_INLINE_IMAGE_MAX_SIZE);
  }
  return { width: Math.max(1, Math.round(displayWidth)), height: Math.max(1, Math.round(displayHeight)) };
}

export function inlineForumImageAttachmentSize(
  attributes: Record<string, string | undefined>,
  scale = 1,
  contentWidth = 0,
  naturalDimensions?: ImageDisplaySize
) {
  const displaySize = inlineForumImageDisplaySize(attributes, scale, contentWidth, naturalDimensions);
  return {
    height: displaySize.height,
    width: displaySize.width + INLINE_ATTACHMENT_HORIZONTAL_INSET * 2
  };
}

export function inlineForumImageAlignmentStyle(
  attributes: Record<string, string | undefined>,
  scale = 1,
  lineHeight = 0
) {
  if (!isInlineForumImageAttributes(attributes)) return {};
  const safeScale = safeImageScale(scale);
  const displaySize = inlineForumImageDisplaySize(attributes, safeScale);
  const resolvedLineHeight =
    Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : Math.round(16 * safeScale * 1.62);
  const translateY = Math.max(0, Math.round((resolvedLineHeight - displaySize.height) / 2));
  const classNames = (attributes.class || '').split(/\s+/);
  const isAvatar =
    classNames.includes('avatar') ||
    classNames.includes('user-avatar') ||
    /\/user_avatar\//i.test(attributes.src || '');
  return {
    ...(isAvatar ? { marginRight: Math.round(6 * safeScale) } : {}),
    ...(translateY > 0 ? { transform: [{ translateY }] } : {})
  };
}

function safeImageDimension(value: number) {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

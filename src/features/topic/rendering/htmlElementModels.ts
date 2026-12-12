import { HTMLContentModel, HTMLElementModel, defaultHTMLElementModels } from 'react-native-render-html';
import { safeCssColor } from '@/domain/forum/safeCssColor';
import type { ReaderSettings } from '@/domain/reader/readerData';
import { INLINE_FORUM_IMAGE_TAG } from '@/domain/forum/forumContentMedia';
import {
  FORUM_AUDIO_TAG,
  FORUM_LINK_CARD_TAG,
  FORUM_MATH_BLOCK_TAG,
  FORUM_MATH_INLINE_TAG,
  FORUM_VIDEO_STICKER_TAG,
  FORUM_VIDEO_TAG
} from '@/domain/forum/html';
import { FORUM_REPLY_REFERENCE_TAG } from '@/domain/forum/topicContentHtml';
import { FORUM_NODESEEK_STARDUST_TAG as NODESEEK_STARDUST_PLACEHOLDER_TAG } from '@/domain/forum/contentTags';
import { FORUM_STICKER_ELEMENT_MODELS } from '@/ui/content/forumStickerElementModels';
import { lineHeightMultiplier } from '@/ui/theme/tokens';

const LEGACY_FONT_SIZE_FACTORS = [undefined, 0.625, 0.8125, 1, 1.125, 1.5, 2, 3] as const;

function opaqueElement<Tag extends string>(tagName: Tag, contentModel = HTMLContentModel.block) {
  return HTMLElementModel.fromCustomModel({ tagName, contentModel, isOpaque: true });
}

function legacyFontSizeFactor(size: string) {
  if (/^[1-7]$/.test(size)) {
    return LEGACY_FONT_SIZE_FACTORS[Number(size)];
  }
  if (/^[+-]\d+$/.test(size)) {
    const clamped = Math.max(1, Math.min(7, 3 + Number(size)));
    return LEGACY_FONT_SIZE_FACTORS[clamped];
  }
  return undefined;
}

export function createHtmlCustomElementModels(lineHeight: ReaderSettings['lineHeight']) {
  const legacyFontLineHeight = lineHeightMultiplier(lineHeight);
  return {
    details: defaultHTMLElementModels.details.extend({
      contentModel: HTMLContentModel.mixed
    }),
    summary: defaultHTMLElementModels.summary.extend({
      contentModel: HTMLContentModel.mixed
    }),
    font: HTMLElementModel.fromCustomModel({
      tagName: 'font',
      contentModel: HTMLContentModel.textual,
      getMixedUAStyles({ attributes }) {
        const size = attributes.size?.trim() || '';
        const color = attributes.color ? safeCssColor(attributes.color) : undefined;
        const fontSizeFactor = legacyFontSizeFactor(size);
        return {
          ...(color ? { color } : {}),
          ...(fontSizeFactor
            ? {
                fontSize: `${fontSizeFactor}em`,
                // RNRH parses relative line-height at runtime, but its public type only exposes RN's numeric form.
                lineHeight: `${Number((fontSizeFactor * legacyFontLineHeight).toFixed(4))}em` as unknown as number
              }
            : {})
        };
      }
    }),
    [INLINE_FORUM_IMAGE_TAG]: opaqueElement(INLINE_FORUM_IMAGE_TAG, HTMLContentModel.textual),
    ...FORUM_STICKER_ELEMENT_MODELS,
    [FORUM_REPLY_REFERENCE_TAG]: opaqueElement(FORUM_REPLY_REFERENCE_TAG),
    [NODESEEK_STARDUST_PLACEHOLDER_TAG]: opaqueElement(NODESEEK_STARDUST_PLACEHOLDER_TAG),
    [FORUM_LINK_CARD_TAG]: opaqueElement(FORUM_LINK_CARD_TAG),
    [FORUM_MATH_BLOCK_TAG]: opaqueElement(FORUM_MATH_BLOCK_TAG),
    [FORUM_MATH_INLINE_TAG]: opaqueElement(FORUM_MATH_INLINE_TAG, HTMLContentModel.textual),
    [FORUM_AUDIO_TAG]: opaqueElement(FORUM_AUDIO_TAG),
    [FORUM_VIDEO_STICKER_TAG]: opaqueElement(FORUM_VIDEO_STICKER_TAG),
    [FORUM_VIDEO_TAG]: opaqueElement(FORUM_VIDEO_TAG),
    iframe: opaqueElement('iframe')
  };
}

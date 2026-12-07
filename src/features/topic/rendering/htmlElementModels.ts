import { HTMLContentModel, HTMLElementModel, defaultHTMLElementModels } from 'react-native-render-html';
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

const SAFE_CSS_COLOR_PATTERN =
  /^(?:#[0-9a-f]{3,8}|rgba?\(\s*(?:\d{1,3}\s*,\s*){2}\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|hsla?\(\s*\d{1,3}(?:deg)?\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\))$/i;

const SAFE_CSS_COLOR_KEYWORDS = new Set([
  'aliceblue',
  'antiquewhite',
  'aqua',
  'aquamarine',
  'azure',
  'beige',
  'bisque',
  'black',
  'blanchedalmond',
  'blue',
  'blueviolet',
  'brown',
  'burlywood',
  'cadetblue',
  'chartreuse',
  'chocolate',
  'coral',
  'cornflowerblue',
  'cornsilk',
  'crimson',
  'cyan',
  'darkblue',
  'darkcyan',
  'darkgoldenrod',
  'darkgray',
  'darkgreen',
  'darkgrey',
  'darkkhaki',
  'darkmagenta',
  'darkolivegreen',
  'darkorange',
  'darkorchid',
  'darkred',
  'darksalmon',
  'darkseagreen',
  'darkslateblue',
  'darkslategray',
  'darkslategrey',
  'darkturquoise',
  'darkviolet',
  'deeppink',
  'deepskyblue',
  'dimgray',
  'dimgrey',
  'dodgerblue',
  'firebrick',
  'floralwhite',
  'forestgreen',
  'fuchsia',
  'gainsboro',
  'ghostwhite',
  'gold',
  'goldenrod',
  'gray',
  'green',
  'greenyellow',
  'grey',
  'honeydew',
  'hotpink',
  'indianred',
  'indigo',
  'ivory',
  'khaki',
  'lavender',
  'lavenderblush',
  'lawngreen',
  'lemonchiffon',
  'lightblue',
  'lightcoral',
  'lightcyan',
  'lightgoldenrodyellow',
  'lightgray',
  'lightgreen',
  'lightgrey',
  'lightpink',
  'lightsalmon',
  'lightseagreen',
  'lightskyblue',
  'lightslategray',
  'lightslategrey',
  'lightsteelblue',
  'lightyellow',
  'lime',
  'limegreen',
  'linen',
  'magenta',
  'maroon',
  'mediumaquamarine',
  'mediumblue',
  'mediumorchid',
  'mediumpurple',
  'mediumseagreen',
  'mediumslateblue',
  'mediumspringgreen',
  'mediumturquoise',
  'mediumvioletred',
  'midnightblue',
  'mintcream',
  'mistyrose',
  'moccasin',
  'navajowhite',
  'navy',
  'oldlace',
  'olive',
  'olivedrab',
  'orange',
  'orangered',
  'orchid',
  'palegoldenrod',
  'palegreen',
  'paleturquoise',
  'palevioletred',
  'papayawhip',
  'peachpuff',
  'peru',
  'pink',
  'plum',
  'powderblue',
  'purple',
  'rebeccapurple',
  'red',
  'rosybrown',
  'royalblue',
  'saddlebrown',
  'salmon',
  'sandybrown',
  'seagreen',
  'seashell',
  'sienna',
  'silver',
  'skyblue',
  'slateblue',
  'slategray',
  'slategrey',
  'snow',
  'springgreen',
  'steelblue',
  'tan',
  'teal',
  'thistle',
  'tomato',
  'transparent',
  'turquoise',
  'violet',
  'wheat',
  'white',
  'whitesmoke',
  'yellow',
  'yellowgreen'
]);

function safeCssColor(value: string) {
  const clean = value.replace(/\s*!important\s*$/i, '').trim();
  return SAFE_CSS_COLOR_PATTERN.test(clean) || SAFE_CSS_COLOR_KEYWORDS.has(clean.toLowerCase()) ? clean : undefined;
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
    [INLINE_FORUM_IMAGE_TAG]: HTMLElementModel.fromCustomModel({
      tagName: INLINE_FORUM_IMAGE_TAG,
      contentModel: HTMLContentModel.textual,
      isOpaque: true
    }),
    ...FORUM_STICKER_ELEMENT_MODELS,
    [FORUM_REPLY_REFERENCE_TAG]: HTMLElementModel.fromCustomModel({
      tagName: FORUM_REPLY_REFERENCE_TAG,
      contentModel: HTMLContentModel.block,
      isOpaque: true
    }),
    [NODESEEK_STARDUST_PLACEHOLDER_TAG]: HTMLElementModel.fromCustomModel({
      tagName: NODESEEK_STARDUST_PLACEHOLDER_TAG,
      contentModel: HTMLContentModel.block,
      isOpaque: true
    }),
    [FORUM_LINK_CARD_TAG]: HTMLElementModel.fromCustomModel({
      tagName: FORUM_LINK_CARD_TAG,
      contentModel: HTMLContentModel.block,
      isOpaque: true
    }),
    [FORUM_MATH_BLOCK_TAG]: HTMLElementModel.fromCustomModel({
      tagName: FORUM_MATH_BLOCK_TAG,
      contentModel: HTMLContentModel.block,
      isOpaque: true
    }),
    [FORUM_MATH_INLINE_TAG]: HTMLElementModel.fromCustomModel({
      tagName: FORUM_MATH_INLINE_TAG,
      contentModel: HTMLContentModel.textual,
      isOpaque: true
    }),
    [FORUM_AUDIO_TAG]: HTMLElementModel.fromCustomModel({
      tagName: FORUM_AUDIO_TAG,
      contentModel: HTMLContentModel.block,
      isOpaque: true
    }),
    [FORUM_VIDEO_STICKER_TAG]: HTMLElementModel.fromCustomModel({
      tagName: FORUM_VIDEO_STICKER_TAG,
      contentModel: HTMLContentModel.block,
      isOpaque: true
    }),
    [FORUM_VIDEO_TAG]: HTMLElementModel.fromCustomModel({
      tagName: FORUM_VIDEO_TAG,
      contentModel: HTMLContentModel.block,
      isOpaque: true
    }),
    iframe: HTMLElementModel.fromCustomModel({
      tagName: 'iframe',
      contentModel: HTMLContentModel.block,
      isOpaque: true
    })
  };
}

import type { HtmlRenderersProps } from './types';
import { wrappedRow } from '@/ui/theme/layout';
import { StyleSheet } from 'react-native';
import {
  createReaderFontSizer,
  fontFamilyValue,
  lineHeightMultiplier,
  readerLinkColor,
  type ReaderTheme,
  type ReadingTypography
} from '@/ui/theme/tokens';
import type { ForumContentPart } from '@/domain/forum/topicContentSplit';

export function contentBoundaryForContinuation(continuation: ForumContentPart) {
  return {
    trimLeading: continuation === 'middle' || continuation === 'last',
    trimTrailing: continuation === 'first' || continuation === 'middle'
  };
}

export function createHtmlRendererStyles(settings: ReadingTypography, theme: ReaderTheme) {
  const linkColor = readerLinkColor(theme);
  const fontFamily = fontFamilyValue(settings.fontFamily);
  const scale = createReaderFontSizer(settings);
  const text = (color: string, size: number, lineHeight: number, fontWeight?: '600') => ({
    color,
    fontFamily,
    fontSize: scale(size),
    lineHeight: scale(lineHeight),
    ...(fontWeight ? { fontWeight } : {})
  });
  const refText = (color: string, size: number, fontWeight?: '600') => ({
    ...text(color, size, 18, fontWeight),
    includeFontPadding: false,
    textAlignVertical: 'center' as const
  });
  const htmlReplyReferenceLabel = refText(theme.muted, 12);
  return StyleSheet.create({
    htmlMentionLink: text(linkColor, 15, 24, '600'),
    htmlFloorLink: text(linkColor, 13, 22, '600'),
    htmlReplyReferenceRow: { ...wrappedRow(5), alignSelf: 'stretch', marginBottom: 4, marginTop: -1 },
    htmlReplyReferenceLabel,
    htmlReplyReferenceMentionText: refText(linkColor, 13, '600'),
    htmlReplyReferenceSeparator: htmlReplyReferenceLabel,
    htmlReplyReferenceFloorText: refText(theme.muted, 12, '600'),
    inlineForumImageText: text(theme.ink, 16, 20),
    inlineForumImage: { width: scale(104), height: scale(82), marginHorizontal: 2, resizeMode: 'contain' }
  });
}

export function topicBodyRendererProps(
  settings: ReadingTypography,
  ink: string,
  onPress: NonNullable<HtmlRenderersProps['a']>['onPress']
): HtmlRenderersProps {
  const marker = {
    enableDynamicMarkerBoxWidth: true,
    markerBoxStyle: { paddingRight: Math.round(6 * settings.fontScale) },
    markerTextStyle: {
      color: ink,
      fontFamily: fontFamilyValue(settings.fontFamily),
      fontSize: Math.round(16 * settings.fontScale),
      lineHeight: Math.round(16 * settings.fontScale * lineHeightMultiplier(settings.lineHeight))
    }
  };
  return { a: { onPress }, img: { enableExperimentalPercentWidth: true }, ol: marker, ul: marker };
}

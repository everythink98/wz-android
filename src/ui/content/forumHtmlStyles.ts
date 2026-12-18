import { bottomDivider, centeredRow, outlinedSurface } from '@/ui/theme/layout';
import { StyleSheet } from 'react-native';
import { useMemo, type ComponentProps } from 'react';
import type RenderHTML from 'react-native-render-html';
import {
  alphaColor,
  createReaderFontSizer,
  fontFamilyValue,
  lineHeightMultiplier,
  READER_APP_FONT_FAMILY,
  readerLinkColor,
  readerRadii,
  type ReaderTheme,
  type ReadingTypography
} from '@/ui/theme/tokens';
import { DISCOURSE_CALLOUT_TITLE_CLASS, DISCOURSE_CALLOUT_TONE_CLASS_PREFIX } from '@/domain/forum/callouts';
import { isLocalReaderFontFamily } from '@/domain/reader/readerFonts';
import type { ForumProseTag } from '@/domain/forum/topicContentSplit';

type HtmlProps = ComponentProps<typeof RenderHTML>;
type HtmlAllowedStyles = NonNullable<HtmlProps['allowedStyles']>;
type HtmlBaseStyle = NonNullable<HtmlProps['baseStyle']>;
type HtmlClassesStyles = NonNullable<HtmlProps['classesStyles']>;
type HtmlIgnoredStyles = NonNullable<HtmlProps['ignoredStyles']>;
type HtmlTagsStyles = NonNullable<HtmlProps['tagsStyles']>;

export const HTML_ALLOWED_INLINE_STYLES: HtmlAllowedStyles = [
  'color',
  'fontWeight',
  'fontStyle',
  'textAlign',
  'textDecorationLine'
];
const HTML_REPLY_CONTENT_CLASS = 'forum-reply-content';
export const FORUM_IMAGE_SPACING = { marginTop: 6, marginBottom: 8 } as const;
export const FORUM_PROSE_SPACING = {
  p: { marginTop: 0, marginBottom: 18 },
  h1: { marginTop: 20, marginBottom: 8 },
  h2: { marginTop: 16, marginBottom: 8 },
  h3: { marginTop: 14, marginBottom: 8 },
  h4: { marginTop: 16, marginBottom: 8 },
  h5: { marginTop: 12, marginBottom: 6 },
  h6: { marginTop: 14, marginBottom: 6 },
  hr: { marginTop: 8, marginBottom: 8 }
} satisfies Record<ForumProseTag, { marginTop: number; marginBottom: number }>;
const FORUM_HTML_FONTS = {
  systemFonts: [READER_APP_FONT_FAMILY, 'sans-serif', 'serif', 'monospace'],
  fallbackFonts: { 'sans-serif': 'sans-serif', serif: 'serif', monospace: 'monospace' }
} satisfies Pick<HtmlProps, 'systemFonts' | 'fallbackFonts'>;

export function useForumHtmlFonts(family: ReadingTypography['fontFamily']) {
  return useMemo(
    () =>
      isLocalReaderFontFamily(family)
        ? { ...FORUM_HTML_FONTS, systemFonts: [...FORUM_HTML_FONTS.systemFonts, family] }
        : FORUM_HTML_FONTS,
    [family]
  );
}

export function buildHtmlRenderingStyles({
  enableDiscourseCallouts = false,
  settings,
  theme
}: {
  enableDiscourseCallouts?: boolean;
  settings: ReadingTypography;
  theme: ReaderTheme;
}) {
  const scale = createReaderFontSizer(settings);
  const lineHeight = lineHeightMultiplier(settings.lineHeight);
  const paragraphSize = (points: number) => {
    const fontSize = scale(points);
    return { fontSize, lineHeight: Math.round(fontSize * lineHeight) };
  };
  const base = paragraphSize(16);
  const relativeSize = (factor: number) => ({
    fontSize: Math.round(base.fontSize * factor),
    lineHeight: Math.round(base.lineHeight * factor)
  });
  const linkColor = readerLinkColor(theme);
  const htmlBaseStyle: HtmlBaseStyle = { color: theme.ink, fontFamily: fontFamilyValue(settings.fontFamily), ...base };
  const heading = (tag: ForumProseTag, size: number, height: number, fontWeight: '600' | '700') => ({
    fontSize: scale(size),
    lineHeight: scale(height),
    fontWeight,
    ...FORUM_PROSE_SPACING[tag]
  });
  const bold = { fontWeight: '700' } as const;
  const strike = { textDecorationLine: 'line-through' } as const;
  const list = { marginBottom: 10, marginTop: 6, paddingLeft: scale(28) };
  const panel = outlinedSurface(theme, 'content', 'surface2');
  const monospace = {
    backgroundColor: theme.surface2,
    borderRadius: readerRadii.badge,
    fontFamily: 'monospace',
    paddingVertical: 1
  };
  const cell = {
    borderColor: theme.line,
    borderBottomWidth: 1,
    borderRightWidth: 1,
    color: theme.ink,
    flexShrink: 0,
    paddingHorizontal: 10,
    paddingVertical: 8
  };
  const attachmentMeta = { color: theme.muted, fontSize: scale(12) };
  const mentionStyle = {
    alignSelf: 'flex-start' as const,
    backgroundColor: alphaColor(linkColor, theme.dark ? 0.2 : 0.12),
    borderColor: alphaColor(linkColor, theme.dark ? 0.38 : 0.26),
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    color: linkColor,
    fontWeight: '700' as const,
    paddingHorizontal: 5,
    paddingVertical: 1,
    textDecorationLine: 'none' as const
  };
  const htmlTagsStyles: HtmlTagsStyles = {
    body: { backgroundColor: 'transparent' },
    p: FORUM_PROSE_SPACING.p,
    h1: heading('h1', 24, 32, '700'),
    h2: heading('h2', 20, 28, '700'),
    h3: heading('h3', 18, 26, '600'),
    h4: heading('h4', 16, 24, '600'),
    h5: heading('h5', 15, 22, '600'),
    h6: heading('h6', 14, 21, '600'),
    strong: bold,
    hr: { ...bottomDivider(theme), ...FORUM_PROSE_SPACING.hr },
    a: { color: linkColor },
    img: { borderRadius: readerRadii.content, ...FORUM_IMAGE_SPACING },
    li: { marginBottom: 2 },
    ul: list,
    ol: list,
    blockquote: {
      backgroundColor: 'transparent',
      borderLeftColor: theme.lineStrong,
      borderLeftWidth: 2,
      marginBottom: 10,
      marginTop: 10,
      paddingBottom: 2,
      paddingLeft: 12,
      paddingRight: 4,
      paddingTop: 2
    },
    pre: { ...panel, marginBottom: 10, marginTop: 10, padding: 12 },
    code: { ...monospace, fontSize: scale(14), paddingHorizontal: 4 },
    kbd: { ...monospace, borderBottomWidth: 2, borderColor: theme.lineStrong, borderWidth: 1, paddingHorizontal: 5 },
    mark: {
      backgroundColor: alphaColor(theme.warning, theme.dark ? 0.24 : 0.16),
      color: theme.ink
    },
    ins: {
      backgroundColor: alphaColor(theme.success, theme.dark ? 0.2 : 0.12),
      color: theme.ink,
      textDecorationLine: 'underline'
    },
    del: {
      backgroundColor: alphaColor(theme.danger, theme.dark ? 0.2 : 0.1),
      color: theme.ink,
      textDecorationLine: 'line-through'
    },
    s: strike,
    big: relativeSize(1.5),
    small: relativeSize(0.75),
    table: { backgroundColor: 'transparent' },
    tr: { flexDirection: 'row', flexWrap: 'nowrap' },
    th: { ...cell, backgroundColor: theme.surface2, fontWeight: '600' },
    td: { ...cell, backgroundColor: theme.surface }
  };
  const htmlClassesStyles: HtmlClassesStyles = {
    [HTML_REPLY_CONTENT_CLASS]: paragraphSize(15),
    'bbcode-b': bold,
    'bbcode-i': { fontStyle: 'italic' },
    'bbcode-u': { textDecorationLine: 'underline' },
    'bbcode-s': strike,
    'forum-user-mention': mentionStyle,
    'mention-group': mentionStyle,
    'forum-attachment': { ...panel, marginBottom: 12, marginTop: 8, paddingHorizontal: 12, paddingVertical: 12 },
    'forum-attachment-item': { marginTop: 8 },
    'forum-attachment-meta': { ...attachmentMeta, lineHeight: scale(18) },
    'forum-attachment-title': { color: theme.ink, fontSize: scale(14), fontWeight: '700', lineHeight: scale(21) },
    'forum-attachment-actions': { ...centeredRow, flexWrap: 'wrap', marginTop: 8 },
    'forum-attachment-action': { color: linkColor, fontWeight: '700', marginRight: 8 },
    'forum-attachment-count': attachmentMeta,
    'forum-attachment-note': { ...attachmentMeta, marginTop: 4 },
    ...(enableDiscourseCallouts
      ? {
          [DISCOURSE_CALLOUT_TITLE_CLASS]: bold,
          [`${DISCOURSE_CALLOUT_TONE_CLASS_PREFIX}primary`]: { color: theme.primary },
          [`${DISCOURSE_CALLOUT_TONE_CLASS_PREFIX}success`]: { color: theme.success },
          [`${DISCOURSE_CALLOUT_TONE_CLASS_PREFIX}warning`]: { color: theme.warning },
          [`${DISCOURSE_CALLOUT_TONE_CLASS_PREFIX}danger`]: { color: theme.danger },
          [`${DISCOURSE_CALLOUT_TONE_CLASS_PREFIX}muted`]: { color: theme.muted }
        }
      : {})
  };
  const htmlIgnoredStyles: HtmlIgnoredStyles = [
    'backgroundColor',
    'borderTopColor',
    'borderRightColor',
    'borderBottomColor',
    'borderLeftColor',
    'outlineColor',
    'textDecorationColor'
  ];
  return {
    htmlBaseStyle,
    htmlClassesStyles,
    htmlIgnoredStyles,
    htmlTagsStyles
  };
}

import { StyleSheet } from 'react-native';
import { bodyColumn, bottomDivider, flexBody, row, screenSurface, topDivider, wrappedRow } from '@/ui/theme/layout';
import {
  contentWidthValue,
  createUiTypography,
  readerRadii,
  type ReaderStyleSettings,
  type ReaderTheme
} from '@/ui/theme/tokens';

export function createProductStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const column = { width: '100%', alignSelf: 'center', maxWidth: contentWidthValue(settings.contentWidth) } as const;
  return StyleSheet.create({
    screen: screenSurface(theme),
    hero: { width: '100%', aspectRatio: 1.65, maxHeight: 350, marginTop: 6, borderRadius: readerRadii.surface },
    preview: { flex: 1, backgroundColor: theme.surface },
    inset: { ...column, paddingHorizontal: 18 },
    section: { ...bottomDivider(theme), gap: 8, paddingVertical: 16 },
    conditions: { ...wrappedRow(12), rowGap: 3 },
    fulfillment: { ...wrappedRow(14), rowGap: 4, marginTop: 4 },
    method: row(5),
    enter: row(2),
    danger: ui.weightedText('600', theme.danger, 13, 20),
    pressed: { backgroundColor: theme.mist },
    heading: ui.weightedText('600', theme.ink, 18, 26),
    title: ui.weightedText('600', theme.ink, 20, 28),
    price: { ...ui.numericText(theme.accent, 29, 36, '700'), maxWidth: '100%' },
    currency: ui.weightedText('600', theme.accent, 14),
    original: { ...ui.numericText(theme.muted, 14, 20), textDecorationLine: 'line-through' },
    caption: ui.text(theme.muted, 13, 20),
    body: ui.text(theme.ink, 15, 24),
    link: ui.text(theme.accent, 15, 24),
    strong: ui.weightedText('600', theme.ink, 15, 24),
    badge: ui.weightedText('600', theme.accent, 13, 20),
    rating: ui.numericText(theme.accent, 16, 22, '600'),
    seller: { ...row(12), ...bottomDivider(theme), paddingVertical: 15 },
    label: bodyColumn(3),
    avatar: { width: 42, height: 42, borderRadius: 21 },
    line: wrappedRow(8, 'space-between'),
    tags: wrappedRow(10),
    prices: { ...wrappedRow(8), alignItems: 'baseline', maxWidth: '100%' },
    content: { gap: 7, paddingVertical: 6 },
    code: {
      ...ui.text(theme.ink, 14, 21),
      backgroundColor: theme.surface2,
      padding: 9,
      borderRadius: readerRadii.control
    },
    reply: {
      paddingHorizontal: 12,
      paddingVertical: 4,
      backgroundColor: theme.surface2,
      borderRadius: readerRadii.content
    },
    comment: { gap: 8, paddingVertical: 14 },
    rule: { ...topDivider(theme) },
    actionRow: {
      ...column,
      ...topDivider(theme),
      ...wrappedRow(10),
      paddingHorizontal: 16,
      paddingVertical: 10,
      backgroundColor: theme.surface
    },
    flex: flexBody,
    primary: { flexGrow: 1, maxWidth: '100%', minHeight: 48, justifyContent: 'center' },
    bottom: { height: 16 }
  });
}

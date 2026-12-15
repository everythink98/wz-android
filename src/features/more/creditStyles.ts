import { StyleSheet } from 'react-native';
import { bottomDivider, screenSurface, topDivider, wrappedRow } from '@/ui/theme/layout';
import { type ReaderStyleSettings, type ReaderTheme, createUiTypography } from '@/ui/theme/tokens';

function creditListStyles(theme: ReaderTheme) {
  return {
    list: screenSurface(theme),
    content: { paddingHorizontal: 20, paddingBottom: 16 },
    income: { color: theme.primary },
    footer: { alignItems: 'center', paddingVertical: 20 }
  } as const;
}

export function createLinuxDoCreditScreenStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    ...creditListStyles(theme),
    header: { gap: 6, paddingTop: 16, paddingBottom: 12 },
    title: ui.weightedText('600', theme.ink, 14, 21),
    balance: ui.numericText(theme.ink, 28, undefined, '600'),
    text: { ...ui.text(theme.ink, 14, 21), flexGrow: 1, flexShrink: 1, flexBasis: '50%' },
    amount: { ...ui.numericText(theme.ink, 16, undefined, '600'), maxWidth: '100%', marginLeft: 'auto' },
    meta: ui.text(theme.muted, 12, 18),
    error: ui.text(theme.danger, 13, 20),
    entry: { gap: 4, paddingVertical: 12, ...topDivider(theme) },
    row: {
      flexDirection: 'row',
      alignItems: 'baseline',
      justifyContent: 'space-between',
      flexWrap: 'wrap',
      columnGap: 12,
      rowGap: 4
    },
    description: { flexGrow: 1, flexShrink: 1, flexBasis: '50%' },
    status: { textAlign: 'right', marginLeft: 'auto' },
    actions: { alignItems: 'flex-start' },
    recordsTitle: { paddingTop: 18 }
  });
}

export function createNodeSeekCreditsScreenStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    ...creditListStyles(theme),
    header: { gap: 12, paddingVertical: 20, ...bottomDivider(theme) },
    title: ui.weightedText('600', theme.ink, 14),
    summarySlot: { minHeight: ui.size(40), justifyContent: 'center' },
    total: ui.numericText(theme.ink, 32, 40, '700'),
    value: ui.numericText(theme.ink, 16, undefined, '600'),
    text: { ...ui.text(theme.ink, 14, 21), flexShrink: 1 },
    meta: ui.numericText(theme.muted, 12, 18),
    error: ui.text(theme.danger, 13, 19),
    day: { gap: 4, paddingTop: 24, paddingBottom: 8 },
    entry: { gap: 6, paddingVertical: 14, ...bottomDivider(theme) },
    row: wrappedRow(12, 'space-between'),
    breakdown: { flexDirection: 'row', gap: 24, flexWrap: 'wrap' },
    expense: { color: theme.danger }
  });
}

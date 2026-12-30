import { StyleSheet } from 'react-native';
import {
  actionTarget,
  avatarFrame,
  bodyColumn,
  bottomDivider,
  centered,
  flexBody,
  row,
  screenSurface,
  wrappedRow
} from '@/ui/theme/layout';
import { contentWidthValue, createUiTypography, type ReaderStyleSettings, type ReaderTheme } from '@/ui/theme/tokens';

export function createPersonalStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const column = { width: '100%', alignSelf: 'center', maxWidth: contentWidthValue(settings.contentWidth) } as const;
  return StyleSheet.create({
    screen: screenSurface(theme),
    content: { ...column, paddingBottom: 24 },
    empty: { ...centered, paddingVertical: 52, paddingHorizontal: 20, gap: 14 },
    emptyIcon: { ...avatarFrame(56), ...centered, backgroundColor: theme.mist },
    emptyLabel: { ...ui.text(theme.muted, 15, 22), textAlign: 'center' },
    tabs: { ...column, paddingHorizontal: 12, ...bottomDivider(theme) },
    account: {
      ...wrappedRow(12, 'space-between'),
      ...bottomDivider(theme),
      paddingHorizontal: 18,
      paddingVertical: 22
    },
    identity: { ...row(12), flexGrow: 1, flexShrink: 1, flexBasis: 180 },
    avatar: { ...avatarFrame(46), ...centered, backgroundColor: theme.mist },
    initial: ui.weightedText('600', theme.accent, 20, 26),
    accountName: ui.weightedText('600', theme.ink, 18),
    accountCaption: ui.text(theme.muted, 13),
    identityText: bodyColumn(4),
    menuRow: { ...row(16), minHeight: 62, paddingHorizontal: 20 },
    menuContent: { ...flexBody, ...row(10), ...bottomDivider(theme), minHeight: 62, paddingVertical: 12 },
    menuLabel: { ...flexBody, ...ui.text(theme.ink, 16) },
    item: { ...bottomDivider(theme), paddingHorizontal: 16, paddingVertical: 16, gap: 8 },
    detail: { ...column, gap: 14, padding: 20 },
    title: ui.weightedText('600', theme.ink, 16, 23),
    headerTitle: ui.weightedText('600', theme.ink, 20),
    body: ui.text(theme.ink, 14, 22),
    caption: { ...ui.text(theme.muted, 13, 19), maxWidth: '100%' },
    secondary: { color: theme.muted },
    emphasis: ui.weightedText('600', theme.accent, 13),
    offer: { ...ui.numericText(theme.accent, 22, 30, '600'), maxWidth: '100%' },
    meta: wrappedRow(8, 'space-between'),
    heading: wrappedRow(6),
    agreement: { ...actionTarget, ...row(8), paddingHorizontal: 8 },
    actions: wrappedRow(10, 'flex-end'),
    action: { ...actionTarget, maxWidth: '100%' },
    termsPressed: { backgroundColor: theme.mist },
    rules: { gap: 6 },
    detailActions: { gap: 10, paddingTop: 8 }
  });
}

import { StyleSheet } from 'react-native';
import {
  absoluteTop,
  actionTarget,
  bodyColumn,
  bottomDivider,
  centeredRow,
  centeredTarget,
  fillSpace,
  row,
  screenSurface,
  wrappedRow
} from '@/ui/theme/layout';
import { inlineErrorStyles } from '@/ui/theme/noticeStyles';
import {
  createReaderTypography,
  createUiTypography,
  type ReaderStyleSettings,
  type ReaderTheme,
  topicListSpacing
} from '@/ui/theme/tokens';

export function createUserStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const reading = createReaderTypography(settings);
  const densityPadding = topicListSpacing[settings.listDensity].padding;
  const ui = createUiTypography(settings);
  const hairlineBottom = bottomDivider(theme);
  return StyleSheet.create({
    actions: { ...wrappedRow(8, 'center'), padding: 16 },
    articleTitle: reading.weightedText('700', theme.ink, 20, 28),
    cardTitle: { ...reading.weightedText('500', theme.ink, 16, 23), letterSpacing: 0 },
    content: fillSpace,
    ...inlineErrorStyles(theme, ui),
    excerpt: reading.text(theme.muted, 12, 18),
    meta: ui.text(theme.muted, 12, 18),
    bioSection: { gap: 4 },
    bioTextContainer: { minWidth: 0, position: 'relative' },
    bio: reading.text(theme.ink, 14, 21),
    bioMeasure: { ...absoluteTop, opacity: 0 },
    bioToggle: { alignSelf: 'flex-start', ...row(3, 'center'), minHeight: 36, paddingVertical: 4 },
    bioToggleText: ui.weightedText('600', theme.accent, 12),
    profileActions: { ...wrappedRow(8), marginLeft: 'auto' },
    profileFooter: wrappedRow(12, 'space-between'),
    followTouchSlot: { ...actionTarget, minWidth: 48 },
    profileIdentityRow: { ...wrappedRow(12), minHeight: 48 },
    activityTabs: { ...hairlineBottom, ...row(24), paddingHorizontal: 16, backgroundColor: theme.surface },
    activityTab: { ...centeredTarget, paddingVertical: 12, borderBottomWidth: 2, borderBottomColor: 'transparent' },
    toolbarAction: centeredTarget,
    activityTabSelected: { borderBottomColor: theme.primary },
    activityTabText: ui.weightedText('500', theme.muted, 14),
    activityTabTextSelected: { color: theme.ink, fontWeight: '700' },
    emptyActivity: { alignItems: 'center', paddingHorizontal: 16 },
    screen: screenSurface(theme),
    replyMeta: reading.numericText(theme.muted, 12, 17),
    topicAuthorMeta: bodyColumn(2),
    topicAuthorRow: { flexBasis: 180, minWidth: 180, flexGrow: 1, flexShrink: 1, ...row(12) },
    topicCardPressable: { gap: 5, paddingHorizontal: 16, paddingTop: densityPadding + 2, paddingBottom: 14 },
    topicRowShell: { ...hairlineBottom, position: 'relative', overflow: 'hidden', width: '100%' },
    topicRowSurface: { backgroundColor: theme.surface },
    userContentInner: { paddingBottom: 96 },
    userProfileHeader: { gap: 12, padding: 16, paddingBottom: 12, backgroundColor: theme.surface },
    profileStatRail: { ...centeredRow, flexWrap: 'wrap', columnGap: 24, rowGap: 8 },
    profileStat: { maxWidth: '100%', alignItems: 'baseline', flexDirection: 'row', flexWrap: 'wrap', gap: 4 },
    profileStatLabel: ui.weightedText('400', theme.muted, 12, 18),
    profileStatValue: { flexShrink: 1, ...ui.numericText(theme.ink, 16, 22, '700') }
  });
}

export type UserStyles = ReturnType<typeof createUserStyles>;

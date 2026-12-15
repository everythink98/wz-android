import { StyleSheet } from 'react-native';
import {
  actionTarget,
  bodyColumn,
  bottomDivider,
  centered,
  centeredSquare,
  flexBody,
  row,
  topDivider,
  transparentBackground,
  wrappedRow
} from '@/ui/theme/layout';
import {
  alphaColor,
  createUiTypography,
  readerRadii,
  type ReaderStyleSettings,
  type ReaderTheme,
  tabularNumbers,
  textSizeStyle
} from '@/ui/theme/tokens';

export function createMoreAccountStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const accent = theme.accent;
  const levelRiskSafe = theme.dark ? '#78D69C' : '#2F7D4C';
  const hairlineBottom = bottomDivider(theme);
  const spacedRow = {
    alignItems: 'center' as const,
    flexDirection: 'row' as const,
    justifyContent: 'space-between' as const,
    gap: 10
  };
  const vetoCardTone = (color: string) => ({
    backgroundColor: alphaColor(color, theme.dark ? 0.12 : 0.06),
    borderColor: alphaColor(color, theme.dark ? 0.32 : 0.2)
  });
  return StyleSheet.create({
    levelSummary: { ...hairlineBottom, gap: 4, paddingBottom: 6 },
    levelSummaryHeader: spacedRow,
    levelRefreshSlot: centeredSquare(48),
    levelTitle: { ...ui.weightedText('600', theme.ink, 18, 24), letterSpacing: 0 },
    levelMetaRow: { ...flexBody, ...wrappedRow(7) },
    levelBadge: {
      overflow: 'hidden',
      ...ui.weightedText('700', accent, 11, 16),
      backgroundColor: theme.surface,
      borderColor: alphaColor(theme.primary, theme.dark ? 0.22 : 0.16),
      borderRadius: readerRadii.badge,
      borderWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 8,
      paddingVertical: 2
    },
    levelTabRail: row(22),
    levelTab: { ...actionTarget, borderBottomColor: 'transparent', borderBottomWidth: 2, paddingHorizontal: 1 },
    levelTabActive: { borderBottomColor: theme.primary },
    levelTabText: ui.weightedText('500', theme.muted, 13, 18),
    levelTabTextActive: { color: accent, fontWeight: '600' },
    levelRequirementList: { gap: 10 },
    levelRequirementRow: { gap: 7 },
    levelRequirementHeader: spacedRow,
    levelRequirementLabel: { flex: 1, ...ui.weightedText('600', theme.ink, 13, 18) },
    levelRequirementValue: { flexShrink: 1, ...ui.numericText(theme.muted, 12, 17, '600'), textAlign: 'right' },
    levelProgressTrack: {
      width: '100%',
      height: 4,
      overflow: 'hidden',
      backgroundColor: alphaColor(theme.primary, theme.dark ? 0.12 : 0.08),
      borderRadius: readerRadii.pill
    },
    levelProgressFill: { height: '100%', minWidth: 2, backgroundColor: theme.primary, borderRadius: readerRadii.pill },
    levelProgressFillDone: { backgroundColor: theme.success },
    levelRiskTrack: { width: '100%', height: 8, flexDirection: 'row', gap: 4 },
    levelRiskSegment: { height: '100%', flex: 1, borderRadius: 2 },
    levelRiskSegmentUsed: { backgroundColor: theme.danger },
    levelRiskSegmentRemaining: { backgroundColor: alphaColor(levelRiskSafe, theme.dark ? 0.32 : 0.16) },
    levelRequirementFooter: { ...spacedRow, flexWrap: 'wrap' },
    levelChangeText: { flexShrink: 1, ...ui.weightedText('600', accent, 12, 17), textAlign: 'right' },
    levelChangeDanger: { color: theme.danger },
    levelChangeSuccess: { color: levelRiskSafe },
    levelVetoCard: {
      minHeight: 52,
      alignItems: 'stretch',
      flexDirection: 'column',
      justifyContent: 'center',
      gap: 2,
      borderRadius: readerRadii.content,
      borderWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 10,
      paddingVertical: 8
    },
    levelVetoCardPassed: vetoCardTone(levelRiskSafe),
    levelVetoCardFailed: vetoCardTone(theme.danger),
    levelStatGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingTop: 2 },
    levelStatItem: {
      ...hairlineBottom,
      width: '48%',
      minHeight: 58,
      justifyContent: 'center',
      gap: 3,
      paddingVertical: 8
    },
    levelStatLabel: ui.weightedText('500', theme.muted, 11, 15),
    levelStatValue: ui.numericText(theme.ink, 15, 20, '700'),
    levelEmptyState: { alignItems: 'flex-start', gap: 8, paddingVertical: 8 },
    statusOk: { color: theme.success },
    statusDanger: { color: theme.danger },
    levelStatusSafe: { color: levelRiskSafe }
  });
}

export function createAccountCenterStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const actionColor = theme.accent;
  const ui = createUiTypography(settings);
  const hairlineTop = topDivider(theme);
  return StyleSheet.create({
    header: { ...row(8), minHeight: 52 },
    title: { ...ui.weightedText('600', theme.ink, 22), flex: 1 },
    selectorRow: { ...bottomDivider(theme), flexDirection: 'row', marginBottom: 0 },
    siteTabs: { ...flexBody, flexDirection: 'row' },
    settingsRow: { ...hairlineTop, flexDirection: 'row' },
    settingsBody: { paddingTop: 2, paddingBottom: 6 },
    sessionActions: { paddingTop: 4 },
    siteTab: { ...centered, flex: 1, minHeight: 48, paddingHorizontal: 6, paddingVertical: 10 },
    siteTabIndicator: { backgroundColor: actionColor, bottom: 0, height: 2, position: 'absolute', width: 24 },
    siteTabText: ui.weightedText('500', theme.muted, 13),
    siteTabTextSelected: { color: actionColor, fontWeight: '600' },
    siteDetail: { gap: 0, paddingHorizontal: 0, paddingTop: 0 },
    accountPanel: transparentBackground,
    siteOverview: { ...row(10), paddingHorizontal: 0, paddingVertical: 12 },
    siteOverviewCopy: bodyColumn(4),
    identityName: { ...row(6), maxWidth: '100%' },
    siteTitle: { flexShrink: 1, ...textSizeStyle(ui.size(17)), fontWeight: '600', textAlign: 'left' },
    userTitle: textSizeStyle(ui.size(20)),
    identityMeta: { fontSize: ui.size(12), lineHeight: ui.size(17), textAlign: 'left' },
    section: { gap: 4, paddingBottom: 0, paddingHorizontal: 0, paddingTop: 0 },
    accountFeatures: { ...hairlineTop, gap: 2, paddingHorizontal: 0, paddingVertical: 2 },
    loginAction: { minWidth: 68, maxWidth: '45%', paddingHorizontal: 8 }
  });
}

export function createAttendanceStyles(theme: ReaderTheme) {
  return StyleSheet.create({
    section: { gap: 4, paddingVertical: 6 },
    statusRow: { ...row(6), minHeight: 24 },
    status: flexBody,
    signed: { color: theme.ink },
    actions: { flexDirection: 'row', gap: 8 }
  });
}

export function createAccountOverviewPanelStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  return StyleSheet.create({
    section: { gap: 4 },
    stats: { flexDirection: 'row', flexWrap: 'wrap' },
    stat: { ...centered, minHeight: 60, paddingVertical: 4, width: '25%' },
    statWide: { width: '50%' },
    value: { fontSize: Math.round(18 * settings.uiFontScale), fontWeight: '600', ...tabularNumbers },
    placeholder: { color: theme.muted, fontWeight: '400' },
    label: { fontSize: Math.round(12 * settings.uiFontScale), lineHeight: Math.round(17 * settings.uiFontScale) },
    linkedLabel: { color: theme.accent },
    details: { flexDirection: 'row', flexWrap: 'wrap', rowGap: 6, paddingVertical: 8 },
    detail: { flexBasis: 150, flexGrow: 1, paddingRight: 8 },
    bio: { width: '100%' },
    detailsActions: { ...topDivider(theme), flexDirection: 'row', gap: 8, paddingTop: 3 },
    error: wrappedRow(4)
  });
}

export function createLinuxDoCreditSummaryStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    section: { paddingHorizontal: 20, gap: 8 },
    row: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 },
    balance: { minHeight: 64, gap: 4, justifyContent: 'center', paddingVertical: 12, ...topDivider(theme) },
    title: ui.text(theme.ink, 14, 21),
    value: { ...ui.numericText(theme.ink, 20, undefined, '600'), maxWidth: '100%' },
    meta: ui.text(theme.muted, 12, 18),
    link: { ...row(2), marginLeft: 'auto' },
    linkText: ui.text(theme.accent, 13, 18),
    error: ui.text(theme.danger, 13, 20),
    actions: { alignItems: 'flex-start' }
  });
}

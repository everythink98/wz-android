import { StatusBar as NativeStatusBar, StyleSheet } from 'react-native';
import {
  actionTarget,
  bottomDivider,
  centered,
  centeredRow,
  centeredSquare,
  fillSpace,
  flexBody,
  outlinedSurface,
  row,
  screenSurface,
  topDivider,
  wrappedRow
} from '@/ui/theme/layout';
import { inlineErrorStyles } from '@/ui/theme/noticeStyles';
import { type ReaderStyleSettings, type ReaderTheme, createUiTypography, readerRadii } from '@/ui/theme/tokens';

export function createSearchStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const filterLabelWidth = Math.round(92 * settings.uiFontScale);
  const hairlineBottom = bottomDivider(theme);
  return StyleSheet.create({
    button: {
      minHeight: 40,
      ...centered,
      flexDirection: 'row',
      gap: 6,
      ...outlinedSurface(theme, 'control'),
      paddingHorizontal: 12,
      paddingVertical: 5
    },
    buttonDisabled: { opacity: 0.45 },
    buttonGhost: { backgroundColor: 'transparent', borderColor: 'transparent' },
    buttonText: ui.weightedText('600', theme.ink, 13),
    content: screenSurface(theme),
    ...inlineErrorStyles(theme, ui),
    flex: fillSpace,
    meta: ui.text(theme.muted, 12, 17),
    searchFilterActions: { ...row(8, 'space-between'), ...topDivider(theme), paddingTop: 5 },
    searchFilterBody: { flexGrow: 0, flexShrink: 1 },
    searchFilterHeader: { minHeight: 48, ...centeredRow },
    searchFilterHeading: { flex: 1, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 10 },
    searchFilterTitle: ui.weightedText('700', theme.ink, 19, 25),
    searchFilterSite: ui.text(theme.muted, 13, 18),
    sectionHeader: row(10, 'space-between'),

    stack: { gap: 10, width: '100%' },
    contentInner: { padding: 16, paddingTop: (NativeStatusBar.currentHeight ?? 0) + 10, paddingBottom: 96 },
    listHeader: { marginBottom: 10 },
    listSeparator: { height: 10 },
    searchTopicRow: { marginHorizontal: -16 },
    searchInputShell: {
      minWidth: 0,
      minHeight: 48,
      ...centeredRow,
      ...outlinedSurface(theme, 'control', 'background'),
      paddingRight: 4
    },
    searchInput: {
      ...flexBody,
      minHeight: 48,
      color: theme.ink,
      fontFamily: ui.fontFamily,
      fontSize: 15 * settings.uiFontScale,
      lineHeight: 22 * settings.uiFontScale,
      includeFontPadding: false,
      textAlignVertical: 'center',
      paddingHorizontal: 0,
      paddingVertical: 0
    },
    searchInputActions: centeredRow,
    searchSubmitSlot: { ...actionTarget, borderLeftColor: theme.line, borderLeftWidth: StyleSheet.hairlineWidth },
    searchScopeBar: hairlineBottom,
    searchFilterTrigger: { minHeight: 48, ...row(8), paddingHorizontal: 8 },
    searchFilterTriggerActive: { backgroundColor: theme.mist, borderRadius: readerRadii.control },
    searchFilterEntry: {
      minHeight: 48,
      ...row(8),
      ...outlinedSurface(theme, 'control'),
      paddingHorizontal: 10,
      paddingVertical: 6
    },
    searchFilterEntryIcon: { ...centeredSquare(22), borderRadius: readerRadii.badge, backgroundColor: 'transparent' },
    searchFilterEntryText: ui.weightedText('600', theme.ink, 13, 18),
    searchFilterEntrySummary: { flex: 1, ...ui.weightedText('500', theme.muted, 12, 17) },
    searchFilterEntrySummaryActive: { color: theme.accent, fontWeight: '600' },
    searchFilterLabel: ui.weightedText('600', theme.ink, 14, 20),
    searchFilterRow: { minHeight: 48, ...centeredRow, ...hairlineBottom },
    searchFilterRowInvalid: { borderBottomColor: theme.danger },
    searchFilterFieldError: { ...ui.text(theme.danger, 12, 17), marginLeft: filterLabelWidth, paddingVertical: 6 },
    searchFilterRowMain: { ...flexBody, minHeight: 48, ...centeredRow },
    searchFilterLabelColumn: { width: filterLabelWidth, paddingRight: 8 },
    searchFilterInputLabel: actionTarget,
    searchFilterTextInput: {
      ...flexBody,
      minHeight: 48,
      ...ui.text(theme.ink, 14, 20),
      paddingHorizontal: 0,
      paddingVertical: 0
    },
    searchFilterTrailing: { width: 48, minHeight: 48, ...centered },
    searchFilterValue: { ...flexBody, ...ui.text(theme.muted, 14, 20), paddingVertical: 9 },
    searchFilterSegments: {
      ...outlinedSurface(theme, 'control', 'surface2'),
      overflow: 'hidden',
      ...flexBody,
      flexDirection: 'row',
      marginVertical: 6
    },
    searchFilterSegment: {
      ...flexBody,
      minHeight: 48,
      ...centeredRow,
      columnGap: 5,
      paddingHorizontal: 8,
      paddingVertical: 6
    },
    searchFilterSegmentDivider: { borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: theme.line },
    searchFilterSegmentSelected: { backgroundColor: theme.primarySoft },
    searchFilterSegmentMark: { width: 14 },
    searchFilterSegmentText: { flex: 1, ...ui.weightedText('600', theme.ink, 13, 18) },
    searchFilterOptionCopy: { ...flexBody, rowGap: 3, paddingVertical: 9 },
    searchFilterCheckbox: { ...centeredSquare(16), borderRadius: 3, borderWidth: 1, borderColor: theme.muted },
    searchFilterActiveText: { color: theme.accent },
    searchFilterCandidateInput: {
      ...row(8),
      paddingLeft: 12,
      paddingRight: 2,
      ...outlinedSurface(theme, 'control', 'background')
    },
    searchFilterDetail: ui.text(theme.muted, 12, 17),
    searchGroupHeader: {
      minHeight: 48,
      ...row(10, 'space-between'),
      ...hairlineBottom,
      paddingTop: 12,
      paddingBottom: 7
    },
    searchGroupTitleRow: { ...flexBody, ...wrappedRow(10) },
    searchGroupTitleText: ui.weightedText('700', theme.ink, 16, 18),
    searchGroupMetaText: ui.weightedText('500', theme.muted, 12, 17),
    searchGroupAction: row(2),
    searchGroupActionText: ui.weightedText('600', theme.primary, 12, 17),
    searchGroupChevron: { opacity: 0.78 },
    searchPaginationStatus: { ...centered, minHeight: 36, paddingHorizontal: 12, paddingVertical: 8 },
    recentSearchItem: {
      overflow: 'hidden',
      backgroundColor: theme.surface,
      borderColor: theme.line,
      borderLeftWidth: StyleSheet.hairlineWidth,
      borderRightWidth: StyleSheet.hairlineWidth
    },
    recentSearchItemFirst: {
      borderTopLeftRadius: readerRadii.surface,
      borderTopRightRadius: readerRadii.surface,
      borderTopWidth: StyleSheet.hairlineWidth
    },
    recentSearchItemJoined: { borderTopWidth: StyleSheet.hairlineWidth },
    recentSearchItemLast: {
      borderBottomLeftRadius: readerRadii.surface,
      borderBottomRightRadius: readerRadii.surface,
      borderBottomWidth: StyleSheet.hairlineWidth
    },
    recentSearchUnclipped: { overflow: 'visible' },
    // On Android the native decoration paints the frame. Keep its insets in the row layout.
    recentSearchNativeFrame: { paddingHorizontal: StyleSheet.hairlineWidth, paddingTop: StyleSheet.hairlineWidth },
    recentSearchNativeFrameLast: { paddingBottom: StyleSheet.hairlineWidth },
    removableChip: { ...row(10), flex: 1, minHeight: 48, paddingHorizontal: 12, paddingVertical: 8 },
    historyIcon: { width: 17, height: 17, flexShrink: 0 },
    closeIcon: { width: 16, height: 16 },
    removableChipIcon: { flexShrink: 0 },
    removableChipText: { ...flexBody, ...ui.weightedText('500', theme.ink, 14, 20) },
    removableChipShell: { alignItems: 'stretch', flexDirection: 'row', minHeight: 48 },
    removableChipClose: { alignSelf: 'stretch', ...centered, width: 48, minHeight: 48 }
  });
}

export type SearchStyles = ReturnType<typeof createSearchStyles>;

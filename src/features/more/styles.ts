import { PixelRatio, StatusBar as NativeStatusBar, StyleSheet } from 'react-native';
import {
  absoluteTop,
  actionTarget,
  bodyColumn,
  bottomDivider,
  centeredRow,
  centeredSquare,
  fillSpace,
  flexBody,
  row,
  screenSurface,
  topDivider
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
import { createMoreAccountStyles } from './accountStyles';
import { createLoginWebViewStyles } from '@/ui/navigation/loginWebViewStyles';

export function createMoreScreenStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const accent = theme.accent;
  const pageInset = 20;
  const scale = PixelRatio.get();
  // Align the whole inset so the row cannot clip the last pixel of the drag target.
  const sourceMargin = Math.round((pageInset + 4) * scale) / scale - pageInset;
  const dragTargetSize = Math.ceil(48 * scale) / scale;
  // SVG truncates numeric sizes to whole dp. Native layout preserves the pixel-aligned size.
  const gripSize = Math.round(22 * scale) / scale;
  const hairlineTop = topDivider(theme);
  const hairlineBottom = bottomDivider(theme);
  const { actions, errorBox, errorText, loginWebViewHeader, loginWebViewTitle } = createLoginWebViewStyles(
    theme,
    settings
  );
  return StyleSheet.create({
    ...createMoreAccountStyles(theme, settings),
    actions,
    errorBox,
    errorText,
    loginWebViewHeader,
    loginWebViewTitle,
    content: screenSurface(theme),
    flex: fillSpace,
    groupList: hairlineBottom,
    libraryShortcuts: { ...hairlineTop, ...hairlineBottom, flexDirection: 'row', paddingVertical: 3 },
    libraryShortcut: {
      ...row(8, 'center'),
      flex: 1,
      minHeight: 50,
      paddingVertical: 6,
      borderRadius: readerRadii.control
    },
    shortcutPressed: { backgroundColor: theme.primarySoft },
    libraryShortcutLabel: { flexShrink: 1, ...ui.weightedText('500', theme.ink, 14) },
    input: { minHeight: 48 },
    proxyCurrentLabel: ui.weightedText('600', accent, 11, 14),
    proxyAddLabel: ui.weightedText('600', accent, 15),
    menuLabel: ui.weightedText('500', theme.ink, 15),
    meta: ui.text(theme.muted, 12, 17),
    searchFilterBody: { flexGrow: 0 },
    searchFilterBodyInner: { gap: 14, paddingBottom: 4 },
    stack: { gap: 10, width: '100%' },
    moreContentInner: { padding: pageInset, paddingTop: (NativeStatusBar.currentHeight ?? 0) + 4, paddingBottom: 124 },
    moreFullWidthContent: { paddingHorizontal: 0 },
    moreGlassHeader: { ...hairlineBottom, ...absoluteTop, paddingTop: (NativeStatusBar.currentHeight ?? 0) + 4 },
    moreHeaderHost: { minHeight: 52 },
    morePageInset: { paddingHorizontal: pageInset },
    readingSettingsContent: { paddingTop: 12 },
    updatePanel: { gap: 6, paddingVertical: 6 },
    updateHeaderRow: { ...row(8, 'space-between'), marginRight: -8, minHeight: 48 },
    updateIdentity: { ...row(12), ...flexBody, minHeight: 48 },
    updateIconBadge: centeredSquare(20),
    updateCheckSlot: centeredSquare(48),
    updateVersionMeta: ui.numericText(theme.muted, 12, 17),
    updateNotes: ui.text(theme.ink, 13, 20),
    updateNotesHeading: {
      ...textSizeStyle(ui.size(14), ui.size(20)),
      fontWeight: '600',
      marginTop: 6,
      marginBottom: 6
    },
    updateNotesParagraph: { marginTop: 0, marginBottom: 8 },
    updateNotesList: { marginTop: 0, marginBottom: 8, paddingLeft: 16 },
    updateNotesListItem: { marginBottom: 4 },
    updateNotesLink: { color: accent },
    updateNotesCode: { backgroundColor: theme.surface2 },
    updateIntegratedBar: {
      ...actionTarget,
      // Keep space for both lines before the first byte arrives; larger system text can still wrap.
      minHeight: Math.max(48, ui.size(26) + ui.size(17) + 21),
      backgroundColor: alphaColor(theme.primary, theme.dark ? 0.1 : 0.055),
      borderRadius: readerRadii.control,
      overflow: 'hidden',
      paddingHorizontal: 14,
      paddingVertical: 10,
      width: '100%'
    },
    updatePressed: { backgroundColor: theme.primarySoft },
    updateTrack: StyleSheet.absoluteFill,
    updateIntegratedFill: { ...StyleSheet.absoluteFill, backgroundColor: alphaColor(theme.primary, 0.08) },
    updateProgressEdge: {
      position: 'absolute',
      left: 0,
      bottom: 0,
      height: 3,
      width: '100%',
      borderRadius: readerRadii.badge,
      backgroundColor: theme.primary
    },
    updateSweep: { width: '25%' },
    updateIntegratedContent: row(10, 'space-between'),
    updateIntegratedLeft: bodyColumn(1),
    updateIntegratedRight: { ...row(6, 'flex-end'), maxWidth: '50%' },
    updateIntegratedActionText: {
      flexShrink: 1,
      textAlign: 'right',
      ...ui.weightedText('600', accent, 14, 20)
    },
    updateStatus: ui.weightedText('500', theme.ink, 14, 22),
    updateProgressPercent: ui.numericText(theme.ink, 21, 26, '600'),
    updateProgressMeta: ui.numericText(theme.muted, 12, 17),
    backupActions: { gap: 8, paddingBottom: 8 },
    backupButtons: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 8 },
    backupButton: { flexGrow: 1, flexBasis: Math.max(142, ui.size(146)) },
    appearanceSettings: { gap: 8, paddingBottom: 8 },
    appearanceGroup: { ...hairlineTop, paddingTop: 12 },
    appearanceGroupLabel: { ...ui.weightedText('600', accent, 13, 18), marginBottom: 2 },
    appearanceChoiceRow: { ...row(10, 'space-between'), minHeight: 48 },
    appearanceSettingRowDivided: hairlineTop,
    appearanceSwitch: { minWidth: 48, minHeight: 48 },
    appearanceSettingLabel: { flexShrink: 1, ...ui.weightedText('500', theme.ink, 14, 20) },
    appearanceFontField: { ...flexBody, ...actionTarget },
    appearanceFontFieldDisabled: { opacity: 0.5 },
    appearanceFontFieldControl: { ...row(6, 'flex-end'), minHeight: 38, paddingVertical: 5 },
    appearanceFontFieldValue: { flexShrink: 1, ...ui.text(theme.muted, 13, 19), textAlign: 'right' },
    appearanceDropdown: { backgroundColor: theme.surface },
    appearanceDropdownScroll: { flexGrow: 0, flexShrink: 1 },
    appearanceDropdownContent: { padding: 4 },
    appearanceDropdownItem: { ...actionTarget, paddingHorizontal: 10, gap: 4, paddingVertical: 8 },
    appearanceFontOptionLine: row(10),
    appearanceFontOptionSelected: { backgroundColor: theme.primarySoft, borderRadius: readerRadii.control },
    appearanceFontTitles: bodyColumn(2),
    appearanceFontMeta: { ...ui.text(theme.muted, 12, 17), flexShrink: 1 },
    appearanceFontAction: { ...row(5, 'flex-end'), maxWidth: '38%' },
    appearanceFontActionText: { color: accent, fontWeight: '600', ...tabularNumbers },
    appearanceFontProgress: {
      position: 'absolute',
      start: 10,
      end: 10,
      bottom: 1,
      height: 3,
      borderRadius: 2,
      backgroundColor: theme.line
    },
    appearanceError: ui.text(theme.danger, 13, 20),
    appearanceFontScaleBlock: { paddingTop: 4, paddingBottom: 3 },
    appearanceFontScaleHeader: { ...row(8, 'space-between'), minHeight: 26 },
    appearanceFontScaleValue: ui.numericText(accent, 13, 18, '600'),
    appearanceSliderRow: { ...centeredRow, marginHorizontal: -8 },
    contentSourceRow: { ...row(10), marginHorizontal: sourceMargin, minHeight: 50, paddingVertical: 2 },
    contentSourceCopy: { paddingLeft: 28, ...flexBody },
    contentSourceActions: row(0),
    contentSourceDragHandle: {
      alignItems: 'flex-end',
      backgroundColor: 'transparent',
      height: dragTargetSize,
      justifyContent: 'center',
      paddingRight: 3,
      width: dragTargetSize
    },
    contentSourceGrip: { maxHeight: gripSize, maxWidth: gripSize },
    contentSourceRowDragging: {
      backgroundColor: theme.surface2,
      borderRadius: readerRadii.control,
      borderTopColor: 'transparent',
      elevation: 2,
      zIndex: 2
    },
    appearanceSlider: { ...flexBody, height: 48 }
  });
}

export type MoreScreenStyles = ReturnType<typeof createMoreScreenStyles>;

import { StyleSheet, StatusBar as NativeStatusBar } from 'react-native';
import {
  createUiTypography,
  readerRadii,
  type ReaderStyleSettings,
  type ReaderTheme,
  alphaColor,
  textSizeStyle
} from '@/ui/theme/tokens';
import { createMoreAccountStyles } from './accountStyles';
import { createLoginWebViewStyles } from '@/ui/navigation/loginWebViewStyles';

export function createMoreScreenStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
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
    content: {
      flex: 1,
      backgroundColor: theme.surface
    },
    flex: {
      flex: 1
    },
    groupList: {
      borderBottomColor: theme.line,
      borderBottomWidth: StyleSheet.hairlineWidth
    },
    libraryShortcuts: {
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.line,
      borderBottomWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      paddingVertical: 3
    },
    libraryShortcut: {
      alignItems: 'center',
      flex: 1,
      flexDirection: 'row',
      gap: 8,
      justifyContent: 'center',
      minHeight: 50,
      paddingVertical: 6,
      borderRadius: readerRadii.control
    },
    shortcutPressed: { backgroundColor: theme.primarySoft },
    libraryShortcutLabel: {
      flexShrink: 1,
      color: theme.ink,
      fontFamily: ui.fontFamily,
      ...textSizeStyle(ui.size(14)),
      fontWeight: '500'
    },
    input: {
      minHeight: 48
    },
    proxyCurrentLabel: {
      fontFamily: ui.fontFamily,
      ...textSizeStyle(ui.size(11), ui.size(14)),
      fontWeight: '600'
    },
    proxyAddLabel: {
      fontFamily: ui.fontFamily,
      ...textSizeStyle(ui.size(15)),
      fontWeight: '600'
    },
    menuLabel: {
      ...ui.text(theme.ink, 15),
      fontWeight: '500'
    },
    meta: ui.text(theme.muted, 12, 17),
    searchFilterBody: {
      flexGrow: 0
    },
    searchFilterBodyInner: {
      gap: 14,
      paddingBottom: 4
    },
    stack: {
      gap: 10,
      width: '100%'
    },
    moreContentInner: {
      padding: 20,
      paddingTop: (NativeStatusBar.currentHeight ?? 0) + 4,
      paddingBottom: 124
    },
    moreFullWidthContent: { paddingHorizontal: 0 },
    moreGlassHeader: {
      position: 'absolute',
      top: 0,
      right: 0,
      left: 0,
      paddingTop: (NativeStatusBar.currentHeight ?? 0) + 4,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.line
    },
    moreHeaderHost: { minHeight: 52 },
    morePageInset: { paddingHorizontal: 20 },
    readingSettingsContent: {
      paddingTop: 12
    },
    updatePanel: {
      gap: 6,
      paddingVertical: 6
    },
    updateHeaderRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 8,
      justifyContent: 'space-between',
      marginRight: -8,
      minHeight: 48
    },
    updateIdentity: {
      alignItems: 'center',
      flex: 1,
      flexDirection: 'row',
      gap: 12,
      minHeight: 48,
      minWidth: 0
    },
    updateIconBadge: {
      alignItems: 'center',
      height: 20,
      justifyContent: 'center',
      width: 20
    },
    updateVersionMeta: {
      ...ui.text(theme.muted, 12, 17),
      fontVariant: ['tabular-nums']
    },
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
    updateNotesLink: { color: theme.dark ? theme.primary : theme.primaryStrong },
    updateNotesCode: { backgroundColor: theme.surface2 },
    updateIntegratedBar: {
      backgroundColor: theme.primarySoft,
      borderRadius: readerRadii.control,
      justifyContent: 'center',
      minHeight: 48,
      overflow: 'hidden',
      position: 'relative',
      width: '100%'
    },
    updateIntegratedContent: {
      alignItems: 'center',
      flexDirection: 'row',
      columnGap: 10,
      justifyContent: 'space-between',
      paddingHorizontal: 16,
      paddingVertical: 8
    },
    updateCentered: { justifyContent: 'center' },
    updateIntegratedFill: {
      ...StyleSheet.absoluteFill,
      backgroundColor: alphaColor(theme.primary, 0.46),
      transformOrigin: 'left center'
    },
    updateIntegratedLeft: {
      alignItems: 'center',
      flexDirection: 'row',
      flexShrink: 1,
      maxWidth: '100%',
      gap: 8
    },
    updateIntegratedActionText: {
      flexShrink: 1,
      color: theme.ink,
      fontFamily: ui.fontFamily,
      fontSize: ui.size(14),
      fontWeight: '600',
      includeFontPadding: false,
      lineHeight: ui.size(20)
    },
    updateIntegratedRight: {
      alignItems: 'flex-end',
      flexShrink: 1,
      maxWidth: '100%'
    },
    updateProgressPercent: {
      flexShrink: 0,
      textAlign: 'right',
      includeFontPadding: false,
      color: theme.ink,
      fontFamily: ui.fontFamily,
      fontSize: ui.size(14),
      fontWeight: '600',
      lineHeight: ui.size(19),
      fontVariant: ['tabular-nums']
    },
    updateProgressMeta: {
      flexShrink: 1,
      textAlign: 'right',
      includeFontPadding: false,
      color: alphaColor(theme.ink, 0.9),
      fontFamily: ui.fontFamily,
      fontSize: ui.size(11),
      lineHeight: ui.size(16),
      fontVariant: ['tabular-nums']
    },
    backupActions: {
      gap: 8,
      paddingBottom: 8
    },
    backupButtons: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 8 },
    backupButton: { flexGrow: 1, flexBasis: Math.max(142, ui.size(146)) },
    appearanceSettings: { gap: 8, paddingBottom: 8 },
    appearanceGroup: {
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth,
      paddingTop: 12
    },
    appearanceGroupLabel: {
      ...ui.text(theme.dark ? theme.primary : theme.primaryStrong, 13, 18),
      fontWeight: '600',
      marginBottom: 2
    },
    appearanceChoiceRow: {
      alignItems: 'center',
      flexDirection: 'row',
      justifyContent: 'space-between',
      gap: 10,
      minHeight: 48
    },
    appearanceSettingRowDivided: {
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth
    },
    appearanceSwitch: { minWidth: 48, minHeight: 48 },
    appearanceSettingLabel: {
      flexShrink: 1,
      ...ui.text(theme.ink, 14, 20),
      fontWeight: '500'
    },
    appearanceFontField: {
      flex: 1,
      minWidth: 0,
      minHeight: 48,
      justifyContent: 'center'
    },
    appearanceFontFieldDisabled: { opacity: 0.5 },
    appearanceFontFieldControl: {
      alignItems: 'center',
      flexDirection: 'row',
      justifyContent: 'flex-end',
      minHeight: 38,
      gap: 6,
      paddingVertical: 5
    },
    appearanceFontFieldValue: {
      flexShrink: 1,
      ...ui.text(theme.muted, 13, 19),
      textAlign: 'right'
    },
    appearanceDropdown: { backgroundColor: theme.surface },
    appearanceDropdownScroll: { flexGrow: 0, flexShrink: 1 },
    appearanceDropdownContent: { padding: 4 },
    appearanceDropdownItem: {
      minHeight: 48,
      justifyContent: 'center',
      paddingHorizontal: 10,
      gap: 4,
      paddingVertical: 8
    },
    appearanceFontOptionLine: { flexDirection: 'row', alignItems: 'center', gap: 10 },
    appearanceFontOptionSelected: { backgroundColor: theme.primarySoft, borderRadius: readerRadii.control },
    appearanceFontTitles: { flex: 1, minWidth: 0, gap: 2 },
    appearanceFontMeta: {
      ...ui.text(theme.muted, 12, 17),
      flexShrink: 1
    },
    appearanceFontAction: {
      maxWidth: '38%',
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'flex-end',
      gap: 5
    },
    appearanceFontActionText: {
      color: theme.dark ? theme.primary : theme.primaryStrong,
      fontWeight: '600',
      fontVariant: ['tabular-nums']
    },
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
    appearanceFontScaleBlock: {
      paddingTop: 4,
      paddingBottom: 3
    },
    appearanceFontScaleHeader: {
      alignItems: 'center',
      flexDirection: 'row',
      justifyContent: 'space-between',
      gap: 8,
      minHeight: 26
    },
    appearanceFontScaleValue: {
      ...ui.text(theme.dark ? theme.primary : theme.primaryStrong, 13, 18),
      fontWeight: '600',
      fontVariant: ['tabular-nums']
    },
    appearanceSliderRow: {
      alignItems: 'center',
      flexDirection: 'row',
      marginHorizontal: -8
    },
    contentSourceRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 10,
      marginHorizontal: 4,
      minHeight: 50,
      paddingVertical: 2
    },
    contentSourceCopy: {
      paddingLeft: 28,
      flex: 1,
      minWidth: 0
    },
    contentSourceActions: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 0
    },
    contentSourceDragHandle: {
      alignItems: 'flex-end',
      backgroundColor: 'transparent',
      height: 48,
      justifyContent: 'center',
      paddingRight: 3,
      width: 48
    },
    contentSourceRowDragging: {
      backgroundColor: theme.surface2,
      borderRadius: readerRadii.control,
      borderTopColor: 'transparent',
      elevation: 2,
      zIndex: 2
    },
    appearanceSlider: {
      flex: 1,
      height: 48,
      minWidth: 0
    }
  });
}

export type MoreScreenStyles = ReturnType<typeof createMoreScreenStyles>;

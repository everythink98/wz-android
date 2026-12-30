import { I18nManager, StatusBar as NativeStatusBar, StyleSheet } from 'react-native';
import { sheetBackdrop, sheetCorners, sheetHandle } from '@/ui/sheets/styles';
import {
  actionTarget,
  bodyColumn,
  bottomDivider,
  centered,
  centeredRow,
  centeredSquare,
  centeredTarget,
  clipped,
  fillSpace,
  flexBody,
  outlinedSurface,
  row,
  topDivider,
  transparentBackground
} from '@/ui/theme/layout';
import { noticeBoxStyle } from '@/ui/theme/noticeStyles';
import {
  type ReaderStyleSettings,
  type ReaderTheme,
  alphaColor,
  createUiTypography,
  readerRadii,
  textSizeStyle
} from '@/ui/theme/tokens';

export function createDialogStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    layer: { ...fillSpace, ...centered, padding: 24 },
    backdrop: { ...sheetBackdrop, backgroundColor: alphaColor('#000000', theme.dark ? 0.58 : 0.38) },
    card: {
      backgroundColor: theme.surface,
      borderRadius: readerRadii.sheet,
      ...clipped,
      width: '100%',
      maxWidth: 384,
      maxHeight: '92%',
      elevation: 8
    },
    title: { ...ui.weightedText('600', theme.ink, 19, 27), paddingHorizontal: 22, paddingTop: 20, paddingBottom: 14 },
    body: { flexShrink: 1, flexGrow: 0 },
    content: { paddingHorizontal: 22, gap: 16 },
    section: { gap: 4 },
    heading: ui.weightedText('600', theme.accent, 14, 21),
    message: ui.text(theme.muted, 15, 23),
    notice: { alignItems: 'flex-end', padding: 8 },
    dismiss: { ...actionTarget, ...transparentBackground },
    row: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, padding: 20 },
    stack: { gap: 12, padding: 20 },
    action: actionTarget,
    rowAction: { ...actionTarget, flexGrow: 1, flexShrink: 0, maxWidth: '100%' }
  });
}

export function createButtonControlsStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const accent = theme.accent;
  return StyleSheet.create({
    floating: {
      width: 52,
      height: 52,
      margin: 0,
      borderRadius: readerRadii.pill,
      backgroundColor: accent,
      borderColor: alphaColor(theme.ink, theme.dark ? 0.16 : 0.1),
      borderWidth: StyleSheet.hairlineWidth,
      elevation: 2,
      shadowColor: theme.primaryStrong,
      shadowOffset: { width: 0, height: 3 },
      shadowOpacity: 0.12,
      shadowRadius: 8
    },
    button: {
      minWidth: 36,
      flexShrink: 1,
      borderRadius: readerRadii.control,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: alphaColor(theme.ink, theme.dark ? 0.16 : 0.1),
      backgroundColor: theme.surface2
    },
    content: { minHeight: 36, paddingHorizontal: 15, paddingVertical: 5, ...row(6, 'center') },
    largeContent: { minHeight: 42, paddingHorizontal: 18 },
    compactContent: { minHeight: 32, paddingHorizontal: 13 },
    trailingIconContent: { flexDirection: 'row-reverse' },
    iconOnly: { width: 48, height: 48, margin: 0, borderRadius: 0, backgroundColor: 'transparent' },
    tiny: { alignSelf: 'flex-start', backgroundColor: theme.mist, borderColor: 'transparent' },
    ghost: { backgroundColor: 'transparent', borderColor: 'transparent' },
    danger: { backgroundColor: alphaColor(theme.danger, theme.dark ? 0.16 : 0.09), borderColor: 'transparent' },
    primary: { backgroundColor: alphaColor(theme.primary, theme.dark ? 0.16 : 0.1), borderColor: 'transparent' },
    solid: { backgroundColor: accent, borderColor: 'transparent' },
    active: { backgroundColor: theme.mist, borderColor: 'transparent' },
    disabled: { opacity: 0.5 },
    disabledNeutral: { backgroundColor: theme.surface2 },
    text: {
      ...ui.weightedText('500', theme.ink, 13, 18),
      letterSpacing: 0,
      flexShrink: 1,
      textAlign: 'center'
    },
    textEmphasis: { fontWeight: '600' },
    textLarge: { fontSize: ui.size(14), lineHeight: ui.size(20), fontWeight: '600' },
    textCompact: { fontSize: ui.size(12), lineHeight: ui.size(16), marginVertical: 0 },
    iconSlot: centered,
    backdrop: { borderRadius: readerRadii.control, overflow: 'hidden' },
    floatingBackdrop: { width: 52, height: 52, borderRadius: readerRadii.pill, overflow: 'hidden' },
    transparent: transparentBackground
  });
}

export function createSelectionControlsStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const selectedColor = theme.accent;
  const underlineBase = {
    borderRadius: 0,
    justifyContent: 'center' as const,
    borderBottomColor: 'transparent',
    borderBottomWidth: 2
  };
  return StyleSheet.create({
    pillRail: { gap: 2, paddingRight: 0, paddingVertical: 0 },
    pill: {
      minHeight: 40,
      justifyContent: 'center',
      backgroundColor: theme.surface2,
      borderColor: 'transparent',
      borderRadius: readerRadii.control,
      borderWidth: 0,
      paddingHorizontal: 12,
      paddingVertical: 4
    },
    touchTarget: centeredTarget,
    subtabTarget: { paddingHorizontal: 10 },
    subtabScroll: { marginHorizontal: -10 },
    tabScroll: bottomDivider(theme),
    pillActive: { backgroundColor: theme.mist, borderColor: 'transparent' },
    pillText: ui.weightedText('500', theme.muted, 11, 16),
    pillTextActive: { color: selectedColor, fontWeight: '600' },
    segmentRail: {
      flexDirection: 'row',
      gap: 3,
      padding: 3,
      backgroundColor: theme.surface2,
      borderRadius: readerRadii.control
    },
    segmentStack: { flexDirection: 'column' },
    segmentTarget: { ...flexBody, alignItems: 'stretch', borderRadius: readerRadii.content },
    stackTarget: { flex: 0, paddingVertical: 1 },
    segment: {
      flex: 1,
      ...row(6, 'center'),
      paddingHorizontal: 5,
      paddingVertical: 6,
      borderRadius: readerRadii.content
    },
    stackSegment: { justifyContent: 'flex-start', paddingHorizontal: 13 },
    segmentActive: { backgroundColor: theme.surface },
    segmentText: { ...ui.weightedText('500', theme.muted, 13, 18), textAlign: 'center', flexShrink: 1 },
    stackText: { textAlign: 'left' },
    subtabRail: { gap: 0, paddingRight: 0, paddingVertical: 0 },
    wrappingRail: { flexDirection: 'row', flexWrap: 'wrap', paddingRight: 0, rowGap: 4 },
    subtab: {
      ...underlineBase,
      minHeight: 34,
      backgroundColor: 'transparent',
      paddingHorizontal: 2,
      paddingTop: 3,
      paddingBottom: 5
    },
    underlineActive: { borderBottomColor: selectedColor },
    subtabText: ui.weightedText('500', theme.muted, 12, 16),
    tabRail: { gap: 22, paddingRight: 0 },
    tab: { ...underlineBase, minWidth: 48, minHeight: 48, paddingBottom: 4 },
    compactTab: { minWidth: undefined, minHeight: 40 },
    tabText: { ...ui.weightedText('500', theme.muted, 13, 18), textAlign: 'center' },
    settingGroup: {
      ...centeredRow,
      justifyContent: 'space-between',
      flexWrap: 'wrap',
      columnGap: 10,
      rowGap: 4,
      paddingVertical: 2
    },
    settingTitle: ui.weightedText('500', theme.ink, 14, 20),
    settingRail: { flexDirection: 'row', width: Math.max(174, ui.size(198)), maxWidth: '100%', marginLeft: 'auto' },
    settingOutline: {
      ...StyleSheet.absoluteFill,
      top: 4,
      bottom: 4,
      borderRadius: readerRadii.control,
      borderWidth: 1,
      borderColor: theme.line
    },
    settingTarget: { ...actionTarget, flex: 1, paddingVertical: 7, paddingHorizontal: 3 },
    settingOption: {
      minHeight: 34,
      flexDirection: 'row',
      gap: 6,
      ...centered,
      paddingVertical: 5,
      paddingHorizontal: 2,
      borderWidth: 1,
      borderColor: 'transparent',
      overflow: 'hidden',
      borderRadius: readerRadii.control - 3
    },
    settingSelected: { backgroundColor: theme.primarySoft },
    settingText: { ...ui.weightedText('500', theme.muted, 13, 19), textAlign: 'center', flexShrink: 1 }
  });
}

export function createExpandableStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    group: {
      backgroundColor: theme.surface,
      borderColor: theme.line,
      borderRadius: readerRadii.surface,
      borderWidth: 0,
      paddingHorizontal: 14,
      paddingVertical: 12
    },
    groupList: { backgroundColor: 'transparent', borderRadius: 0, paddingHorizontal: 0, ...bottomDivider(theme) },
    menuButton: {
      ...centered,
      paddingVertical: 10,
      paddingLeft: 0,
      paddingRight: 0,
      minHeight: 60,
      borderRadius: readerRadii.control
    },
    menuIcon: { ...centeredSquare(32), borderRadius: 9, backgroundColor: theme.primarySoft },
    quietMenuIcon: { width: 20, height: 20, backgroundColor: 'transparent' },
    active: { color: theme.accent },
    quietRow: { gap: 12 },
    quietTitle: { flexShrink: 0, maxWidth: '60%' },
    quietChevron: { width: 18, height: 18, opacity: 1 },
    quietTrailing: { flexShrink: 1, maxWidth: '75%', marginLeft: 'auto' },
    quietBody: { paddingTop: 0, paddingBottom: 4 },
    menuLabel: ui.weightedText('500', theme.ink, 15, 20),
    menuChevron: { ...centeredSquare(24), opacity: 0.6 },
    trailing: { ...row(6), maxWidth: '52%' },
    trailingValue: { flexShrink: 1, textAlign: 'right' },
    row: { marginVertical: 0, alignItems: 'center', gap: 10 },
    content: { paddingLeft: 0, paddingVertical: 0, minWidth: 0 },
    body: { gap: 10, paddingTop: 8 },
    meta: ui.text(theme.muted, 12, 17),
    panelTitle: ui.weightedText('600', theme.ink, 15, 20),
    disabled: { opacity: 0.45 }
  });
}

export const expandableContentStyles = StyleSheet.create({
  clip: clipped,
  measured: { position: 'absolute', width: '100%' }
});

export function createModalSheetFrameStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    root: { flex: 1, justifyContent: 'flex-end' },
    backdrop: sheetBackdrop,
    sheet: {
      maxHeight: '82%',
      gap: 12,
      overflow: 'hidden',
      ...topDivider(theme),
      ...sheetCorners,
      paddingHorizontal: 16,
      paddingTop: 9
    },
    handle: sheetHandle(theme),
    header: { minHeight: 48, ...row(12) },
    headerCopy: bodyColumn(2),
    title: ui.weightedText('600', theme.ink, 17, 22),
    subtitle: ui.text(theme.muted, 12, 17)
  });
}

export function createPopupMenuStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    layer: fillSpace,
    dismiss: StyleSheet.absoluteFill,
    menu: {
      overflow: 'hidden',
      borderColor: theme.line,
      borderRadius: readerRadii.surface,
      borderWidth: StyleSheet.hairlineWidth,
      elevation: 4
    },
    item: { ...actionTarget, ...bottomDivider(theme), paddingLeft: 12, paddingRight: 12, paddingVertical: 8 },
    itemDisabled: { opacity: 0.5 },
    itemCompact: { minHeight: 44, paddingVertical: 6 },
    row: { marginVertical: 0, alignItems: 'center', gap: 9 },
    content: { paddingLeft: 0 },
    itemSelected: { backgroundColor: alphaColor(theme.primary, theme.dark ? 0.16 : 0.06) },
    itemLast: { borderBottomWidth: 0 },
    text: ui.weightedText('500', theme.ink, 14, 20),
    textCompact: { fontSize: ui.size(13), includeFontPadding: false, lineHeight: ui.size(18) },
    textSelected: { color: theme.primary }
  });
}

export function createFeedbackStatesStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const indicator = { width: 24, height: 24 };
  return StyleSheet.create({
    authNoticeBox: noticeBoxStyle(theme),
    authNoticeText: { fontFamily: ui.fontFamily, ...textSizeStyle(ui.size(13), ui.size(19)) },
    authNoticeDanger: { color: theme.danger },
    authNoticeNeutral: { color: theme.muted },
    authNoticeWarning: { color: theme.warning },
    empty: { ...ui.text(theme.muted, 13), paddingVertical: 24, textAlign: 'center' },
    recoverableEmpty: { ...centered, gap: 12, paddingHorizontal: 16, paddingVertical: 24 },
    loadingRow: {
      ...centered,
      width: '100%',
      flexDirection: 'row',
      gap: 8,
      minHeight: 112,
      paddingHorizontal: 16,
      paddingVertical: 28
    },
    loadingRowCompact: { minHeight: 48, paddingVertical: 12 },
    indicatorSlot: { ...indicator, ...centered },
    indicatorSpace: indicator,
    loadingText: ui.weightedText('500', theme.muted, 13, 18),
    disabledCard: {
      ...centered,
      width: '100%',
      gap: 12,
      minHeight: 140,
      ...outlinedSurface(theme, 'surface', 'surface2'),
      paddingHorizontal: 16,
      paddingVertical: 22
    },
    routeState: { flex: 1, margin: 16, width: undefined },
    stateTitle: { ...ui.weightedText('600', theme.ink, 17), textAlign: 'center' },
    text: ui.text(theme.muted, 13, 19),
    centeredText: { textAlign: 'center' },
    actions: { ...centered, flexDirection: 'row', gap: 8 }
  });
}

export function createContentLoadingPlaceholderStyles(theme: ReaderTheme) {
  return StyleSheet.create({ block: { borderRadius: readerRadii.badge, backgroundColor: theme.line } });
}

export function createInputControlsStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    container: { backgroundColor: theme.surface, borderRadius: readerRadii.control },
    outline: { ...StyleSheet.absoluteFill, borderRadius: readerRadii.control },
    field: { ...ui.text(theme.ink, 14), paddingHorizontal: 16 },
    labelSlot: { position: 'absolute', top: 0, start: 12, end: 12, justifyContent: 'center', alignItems: 'flex-start' },
    label: {
      ...ui.text(theme.muted, 16),
      backgroundColor: theme.surface,
      paddingHorizontal: 4,
      transformOrigin: I18nManager.isRTL ? 'right center' : 'left center'
    }
  });
}

export function createScreenTopBarStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    bar: {
      zIndex: 1,
      ...row(6),
      paddingHorizontal: 12,
      paddingTop: (NativeStatusBar.currentHeight ?? 0) + 8,
      paddingBottom: 8,
      backgroundColor: theme.surface,
      ...bottomDivider(theme)
    },
    actions: row(4),
    title: { ...ui.weightedText('500', theme.ink, 14), flex: 1, letterSpacing: 0, textAlign: 'left' }
  });
}

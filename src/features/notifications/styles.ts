import { StyleSheet } from 'react-native';
import {
  createReaderFontSizer,
  createUiTypography,
  readerRadii,
  type ReaderStyleSettings,
  alphaColor,
  fontFamilyValue,
  lineHeightMultiplier,
  type ReaderTheme,
  textSizeStyle
} from '@/ui/theme/tokens';

export function createNotificationStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const fontFamily = fontFamilyValue(settings.fontFamily);
  const scaled = createReaderFontSizer(settings);
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: theme.surface },
    listContent: { flexGrow: 1, backgroundColor: theme.surface, paddingBottom: 24 },
    toolbar: {
      gap: 0,
      backgroundColor: theme.surface,
      borderBottomColor: theme.line,
      borderBottomWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 16,
      paddingTop: 0,
      paddingBottom: 0
    },
    categoryStrip: { minHeight: 48 },
    controlRow: {
      minHeight: 44,
      alignItems: 'center',
      flexDirection: 'row',
      justifyContent: 'space-between',
      gap: 8,
      flexWrap: 'wrap'
    },
    unreadControl: { minHeight: 44, alignItems: 'center', flexDirection: 'row', gap: 7 },

    controlLabel: {
      ...ui.text(theme.ink, 13, 20),
      fontWeight: '500'
    },
    controlMeta: ui.text(theme.muted, 11, 16),
    sourceNotice: {
      gap: 6,
      borderBottomColor: theme.line,
      borderBottomWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 16,
      paddingVertical: 8
    },
    noticeGroup: { marginHorizontal: 16, marginTop: 12, marginBottom: 8 },
    noticeTitle: {
      ...ui.text(theme.ink, 16),
      fontWeight: '600',
      marginBottom: 4
    },
    noticeRow: {
      minHeight: 52,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingVertical: 9,
      borderBottomColor: theme.line,
      borderBottomWidth: StyleSheet.hairlineWidth
    },
    noticeCopy: { flex: 1, minWidth: 0, gap: 3 },
    noticeSite: {
      ...ui.text(theme.ink, 14, 20),
      fontWeight: '500'
    },
    sourceErrorText: { flex: 1 },
    noticeText: ui.text(theme.muted, 12, 18),
    errorText: ui.text(theme.danger, 12, 18),
    row: {
      minHeight: 78,
      alignItems: 'flex-start',
      flexDirection: 'row',
      gap: 12,
      paddingHorizontal: 16,
      paddingVertical: settings.listDensity === 'compact' ? 10 : 12
    },
    rowSurface: { backgroundColor: theme.surface },
    rowUnread: { backgroundColor: alphaColor(theme.primary, theme.dark ? 0.08 : 0.035) },
    rowSeparator: {
      position: 'absolute',
      bottom: 0,
      left: 60,
      right: 16,
      height: StyleSheet.hairlineWidth,
      backgroundColor: theme.line
    },
    rowBody: { flex: 1, minWidth: 0, gap: 4 },
    actorRow: { alignItems: 'center', flexDirection: 'row', gap: 6 },
    actorText: {
      flex: 1,
      ...ui.text(theme.ink, 13, 18)
    },
    actorName: { fontWeight: '500' },
    actionText: { color: theme.muted, fontWeight: '400' },
    unreadLabel: {
      ...ui.text(theme.primary, 11, 16),
      fontWeight: '600'
    },
    title: { color: theme.ink, fontFamily, ...textSizeStyle(scaled(15), scaled(22)), fontWeight: '500' },
    titleUnread: { fontWeight: '600' },
    preview: { color: theme.muted, fontFamily, ...textSizeStyle(scaled(13), scaled(20)) },
    meta: ui.text(theme.muted, 11, 16),
    centeredState: { alignItems: 'center', gap: 10, paddingHorizontal: 28, paddingVertical: 40 },
    stateActions: { alignItems: 'center', justifyContent: 'center', flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    stateTitle: {
      ...ui.text(theme.ink, 15),
      fontWeight: '600',
      textAlign: 'center'
    },
    stateText: {
      ...ui.text(theme.muted, 13, 20),
      textAlign: 'center'
    },
    footer: { minHeight: 56, alignItems: 'center', justifyContent: 'center', gap: 8, padding: 12 },
    paginationSources: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'center',
      columnGap: 16,
      rowGap: 4,
      paddingHorizontal: 16,
      paddingTop: 12
    },
    settingsContent: { gap: 20, padding: 16, paddingBottom: 40 },

    settingsSection: {
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth
    },
    settingRow: {
      minHeight: 54,
      alignItems: 'center',
      flexDirection: 'row',
      gap: 12,
      borderBottomColor: theme.line,
      borderBottomWidth: StyleSheet.hairlineWidth,
      paddingVertical: 6
    },
    settingBody: { flex: 1, minWidth: 0, gap: 2 },
    settingLabel: {
      ...ui.text(theme.ink, 15, 21),
      fontWeight: '600'
    },
    settingMeta: ui.text(theme.muted, 12, 18),
    permissionBox: {
      gap: 8,
      backgroundColor: theme.surface2,
      borderColor: theme.line,
      borderRadius: readerRadii.content,
      borderWidth: StyleSheet.hairlineWidth,
      padding: 12
    },
    documentScreen: { backgroundColor: theme.surface },
    detailContent: { gap: 12, padding: 16, paddingBottom: 24 },
    conversationScreen: { backgroundColor: theme.surface2 },
    conversationContent: { flexGrow: 1, gap: 12, paddingHorizontal: 16, paddingTop: 8, paddingBottom: 12 },
    conversationContext: {
      minHeight: 24,
      alignItems: 'center',
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      gap: 8
    },
    conversationContextText: {
      flex: 1,
      ...ui.text(theme.muted, 11, 16)
    },
    conversationOriginal: {
      gap: 6,
      backgroundColor: theme.surface,
      borderColor: theme.line,
      borderRadius: readerRadii.content,
      borderWidth: StyleSheet.hairlineWidth,
      padding: 11
    },

    detailHeaderContent: { gap: 12 },
    conversationSpacer: { flexGrow: 1 },
    conversationHistory: { minHeight: 48, alignItems: 'center', justifyContent: 'center', gap: 6 },
    detailHeader: {
      gap: 8,
      borderBottomColor: theme.line,
      borderBottomWidth: StyleSheet.hairlineWidth,
      paddingBottom: 16
    },
    detailActorRow: { minHeight: 48, alignItems: 'center', flexDirection: 'row', gap: 10 },
    detailActorBody: { flex: 1, minWidth: 0, gap: 1 },
    detailActorName: {
      ...ui.text(theme.ink, 13, 19),
      fontWeight: '600'
    },
    detailTitle: { color: theme.ink, fontFamily, ...textSizeStyle(scaled(18), scaled(26)), fontWeight: '700' },
    detailMeta: ui.text(theme.muted, 12, 18),
    detailBody: {
      color: theme.ink,
      fontFamily,
      ...textSizeStyle(scaled(15), Math.round(scaled(15) * lineHeightMultiplier(settings.lineHeight)))
    },
    detailLink: { color: theme.primary, fontWeight: '600' },
    noticeActions: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      columnGap: 8,
      marginTop: 2
    },
    noticeActionTarget: { minHeight: 48, maxWidth: '100%', justifyContent: 'center' },
    noticeAction: {
      minHeight: 32,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: 10,
      paddingVertical: 5,
      backgroundColor: theme.surface2,
      borderRadius: readerRadii.control
    },
    noticeReplyAction: { backgroundColor: theme.primarySoft },
    noticeActionLabel: {
      flexShrink: 1,
      ...ui.text(theme.ink, 12, 18),
      fontWeight: '600'
    },
    noticeReplyActionLabel: { color: theme.dark ? theme.primary : theme.primaryStrong },
    conversationNotice: {
      ...ui.text(theme.muted, 12, 18),
      textAlign: 'center'
    },
    detailViewport: { flex: 1 },
    latestMessageAction: { position: 'absolute', right: 12, bottom: 12, zIndex: 1 },
    detailRecovery: {
      alignItems: 'center',
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      backgroundColor: theme.surface2,
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 16,
      paddingVertical: 8
    },
    messageRow: { alignItems: 'center', gap: 4 },
    messageRowMine: { alignItems: 'flex-end' },
    messageRowOther: { alignItems: 'flex-start' },
    messageBubble: {
      maxWidth: '86%',
      backgroundColor: theme.surface,
      borderColor: theme.line,
      borderRadius: readerRadii.surface,
      borderWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 12,
      paddingVertical: 10
    },
    messageBubbleMine: {
      backgroundColor: theme.primarySoft,
      borderColor: alphaColor(theme.primary, 0.22),
      borderBottomRightRadius: 4
    },
    messageBubbleOther: { borderBottomLeftRadius: 4 },
    messageBubbleAnchor: { borderColor: theme.primary },
    messageMetaRow: {
      maxWidth: '86%',
      alignItems: 'baseline',
      flexDirection: 'row',
      flexWrap: 'wrap',
      columnGap: 8,
      rowGap: 2,
      marginHorizontal: 4
    },
    messageMetaMine: { justifyContent: 'flex-end' },
    messageMetaUnknown: { justifyContent: 'center' },
    messageAuthor: {
      flexShrink: 1,
      ...ui.text(theme.muted, 11, 16),
      fontWeight: '500'
    },
    messageMetaText: ui.text(theme.muted, 11, 16),
    messageBody: {
      color: theme.ink,
      fontFamily,
      ...textSizeStyle(scaled(14), Math.round(scaled(14) * lineHeightMultiplier(settings.lineHeight)))
    },
    replyDock: {
      gap: 6,
      backgroundColor: theme.surface,
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 16,
      paddingVertical: 9
    },
    replyLauncher: {
      minHeight: 48,
      alignItems: 'center',
      flexDirection: 'row',
      gap: 10,
      backgroundColor: theme.surface2,
      borderColor: theme.lineStrong,
      borderRadius: readerRadii.control,
      borderWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 14,
      paddingVertical: 6
    },
    replyLauncherBody: { flex: 1, minWidth: 0, alignItems: 'center', flexDirection: 'row', gap: 8 },
    replyLauncherTitle: {
      flex: 1,
      ...ui.text(theme.muted, 14, 20)
    },
    replyLauncherDraftText: {
      color: theme.ink
    },
    replyLauncherBadge: {
      backgroundColor: theme.primarySoft,
      borderRadius: readerRadii.badge,
      ...ui.text(theme.primary, 11, 16),
      fontWeight: '600',
      overflow: 'hidden',
      paddingHorizontal: 6,
      paddingVertical: 2
    },
    replyDisabledReason: {
      ...ui.text(theme.muted, 11, 16),
      marginTop: 5
    },
    readFailure: {
      alignItems: 'center',
      backgroundColor: theme.surface2,
      borderColor: alphaColor(theme.danger, theme.dark ? 0.4 : 0.24),
      borderRadius: readerRadii.content,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      padding: 10
    },
    readOnlyNotice: {
      backgroundColor: theme.surface2,
      borderRadius: readerRadii.content,
      paddingHorizontal: 12,
      paddingVertical: 10
    },
    topicActionDock: {
      backgroundColor: theme.surface,
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 12,
      paddingVertical: 9
    },
    topicActionButton: {
      minHeight: 48,
      justifyContent: 'center'
    },
    disabled: { opacity: 0.45 }
  });
}

import { StyleSheet } from 'react-native';
import { composerSheetContent, sheetLayer, sheetSurface } from '@/ui/sheets/styles';
import {
  actionTarget,
  avatarFrame,
  bodyColumn,
  bottomDivider,
  centered,
  centeredRow,
  fillSpace,
  flexBody,
  outlinedSurface,
  row,
  screenSurface,
  topDivider,
  wrappedRow
} from '@/ui/theme/layout';
import {
  alphaColor,
  createReaderTypography,
  createUiTypography,
  lineHeightMultiplier,
  readerRadii,
  type ReaderStyleSettings,
  type ReaderTheme,
  textSizeStyle
} from '@/ui/theme/tokens';

export function createNotificationStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const reading = createReaderTypography(settings);
  const bodyText = (points: number) => {
    const size = reading.size(points);
    return {
      color: theme.ink,
      fontFamily: reading.fontFamily,
      ...textSizeStyle(size, Math.round(size * lineHeightMultiplier(settings.lineHeight)))
    };
  };
  const ui = createUiTypography(settings);
  const hairlineBottom = bottomDivider(theme);
  const hairlineTop = topDivider(theme);
  return StyleSheet.create({
    screen: screenSurface(theme),
    listContent: { flexGrow: 1, backgroundColor: theme.surface, paddingBottom: 24 },
    placeholderAvatar: avatarFrame(32),
    toolbar: {
      gap: 0,
      backgroundColor: theme.surface,
      ...hairlineBottom,
      paddingHorizontal: 16,
      paddingTop: 0,
      paddingBottom: 0
    },
    categoryStrip: { minHeight: 48 },
    controlRow: { minHeight: 44, ...wrappedRow(8, 'space-between') },
    unreadControl: { minHeight: 44, ...row(7) },

    controlLabel: ui.weightedText('500', theme.ink, 13, 20),
    controlMeta: ui.text(theme.muted, 11, 16),
    sourceNotice: { gap: 6, ...hairlineBottom, paddingHorizontal: 16, paddingVertical: 8 },
    noticeGroup: { marginHorizontal: 16, marginTop: 12, marginBottom: 8 },
    noticeTitle: { ...ui.weightedText('600', theme.ink, 16), marginBottom: 4 },
    noticeRow: { minHeight: 52, ...row(12), paddingVertical: 9, ...hairlineBottom },
    noticeCopy: bodyColumn(3),
    noticeSite: ui.weightedText('500', theme.ink, 14, 20),
    sourceErrorText: fillSpace,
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
    rowBody: bodyColumn(4),
    actorRow: row(6),
    actorText: { flex: 1, ...ui.text(theme.ink, 13, 18) },
    actorName: { fontWeight: '500' },
    actionText: { color: theme.muted, fontWeight: '400' },
    unreadLabel: ui.weightedText('600', theme.primary, 11, 16),
    title: reading.weightedText('500', theme.ink, 15, 22),
    titleUnread: { fontWeight: '600' },
    preview: reading.text(theme.muted, 13, 20),
    meta: ui.text(theme.muted, 11, 16),
    centeredState: { alignItems: 'center', gap: 10, paddingHorizontal: 28, paddingVertical: 40 },
    stateActions: { ...centered, flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    stateTitle: { ...ui.weightedText('600', theme.ink, 15), textAlign: 'center' },
    stateText: { ...ui.text(theme.muted, 13, 20), textAlign: 'center' },
    footer: { minHeight: 56, ...centered, gap: 8, padding: 12 },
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

    settingsSection: hairlineTop,
    settingRow: { minHeight: 54, ...row(12), ...hairlineBottom, paddingVertical: 6 },
    settingBody: bodyColumn(2),
    settingLabel: ui.weightedText('600', theme.ink, 15, 21),
    settingMeta: ui.text(theme.muted, 12, 18),
    permissionBox: { gap: 8, ...outlinedSurface(theme, 'content', 'surface2'), padding: 12 },
    documentScreen: { backgroundColor: theme.surface },
    detailContent: { gap: 12, padding: 16, paddingBottom: 24 },
    conversationScreen: { backgroundColor: theme.surface2 },
    conversationContent: { flexGrow: 1, gap: 12, paddingHorizontal: 16, paddingTop: 8, paddingBottom: 12 },
    conversationContext: { minHeight: 24, ...wrappedRow(8, 'space-between') },
    conversationContextText: { flex: 1, ...ui.text(theme.muted, 11, 16) },
    conversationOriginal: { gap: 6, ...outlinedSurface(theme, 'content'), padding: 11 },

    detailHeaderContent: { gap: 12 },
    conversationSpacer: { flexGrow: 1 },
    conversationHistory: { minHeight: 48, ...centered, gap: 6 },
    detailHeader: { gap: 8, ...hairlineBottom, paddingBottom: 16 },
    detailActorRow: { minHeight: 48, ...row(10) },
    detailActorBody: bodyColumn(1),
    detailActorName: ui.weightedText('600', theme.ink, 13, 19),
    detailTitle: reading.weightedText('700', theme.ink, 18, 26),
    detailMeta: ui.text(theme.muted, 12, 18),
    detailBody: bodyText(15),
    detailLink: { color: theme.primary, fontWeight: '600' },
    noticeActions: { ...centeredRow, flexWrap: 'wrap', columnGap: 8, marginTop: 2 },
    noticeActionTarget: { ...actionTarget, maxWidth: '100%' },
    noticeAction: {
      minHeight: 32,
      ...row(6),
      paddingHorizontal: 10,
      paddingVertical: 5,
      backgroundColor: theme.surface2,
      borderRadius: readerRadii.control
    },
    noticeReplyAction: { backgroundColor: theme.primarySoft },
    noticeActionLabel: { flexShrink: 1, ...ui.weightedText('600', theme.ink, 12, 18) },
    noticeReplyActionLabel: { color: theme.accent },
    conversationNotice: { ...ui.text(theme.muted, 12, 18), textAlign: 'center' },
    detailViewport: fillSpace,
    latestMessageAction: { position: 'absolute', right: 12, bottom: 12, zIndex: 1 },
    detailRecovery: {
      ...wrappedRow(8),
      backgroundColor: theme.surface2,
      ...hairlineTop,
      paddingHorizontal: 16,
      paddingVertical: 8
    },
    messageRow: { alignItems: 'center', gap: 4 },
    messageRowMine: { alignItems: 'flex-end' },
    messageRowOther: { alignItems: 'flex-start' },
    messageBubble: {
      maxWidth: '86%',
      ...outlinedSurface(theme, 'surface'),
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
    messageAuthor: { flexShrink: 1, ...ui.weightedText('500', theme.muted, 11, 16) },
    messageMetaText: ui.text(theme.muted, 11, 16),
    messageBody: bodyText(14),
    replyDock: {
      gap: 6,
      backgroundColor: theme.surface,
      ...hairlineTop,
      paddingHorizontal: 16,
      paddingVertical: 9
    },
    replyLauncher: {
      minHeight: 48,
      ...row(10),
      backgroundColor: theme.surface2,
      borderColor: theme.lineStrong,
      borderRadius: readerRadii.control,
      borderWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 14,
      paddingVertical: 6
    },
    replyLauncherBody: { ...flexBody, ...row(8) },
    replyLauncherTitle: { flex: 1, ...ui.text(theme.muted, 14, 20) },
    replyLauncherDraftText: { color: theme.ink },
    replyLauncherBadge: {
      backgroundColor: theme.primarySoft,
      borderRadius: readerRadii.badge,
      ...ui.weightedText('600', theme.primary, 11, 16),
      overflow: 'hidden',
      paddingHorizontal: 6,
      paddingVertical: 2
    },
    replyDisabledReason: { ...ui.text(theme.muted, 11, 16), marginTop: 5 },
    readFailure: {
      ...wrappedRow(8),
      backgroundColor: theme.surface2,
      borderColor: alphaColor(theme.danger, theme.dark ? 0.4 : 0.24),
      borderRadius: readerRadii.content,
      borderWidth: StyleSheet.hairlineWidth,
      padding: 10
    },
    readOnlyNotice: {
      backgroundColor: theme.surface2,
      borderRadius: readerRadii.content,
      paddingHorizontal: 12,
      paddingVertical: 10
    },
    topicActionDock: { backgroundColor: theme.surface, ...hairlineTop, paddingHorizontal: 12, paddingVertical: 9 },
    topicActionButton: actionTarget,
    disabled: { opacity: 0.45 }
  });
}

export function createMessageReplyComposerSheetStyles(theme: ReaderTheme, _settings: ReaderStyleSettings) {
  return StyleSheet.create({
    background: sheetSurface(theme),
    container: sheetLayer,
    content: composerSheetContent,
    chatEditor: { padding: 16, gap: 12 },
    chatInput: { minHeight: 96, textAlignVertical: 'top' },
    chatActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8 },
    chatError: { color: theme.danger },
    chatStatus: { color: theme.muted }
  });
}

export function createNotificationContactTitleStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    title: { minHeight: 48, ...row(8), flexShrink: 1 },
    name: { ...ui.weightedText('600', theme.ink, 16, 23), flexShrink: 1 }
  });
}

import { StyleSheet } from 'react-native';
import {
  actionTarget,
  bottomDivider,
  centered,
  centeredRow,
  centeredTarget,
  fillSpace,
  flexBody,
  floatingMenu,
  outlinedSurface,
  row,
  screenSurface,
  topDivider,
  wrappedRow
} from '@/ui/theme/layout';
import {
  createReaderTypography,
  createUiTypography,
  fontFamilyValue,
  readerRadii,
  type ReaderStyleSettings,
  type ReaderTheme,
  replyNeutralColors,
  textSizeStyle
} from '@/ui/theme/tokens';

export function createStructuredReplyComposerStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    root: { alignSelf: 'stretch', backgroundColor: theme.surface, flex: 1, minHeight: 0, overflow: 'hidden' },
    header: { ...row(4), minHeight: 56, paddingHorizontal: 0, ...bottomDivider(theme) },
    headerBody: flexBody,
    replyHeader: { minHeight: 52, paddingHorizontal: 4, borderBottomWidth: 0 },
    replyOptions: bottomDivider(theme),
    replyButton: actionTarget,
    title: ui.weightedText('600', theme.ink, 15),
    modeSwitch: { ...centeredRow, ...outlinedSurface(theme, 'control', 'surface2'), padding: 2 },
    modeButton: { ...centeredTarget, borderRadius: readerRadii.control },
    modeButtonActive: { backgroundColor: theme.surface },
    editorFrame: { alignSelf: 'stretch', flex: 1, minHeight: 0, overflow: 'hidden' },
    webView: screenSurface(theme),
    message: { ...ui.text(theme.muted, 12), paddingHorizontal: 12, paddingTop: 7 },
    error: { color: theme.danger },
    uploadFeedback: { paddingHorizontal: 12, paddingVertical: 8 },
    footer: {
      ...row(4, 'flex-end'),
      ...topDivider(theme),
      height: 60,
      flexShrink: 0,
      paddingHorizontal: 12,
      paddingVertical: 6
    },
    footerBody: flexBody,
    metaText: ui.text(theme.muted, 11),
    rendererGone: { ...centered, flex: 1, gap: 12, padding: 24 }
  });
}

export function createComposerToolbarStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const editorBar = { height: 56, backgroundColor: theme.surface };
  return StyleSheet.create({
    root: {
      height: 58,
      flexShrink: 0,
      backgroundColor: theme.surface2,
      ...topDivider(theme),
      justifyContent: 'center'
    },
    topic: editorBar,
    yaohuoReply: editorBar,
    row: { alignItems: 'center', paddingHorizontal: 8, gap: 8 },
    yaohuoReplyRow: { gap: 2 },
    yaohuoTopicRow: { gap: 0, flexGrow: 1 },
    topicRow: { flex: 1, ...centeredRow, paddingHorizontal: 8 },
    button: { minWidth: 48, ...actionTarget, ...row(5), paddingHorizontal: 10, borderRadius: readerRadii.control },
    topicButton: fillSpace,
    yaohuoButton: { flexDirection: 'column', gap: 2, paddingHorizontal: 3 },
    yaohuoTopicButton: { flexGrow: 1 },
    yaohuoLabel: textSizeStyle(Math.round(11 * settings.uiFontScale)),
    selected: { backgroundColor: theme.primarySoft },
    disabled: { opacity: 0.45 },
    text: {
      color: theme.ink,
      fontFamily: fontFamilyValue(settings.uiFontFamily),
      ...textSizeStyle(Math.round(13 * Math.min(settings.uiFontScale, 1.15)))
    },
    selectedText: { color: theme.accent },
    overlay: { ...StyleSheet.absoluteFill, zIndex: 20 },
    menu: floatingMenu(theme, 4),
    menuItem: { minHeight: 48, paddingHorizontal: 14, paddingVertical: 10, ...row(8, 'space-between') }
  });
}

export function createYaohuoReplyComposerStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const reading = createReaderTypography(settings);
  const neutral = replyNeutralColors(theme);
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    composer: { gap: 10, paddingHorizontal: 16, paddingTop: 14, width: '100%' },
    titleRow: { ...centeredRow, justifyContent: 'space-between', minHeight: 40 },
    title: { flex: 1, ...ui.weightedText('600', theme.ink, 15) },
    input: {
      backgroundColor: theme.surface,
      borderColor: neutral.borderColor,
      borderRadius: readerRadii.control,
      borderWidth: StyleSheet.hairlineWidth,
      ...reading.text(theme.ink, 14, 21),
      maxHeight: 180,
      minHeight: 92,
      paddingHorizontal: 12,
      paddingVertical: 9,
      textAlignVertical: 'top'
    },
    actions: row(8, 'flex-end'),
    actionsWithTools: { justifyContent: 'space-between' },
    disabledReason: ui.text(theme.muted, 12, 18),
    error: ui.text(theme.danger, 12, 18),
    status: ui.text(theme.muted, 12, 18),
    pendingImageBanner: {
      ...wrappedRow(8, 'space-between'),
      ...neutral,
      borderRadius: readerRadii.control,
      borderWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 10,
      paddingVertical: 8
    },
    pendingImageText: { ...ui.text(theme.ink, 12, 18), flexShrink: 1 },
    pendingImageActions: row(6)
  });
}

export function createUploadFeedbackStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    row: row(8),
    content: { flex: 1, gap: 6 },
    label: ui.text(theme.ink, 13)
  });
}

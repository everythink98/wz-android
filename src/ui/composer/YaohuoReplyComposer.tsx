import { recordUserInteraction } from '@/platform/network/userPresence';
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { ScrollView as GestureScrollView } from 'react-native-gesture-handler';
import { Image as ExpoImage } from 'expo-image';
import { imageSourceFromUrl } from '@/platform/media/imageRequestSource';
import { useForumMediaRequestContext } from '@/platform/media/mediaSessionEpoch';
import {
  Bold,
  ChevronDown,
  Code,
  ImagePlus,
  Italic,
  Keyboard as KeyboardIcon,
  Link,
  Smile,
  Type,
  X,
  type LucideIcon
} from 'lucide-react-native';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import {
  createReaderFontSizer,
  createUiFontSizer,
  readerRadii,
  type ReaderStyleSettings,
  alphaColor,
  fontFamilyValue,
  type ReaderTheme,
  textSizeStyle
} from '@/ui/theme/tokens';
import { YAOHUO_FACE_ITEMS, yaohuoFaceImageUrl } from './expressionCatalogs';
import { createYaohuoComposerPanels } from './yaohuoComposerPanels';

type FormatAction = 'bold' | 'italic' | 'link' | 'image' | 'code';
type Selection = { start: number; end: number };

const FORMAT_ACTIONS: readonly { action: FormatAction; label: string; icon: LucideIcon }[] = [
  { action: 'bold', label: '粗体', icon: Bold },
  { action: 'italic', label: '斜体', icon: Italic },
  { action: 'link', label: '链接', icon: Link },
  { action: 'image', label: '图片', icon: ImagePlus },
  { action: 'code', label: '代码', icon: Code }
];

function selectedText(content: string, selection: Selection) {
  const start = Math.max(0, Math.min(selection.start, content.length));
  const end = Math.max(start, Math.min(selection.end, content.length));
  return content.slice(start, end);
}

function replaceSelection(content: string, selection: Selection, value: string) {
  const start = Math.max(0, Math.min(selection.start, content.length));
  const end = Math.max(start, Math.min(selection.end, content.length));
  return `${content.slice(0, start)}${value}${content.slice(end)}`;
}

function formatUbb(action: FormatAction, text: string) {
  switch (action) {
    case 'bold':
      return `[b]${text || '粗体'}[/b]`;
    case 'italic':
      return `[i]${text || '斜体'}[/i]`;
    case 'link':
      return `[url=https://]${text || '链接文字'}[/url]`;
    case 'image':
      return `[img]${text || 'https://'}[/img]`;
    case 'code':
      return `[code]${text || '代码'}[/code]`;
  }
}

function createStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const fontFamily = fontFamilyValue(settings.fontFamily);
  const scaled = createReaderFontSizer(settings);
  const neutral = theme.dark ? '#ffffff' : '#000000';
  const neutralSurface = alphaColor(neutral, theme.dark ? 0.06 : 0.035);
  const neutralBorder = alphaColor(neutral, theme.dark ? 0.12 : 0.09);
  const uiFontSize = createUiFontSizer(settings);
  const uiFontFamily = fontFamilyValue(settings.uiFontFamily);
  return StyleSheet.create({
    composer: { gap: 10, paddingHorizontal: 16, paddingTop: 14, width: '100%' },
    embedded: { flex: 1, minHeight: 0, gap: 0, paddingHorizontal: 0, paddingTop: 0 },
    embeddedInput: {
      flex: 1,
      maxHeight: undefined,
      borderRadius: 0,
      borderWidth: 0,
      paddingHorizontal: 16,
      paddingTop: 8,
      paddingBottom: 16,
      fontSize: scaled(15),
      lineHeight: scaled(24)
    },
    bodyLabel: {
      color: theme.muted,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(12), uiFontSize(18)),
      paddingHorizontal: 16,
      paddingTop: 12,
      paddingBottom: 4
    },
    bottomTools: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-around',
      minHeight: 56,
      paddingHorizontal: 8,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.line
    },
    embeddedToolbar: {
      flexGrow: 0,
      flexShrink: 0,
      maxHeight: 238,
      borderRadius: 0,
      borderWidth: 0,
      borderBottomWidth: StyleSheet.hairlineWidth,
      backgroundColor: theme.surface
    },
    titleRow: {
      alignItems: 'center',
      flexDirection: 'row',
      justifyContent: 'space-between',
      minHeight: 40
    },
    title: { flex: 1, color: theme.ink, fontFamily: uiFontFamily, ...textSizeStyle(uiFontSize(15)), fontWeight: '600' },
    toolbar: {
      backgroundColor: theme.surface2,
      borderColor: 'transparent',
      borderRadius: readerRadii.control,
      borderWidth: 0,
      minHeight: 44,
      width: '100%'
    },
    toolbarContent: { alignItems: 'center', flexDirection: 'row', gap: 6, padding: 6 },
    embeddedToolbarContent: { flexWrap: 'wrap', justifyContent: 'space-around', gap: 4, padding: 8 },
    selectedFace: {
      alignItems: 'center',
      alignSelf: 'flex-start',
      backgroundColor: neutralSurface,
      borderRadius: readerRadii.control,
      flexDirection: 'row',
      gap: 6,
      paddingHorizontal: 9,
      paddingVertical: 4
    },
    selectedFaceText: {
      color: theme.ink,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(12), uiFontSize(18)),
      fontWeight: '700'
    },
    selectedFaceImage: { height: 24, width: 24 },
    facePanel: {
      backgroundColor: neutralSurface,
      borderColor: neutralBorder,
      borderRadius: readerRadii.surface,
      borderWidth: StyleSheet.hairlineWidth,
      maxHeight: 238
    },
    faceGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, padding: 10 },
    faceChip: {
      alignItems: 'center',
      backgroundColor: theme.surface,
      borderColor: neutralBorder,
      borderRadius: readerRadii.control,
      borderWidth: StyleSheet.hairlineWidth,
      justifyContent: 'center',
      gap: 4,
      minHeight: 72,
      padding: 6,
      width: 64
    },
    faceChipActive: { backgroundColor: theme.mist, borderColor: theme.primary },
    faceText: { color: theme.ink, fontFamily: uiFontFamily, ...textSizeStyle(uiFontSize(12)), fontWeight: '500' },
    faceImage: { height: 36, width: 36 },
    input: {
      backgroundColor: theme.surface,
      borderColor: neutralBorder,
      borderRadius: readerRadii.control,
      borderWidth: StyleSheet.hairlineWidth,
      color: theme.ink,
      fontFamily,
      ...textSizeStyle(scaled(14), scaled(21)),
      maxHeight: 180,
      minHeight: 92,
      paddingHorizontal: 12,
      paddingVertical: 9,
      textAlignVertical: 'top'
    },
    actions: { alignItems: 'center', flexDirection: 'row', gap: 8, justifyContent: 'flex-end' },
    actionsWithTools: { justifyContent: 'space-between' },
    disabled: { opacity: 0.45 },
    disabledReason: {
      color: theme.muted,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(12), uiFontSize(18))
    },
    error: { color: theme.danger, fontFamily: uiFontFamily, ...textSizeStyle(uiFontSize(12), uiFontSize(18)) },
    status: { color: theme.muted, fontFamily: uiFontFamily, ...textSizeStyle(uiFontSize(12), uiFontSize(18)) },
    pendingImageBanner: {
      alignItems: 'center',
      backgroundColor: neutralSurface,
      borderColor: neutralBorder,
      borderRadius: readerRadii.control,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      justifyContent: 'space-between',
      paddingHorizontal: 10,
      paddingVertical: 8
    },
    pendingImageText: {
      color: theme.ink,
      flexShrink: 1,
      fontFamily: uiFontFamily,
      ...textSizeStyle(uiFontSize(12), uiFontSize(18))
    },
    pendingImageActions: { alignItems: 'center', flexDirection: 'row', gap: 6 }
  });
}

type InputHandle = {
  blur: () => void;
  focus: () => void;
  setSelection: (start: number, end: number) => void;
};

export function YaohuoReplyComposer({
  actionBusy,
  awaitKeyboardSettled,
  uploadingImage = false,
  closeLabel = '收起回复',
  content,
  disabledReason,
  error,
  face = '',
  faceMode = 'selection',
  focusSignal,
  format = 'ubb',
  insertUploadedMarkup,
  maxLength,
  pendingImageMarkup,
  inputAccessibilityLabel,
  placeholder = '输入回复内容',
  presentation = 'sheet',
  status,
  submitLabel = '发送回复',
  title = '回复',
  onContentChange,
  onDismissPendingImage,
  onFaceChange = () => undefined,
  onInsertPendingImage,
  onOpenChange,
  onPanelChange,
  onReturnToEditor,
  dismissPanels = false,
  onSubmit,
  onUploadImage,
  pendingImageRef
}: {
  actionBusy: boolean;
  awaitKeyboardSettled?: () => Promise<void>;
  uploadingImage?: boolean;
  closeLabel?: string;
  content: string;
  disabledReason?: string;
  error?: string;
  face?: string;
  faceMode?: 'selection' | 'inline';
  focusSignal?: number;
  format?: 'ubb' | 'plain-text';
  insertUploadedMarkup?: boolean;
  maxLength?: number;
  pendingImageMarkup?: string | null;
  inputAccessibilityLabel?: string;
  placeholder?: string;
  presentation?: 'sheet' | 'embedded';
  status?: string;
  submitLabel?: string;
  title?: string;
  onContentChange: (value: string) => boolean | void;
  onDismissPendingImage?: () => void;
  onFaceChange?: (value: string) => void;
  onInsertPendingImage?: (selection: Selection) => { cursor?: number } | void | unknown;
  onOpenChange?: (open: boolean) => void;
  dismissPanels?: boolean;
  // Includes keyboard handoff so the host keeps tool presentation stable until it settles.
  onPanelChange?: (active: boolean) => void;
  onReturnToEditor?: () => void;
  onSubmit?: () => void;
  onUploadImage?:
    | ((selection?: Selection) => void)
    | ((selection?: Selection) => Promise<string | { cursor?: number } | undefined | void>);
  pendingImageRef?: Ref<() => boolean>;
}) {
  const { styles, theme } = useReaderThemeStyles(createStyles);
  const mediaContext = useForumMediaRequestContext('yaohuo');
  const inputRef = useRef<InputHandle | null>(null);
  // Portal forwards parent props after the input's native change has committed.
  // Echo typing locally so TextInput never restores the preceding parent value.
  const [inputContent, setInputContent] = useState(content);
  const contentRef = useRef(content);
  const contentVersionRef = useRef(0);
  useLayoutEffect(() => {
    if (contentRef.current === content) return;
    contentVersionRef.current += 1;
    contentRef.current = content;
    setInputContent(content);
  }, [content]);
  // Let the IME own selection while composing; only toolbar actions move it.
  const selectionRef = useRef<Selection>({ start: content.length, end: content.length });
  const [panels] = useState(createYaohuoComposerPanels);
  const [panelView, setPanelView] = useState(panels.snapshot);
  const { panel, pending: panelPending } = panelView;
  const publishPanels = useCallback(() => setPanelView(panels.snapshot), [panels]);
  const cancelPanelRequest = useCallback(() => {
    panels.cancelPending();
    publishPanels();
  }, [panels, publishPanels]);
  const closePanels = useCallback(() => {
    panels.close();
    publishPanels();
  }, [panels, publishPanels]);
  useLayoutEffect(() => {
    if (actionBusy || disabledReason || dismissPanels) cancelPanelRequest();
  }, [actionBusy, cancelPanelRequest, disabledReason, dismissPanels]);
  useLayoutEffect(() => {
    cancelPanelRequest();
  }, [cancelPanelRequest, format, presentation]);
  useEffect(() => {
    if (dismissPanels) {
      closePanels();
      inputRef.current?.blur();
    }
  }, [closePanels, dismissPanels]);
  const panelActive = panelPending || panel !== null;
  useLayoutEffect(() => {
    onPanelChange?.(panelActive);
  }, [panelActive, onPanelChange]);
  const [imagePending, setImagePending] = useState<'keyboard' | 'upload' | null>(null);
  const [imageError, setImageError] = useState('');
  const [localImageStatus, setLocalImageStatus] = useState('');
  const [localPendingImage, setLocalPendingImage] = useState<string | null>(null);
  const imageRequestRef = useRef<{ version: number } | null>(null);
  useImperativeHandle(pendingImageRef, () => () => imageRequestRef.current !== null, []);
  const uploadAllowed = useCommittedRef(!actionBusy && !disabledReason);
  useLayoutEffect(() => {
    contentVersionRef.current += 1;
    setLocalPendingImage(null);
    setLocalImageStatus('');
  }, [format, presentation]);
  useLayoutEffect(
    () => () => {
      imageRequestRef.current = null;
      panels.cancelPending();
    },
    [panels]
  );
  const inputBusy = actionBusy || Boolean(imagePending);
  const displayError = error || imageError;
  const displayStatus = imageError ? '' : status || localImageStatus;
  const activePendingImage = pendingImageMarkup !== undefined ? pendingImageMarkup : localPendingImage;
  const selectedFaceLabel = YAOHUO_FACE_ITEMS.find((item) => item.value === face)?.label;
  const toolbarActions = FORMAT_ACTIONS.filter(
    (item) => item.action !== 'image' || (Boolean(onUploadImage) && presentation !== 'embedded')
  );

  const focusAtSelection = useCallback(
    (next?: Selection) => {
      cancelPanelRequest();
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        if (next) inputRef.current?.setSelection(next.start, next.end);
      });
    },
    [cancelPanelRequest]
  );
  const changeContent = useCallback(
    (value: string) => {
      if (onContentChange(value) === false) return;
      contentVersionRef.current += 1;
      contentRef.current = value;
      setInputContent(value);
    },
    [onContentChange]
  );
  const shouldInsertUploadedMarkup = insertUploadedMarkup ?? presentation === 'embedded';
  const insertLocalMarkup = (markup: string, original: string, selection: Selection) => {
    const next = replaceSelection(original, selection, markup);
    if (maxLength && next.replace(/\r\n?/g, '\n').length > maxLength) {
      setLocalPendingImage(markup);
      setLocalImageStatus('');
      setImageError(`图片已上传，正文超出 ${maxLength} 字暂未插入`);
      return false;
    }
    changeContent(next);
    const cursor = Math.max(0, Math.min(selection.start, original.length)) + markup.length;
    selectionRef.current = { start: cursor, end: cursor };
    setLocalPendingImage(null);
    setImageError('');
    setLocalImageStatus('图片已插入草稿');
    return true;
  };
  const handleInsertPendingImage = () => {
    if (!activePendingImage || inputBusy || disabledReason) return;
    if (onInsertPendingImage) {
      const outcome = onInsertPendingImage({ ...selectionRef.current });
      if (outcome && typeof outcome === 'object' && 'cursor' in outcome && typeof outcome.cursor === 'number') {
        selectionRef.current = { start: outcome.cursor, end: outcome.cursor };
      }
      return;
    }
    insertLocalMarkup(activePendingImage, contentRef.current, { ...selectionRef.current });
  };
  const handleDismissPendingImage = () => {
    if (inputBusy) return;
    if (onDismissPendingImage) {
      onDismissPendingImage();
      return;
    }
    setLocalPendingImage(null);
    setImageError('');
    setLocalImageStatus('');
  };
  const uploadAtSelection = async () => {
    if (!onUploadImage || actionBusy || disabledReason || imageRequestRef.current || panels.pending) return;
    const request = { version: contentVersionRef.current };
    const original = contentRef.current;
    const selection = { ...selectionRef.current };
    if (maxLength && original.replace(/\r\n?/g, '\n').length >= maxLength) {
      setLocalImageStatus('');
      setImageError(`内容不能超过 ${maxLength} 字，请精简后再插入图片。`);
      return;
    }
    imageRequestRef.current = request;
    setImagePending('keyboard');
    setImageError('');
    setLocalImageStatus('');
    try {
      if (!awaitKeyboardSettled) throw new Error('当前入口尚未准备好图片选择');
      await awaitKeyboardSettled();
      if (imageRequestRef.current !== request || !uploadAllowed.current) return;
      if (contentVersionRef.current !== request.version || contentRef.current !== original)
        throw new Error('正文已变化，请重新选择图片。');
      inputRef.current?.blur();
      setImagePending('upload');
      const result = await onUploadImage(selection);
      if (
        !shouldInsertUploadedMarkup &&
        result &&
        typeof result === 'object' &&
        'cursor' in result &&
        typeof result.cursor === 'number'
      ) {
        selectionRef.current = { start: result.cursor, end: result.cursor };
        return;
      }
      if (!shouldInsertUploadedMarkup) return;
      if (imageRequestRef.current !== request || typeof result !== 'string' || !result.trim()) return;
      if (contentVersionRef.current !== request.version || contentRef.current !== original) {
        setLocalPendingImage(result);
        setImageError('正文已变化，未自动插入图片。');
        return;
      }
      insertLocalMarkup(result, original, selection);
    } catch (cause) {
      if (imageRequestRef.current === request)
        setImageError(cause instanceof Error ? cause.message : '图片上传失败，请重试');
    } finally {
      if (imageRequestRef.current === request) {
        imageRequestRef.current = null;
        setImagePending(null);
      }
    }
  };
  const togglePanel = async (nextPanel: 'face' | 'format') => {
    if (actionBusy || disabledReason || imageRequestRef.current || panels.pending) return;
    if (panel === nextPanel) {
      closePanels();
      return;
    }
    const request = panels.begin(nextPanel);
    if (!request) return;
    publishPanels();
    setImageError('');
    try {
      if (!awaitKeyboardSettled) throw new Error('当前入口尚未准备好面板切换');
      await awaitKeyboardSettled();
      if (!panels.owns(request) || !uploadAllowed.current) return;
      inputRef.current?.blur();
      panels.opened(request);
      publishPanels();
    } catch (cause) {
      if (panels.owns(request)) setImageError(cause instanceof Error ? cause.message : '键盘尚未收起，请重试');
    } finally {
      if (panels.owns(request)) cancelPanelRequest();
    }
  };
  const applyFormat = (action: FormatAction) => {
    if (imageRequestRef.current || panels.pending) return;
    panels.dismissFaces();
    publishPanels();
    if (action === 'image' && onUploadImage) {
      void uploadAtSelection();
      return;
    }
    const replacement = formatUbb(action, selectedText(contentRef.current, selectionRef.current));
    const next = replaceSelection(contentRef.current, selectionRef.current, replacement);
    const cursor = Math.max(0, Math.min(selectionRef.current.start, contentRef.current.length)) + replacement.length;
    changeContent(next);
    selectionRef.current = { start: cursor, end: cursor };
    if (panel !== 'format') focusAtSelection({ start: cursor, end: cursor });
  };

  useEffect(() => {
    if (focusSignal) focusAtSelection();
  }, [focusAtSelection, focusSignal]);

  const formatTools =
    format === 'ubb' && (presentation !== 'embedded' || panel === 'format') ? (
      <GestureScrollView
        testID="yaohuo-reply-composer-toolbar"
        horizontal={presentation !== 'embedded'}
        nestedScrollEnabled
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        style={[styles.toolbar, presentation === 'embedded' && styles.embeddedToolbar]}
        contentContainerStyle={[styles.toolbarContent, presentation === 'embedded' && styles.embeddedToolbarContent]}
      >
        {presentation !== 'embedded' ? (
          <IconButton
            icon={Smile}
            active={panel === 'face'}
            iconOnly
            iconSize={20}
            label="表情"
            disabled={inputBusy}
            onPress={() => void togglePanel('face')}
          />
        ) : null}
        {toolbarActions.map((item) => (
          <IconButton
            key={item.action}
            icon={item.icon}
            iconOnly
            iconSize={20}
            label={item.label}
            disabled={inputBusy}
            onPress={() => applyFormat(item.action)}
          />
        ))}
      </GestureScrollView>
    ) : null;
  const facePanel =
    panel === 'face' ? (
      <GestureScrollView
        nestedScrollEnabled
        style={styles.facePanel}
        contentContainerStyle={styles.faceGrid}
        keyboardShouldPersistTaps="handled"
      >
        {YAOHUO_FACE_ITEMS.filter((item) => faceMode === 'selection' || item.value).map((item) => (
          <Pressable
            key={item.value || 'empty'}
            accessibilityRole="button"
            accessibilityLabel={item.label}
            accessibilityState={{ selected: faceMode === 'selection' && item.value === face }}
            disabled={inputBusy}
            style={[styles.faceChip, item.value === face && styles.faceChipActive, inputBusy && styles.disabled]}
            onPress={() => {
              if (faceMode === 'inline') {
                const replacement = formatUbb('image', yaohuoFaceImageUrl(item.value));
                const next = replaceSelection(contentRef.current, selectionRef.current, replacement);
                const cursor =
                  Math.max(0, Math.min(selectionRef.current.start, contentRef.current.length)) + replacement.length;
                changeContent(next);
                selectionRef.current = { start: cursor, end: cursor };
              } else onFaceChange(item.value);
            }}
          >
            {item.value ? (
              <ExpoImage
                accessible={false}
                cachePolicy="memory-disk"
                contentFit="contain"
                source={imageSourceFromUrl(yaohuoFaceImageUrl(item.value), { mediaContext })}
                style={styles.faceImage}
                testID={`yaohuo-face-preview-${item.value}`}
              />
            ) : null}
            <Text style={styles.faceText}>{item.label}</Text>
          </Pressable>
        ))}
      </GestureScrollView>
    ) : null;

  return (
    <View style={[styles.composer, presentation === 'embedded' && styles.embedded]}>
      {presentation !== 'embedded' ? (
        <View style={styles.titleRow}>
          <Text style={styles.title}>{title}</Text>
          <IconButton
            ghost
            iconOnly
            icon={ChevronDown}
            label={closeLabel}
            disabled={actionBusy}
            onPress={() => {
              closePanels();
              onOpenChange?.(false);
            }}
          />
        </View>
      ) : null}
      {face && selectedFaceLabel ? (
        <View style={styles.selectedFace}>
          <ExpoImage
            accessible={false}
            cachePolicy="memory-disk"
            contentFit="contain"
            source={imageSourceFromUrl(yaohuoFaceImageUrl(face), { mediaContext })}
            style={styles.selectedFaceImage}
            testID="yaohuo-selected-face-preview"
          />
          <Text style={styles.selectedFaceText}>表情：{selectedFaceLabel}</Text>
          <IconButton
            ghost
            iconOnly
            tiny
            icon={X}
            label="清除表情"
            disabled={inputBusy}
            onPress={() => onFaceChange('')}
          />
        </View>
      ) : null}
      {disabledReason ? <Text style={styles.disabledReason}>{disabledReason}</Text> : null}
      {displayError ? (
        <Text accessibilityLiveRegion="polite" style={styles.error}>
          {displayError}
        </Text>
      ) : null}
      {displayStatus ? (
        <Text accessibilityLiveRegion="polite" style={styles.status}>
          {displayStatus}
        </Text>
      ) : null}
      {activePendingImage ? (
        <View testID="yaohuo-pending-image-banner" style={styles.pendingImageBanner}>
          <Text style={styles.pendingImageText}>已保留上传图片，精简正文后可直接插入</Text>
          <View style={styles.pendingImageActions}>
            <AppButton
              compact
              variant="ghost"
              label="放弃图片"
              disabled={inputBusy}
              onPress={handleDismissPendingImage}
            />
            <AppButton
              compact
              variant="solid"
              label="插入已上传图片"
              disabled={inputBusy || Boolean(disabledReason)}
              onPress={handleInsertPendingImage}
            />
          </View>
        </View>
      ) : null}
      <TextInput
        ref={(node) => {
          inputRef.current = node ? (node as InputHandle) : null;
        }}
        accessibilityLabel={inputAccessibilityLabel}
        editable={!actionBusy && imagePending !== 'upload' && !disabledReason}
        multiline
        scrollEnabled
        style={[styles.input, presentation === 'embedded' && styles.embeddedInput]}
        value={inputContent}
        placeholder={placeholder}
        placeholderTextColor={theme.muted}
        cursorColor={theme.primary}
        selectionColor={theme.primarySoft}
        selectionHandleColor={theme.primary}
        onChange={recordUserInteraction}
        onChangeText={changeContent}
        onFocus={() => {
          if (panelActive && !inputBusy && !disabledReason && !dismissPanels) onReturnToEditor?.();
          closePanels();
        }}
        onSelectionChange={(event) => {
          const { start, end } = event.nativeEvent.selection;
          selectionRef.current = { start: Math.min(start, end), end: Math.max(start, end) };
        }}
      />
      {presentation === 'embedded' ? (
        <View testID="yaohuo-embedded-toolbar" style={styles.bottomTools}>
          {onUploadImage ? (
            <IconButton
              icon={ImagePlus}
              iconOnly
              iconSize={22}
              label={imagePending ? '上传中…' : '图片'}
              disabled={inputBusy}
              onPress={() => applyFormat('image')}
            />
          ) : null}
          <IconButton
            icon={Smile}
            active={panel === 'face'}
            iconOnly
            iconSize={22}
            label="表情"
            disabled={inputBusy}
            onPress={() => void togglePanel('face')}
          />
          <IconButton
            icon={Type}
            active={panel === 'format'}
            iconOnly
            iconSize={22}
            label="文字格式"
            disabled={inputBusy}
            onPress={() => void togglePanel('format')}
          />
          <IconButton
            icon={KeyboardIcon}
            iconOnly
            iconSize={22}
            label="输入正文"
            disabled={inputBusy}
            onPress={() => {
              if (panelPending && !disabledReason && !dismissPanels) onReturnToEditor?.();
              focusAtSelection(selectionRef.current);
            }}
          />
        </View>
      ) : null}
      {formatTools}
      {facePanel}
      {presentation !== 'embedded' ? (
        <View style={[styles.actions, format === 'plain-text' && onUploadImage ? styles.actionsWithTools : null]}>
          {format === 'plain-text' && onUploadImage ? (
            <IconButton
              icon={ImagePlus}
              iconOnly
              iconSize={20}
              label={imagePending || uploadingImage ? '上传中…' : '图片'}
              disabled={inputBusy}
              onPress={() => void uploadAtSelection()}
            />
          ) : null}
          <AppButton
            minWidth={84}
            label={actionBusy ? (uploadingImage ? '上传中' : '发送中') : submitLabel}
            loading={actionBusy}
            variant={content.trim() ? 'solid' : 'default'}
            disabled={inputBusy || Boolean(disabledReason) || !content.trim()}
            onPress={() => onSubmit?.()}
          />
        </View>
      ) : null}
    </View>
  );
}

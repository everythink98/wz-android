import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TextInput, type TextInputInstance, View } from 'react-native';
import { ChevronDown, ImagePlus } from 'lucide-react-native';
import type { UploadProgressEvent } from '@/platform/network/request';
import { recordUserInteraction } from '@/platform/network/userPresence';
import { UploadFeedback } from './UploadFeedback';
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

type Selection = { start: number; end: number };

function replaceSelection(content: string, selection: Selection, value: string) {
  const start = Math.max(0, Math.min(selection.start, content.length));
  const end = Math.max(start, Math.min(selection.end, content.length));
  return `${content.slice(0, start)}${value}${content.slice(end)}`;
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
    titleRow: {
      alignItems: 'center',
      flexDirection: 'row',
      justifyContent: 'space-between',
      minHeight: 40
    },
    title: { flex: 1, color: theme.ink, fontFamily: uiFontFamily, ...textSizeStyle(uiFontSize(15)), fontWeight: '600' },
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

export function YaohuoReplyComposer({
  actionBusy,
  awaitKeyboardSettled,
  uploadingImage = false,
  uploadProgress,
  onCancelUpload,
  content,
  disabledReason,
  error,
  focusSignal,
  maxLength,
  pendingImageMarkup,
  status,
  onContentChange,
  onDismissPendingImage,
  onInsertPendingImage,
  onClose,
  onSubmit,
  onUploadImage
}: {
  actionBusy: boolean;
  awaitKeyboardSettled?: () => Promise<void>;
  uploadingImage?: boolean;
  uploadProgress?: UploadProgressEvent | null;
  onCancelUpload?: () => void;
  content: string;
  disabledReason?: string;
  error?: string;
  focusSignal?: number;
  maxLength?: number;
  pendingImageMarkup?: string | null;
  status?: string;
  onContentChange: (value: string) => boolean | void;
  onDismissPendingImage?: () => void;
  onInsertPendingImage?: (selection: Selection) => unknown;
  onClose?: () => void;
  onSubmit?: () => void;
  onUploadImage?: (selection: Selection) => unknown;
}) {
  const { styles, theme } = useReaderThemeStyles(createStyles);
  const inputRef = useRef<TextInputInstance>(null);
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
  const selectionRef = useRef<Selection>({ start: content.length, end: content.length });
  const [imagePending, setImagePending] = useState<'keyboard' | 'upload' | null>(null);
  const [imageError, setImageError] = useState('');
  const [localImageStatus, setLocalImageStatus] = useState('');
  const [localPendingImage, setLocalPendingImage] = useState<string | null>(null);
  const activePendingImage = pendingImageMarkup !== undefined ? pendingImageMarkup : localPendingImage;
  const imageRequestRef = useRef<{ version: number } | null>(null);
  const uploadAllowed = useCommittedRef(!actionBusy && !disabledReason && !activePendingImage);
  useLayoutEffect(
    () => () => {
      imageRequestRef.current = null;
    },
    []
  );
  useEffect(() => {
    if (focusSignal) requestAnimationFrame(() => inputRef.current?.focus());
  }, [focusSignal]);
  const inputBusy = actionBusy || Boolean(imagePending);
  const displayError = error || imageError;
  const displayStatus = imageError ? '' : status || localImageStatus;

  const changeContent = useCallback(
    (value: string) => {
      if (onContentChange(value) === false) return;
      contentVersionRef.current += 1;
      contentRef.current = value;
      setInputContent(value);
    },
    [onContentChange]
  );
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
    if (!onUploadImage || !uploadAllowed.current || imageRequestRef.current) return;
    const request = { version: contentVersionRef.current };
    const original = contentRef.current;
    const selection = { ...selectionRef.current };
    const unselected = replaceSelection(original, selection, '');
    if (maxLength && unselected.replace(/\r\n?/g, '\n').length >= maxLength) {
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
      if (onInsertPendingImage) {
        if (result && typeof result === 'object' && 'cursor' in result && typeof result.cursor === 'number') {
          selectionRef.current = { start: result.cursor, end: result.cursor };
        }
        return;
      }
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

  return (
    <View style={styles.composer}>
      <View style={styles.titleRow}>
        <Text style={styles.title}>回复私信</Text>
        <IconButton
          ghost
          iconOnly
          icon={ChevronDown}
          label="取消"
          disabled={actionBusy && !uploadingImage}
          onPress={() => onClose?.()}
        />
      </View>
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
        ref={inputRef}
        accessibilityLabel="私信回复内容"
        editable={!actionBusy && imagePending !== 'upload' && !disabledReason}
        multiline
        scrollEnabled
        style={styles.input}
        value={inputContent}
        placeholder="输入回复内容"
        placeholderTextColor={theme.muted}
        cursorColor={theme.primary}
        selectionColor={theme.primarySoft}
        selectionHandleColor={theme.primary}
        onChange={recordUserInteraction}
        onChangeText={changeContent}
        onSelectionChange={(event) => {
          const { start, end } = event.nativeEvent.selection;
          selectionRef.current = { start: Math.min(start, end), end: Math.max(start, end) };
        }}
      />
      <UploadFeedback progress={uploadProgress} onCancel={onCancelUpload} />
      <View style={[styles.actions, onUploadImage ? styles.actionsWithTools : null]}>
        {onUploadImage ? (
          <IconButton
            icon={ImagePlus}
            iconOnly
            iconSize={20}
            label={imagePending || uploadingImage ? '上传中…' : '图片'}
            disabled={inputBusy || Boolean(disabledReason) || Boolean(activePendingImage)}
            onPress={() => void uploadAtSelection()}
          />
        ) : null}
        <AppButton
          minWidth={84}
          label={actionBusy ? (uploadingImage ? '上传中' : '发送中') : '发送回复'}
          loading={actionBusy}
          variant={content.trim() ? 'solid' : 'default'}
          disabled={inputBusy || Boolean(disabledReason) || !content.trim()}
          onPress={() => onSubmit?.()}
        />
      </View>
    </View>
  );
}

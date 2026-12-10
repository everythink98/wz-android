import { useEffect, useRef, useState, type ComponentRef, type Ref } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { Source } from '@/domain/forum/models';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import { YaohuoReplyComposer } from '@/ui/composer/YaohuoReplyComposer';
import { AppButton } from '@/ui/controls/ButtonControls';
import { AppTextInput } from '@/ui/controls/InputControls';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { ComposerBottomSheet } from '@/ui/sheets/ComposerBottomSheet';
import type { ComposerDismissal } from '@/ui/sheets/composerDismissal';
import { type ComposerCloseRequest, useComposerDismissal } from '@/ui/sheets/useComposerDismissal';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { readerRadii, type ReaderStyleSettings, type ReaderTheme } from '@/ui/theme/tokens';
import { StructuredReplyComposer, type StructuredReplyComposerHandle } from '@/ui/composer/StructuredReplyComposer';
import type {
  ComposerPresentation,
  ComposerSnapshot,
  ComposerSubmissionSettlement,
  PendingNodeSeekPoll
} from '@/domain/forum/structuredComposer';
import type { LinuxDoTemplate } from '@/domain/forum/topicComposer';
import type { LinuxDoPollCapabilities } from '@/domain/forum/linuxDoPoll';
import type { UploadProgressEvent } from '@/platform/network/request';

function createStyles(theme: ReaderTheme, _settings: ReaderStyleSettings) {
  return StyleSheet.create({
    background: {
      backgroundColor: theme.surface,
      borderTopLeftRadius: readerRadii.sheet,
      borderTopRightRadius: readerRadii.sheet
    },
    container: { zIndex: 30, elevation: 30 },
    content: { alignItems: 'stretch', paddingHorizontal: 0, paddingTop: 0 },
    chatEditor: { padding: 16, gap: 12 },
    chatInput: { minHeight: 96, textAlignVertical: 'top' },
    chatActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8 },
    chatError: { color: theme.danger },
    chatStatus: { color: theme.muted }
  });
}

function ChatReplyEditor({
  busy,
  content,
  disabledReason,
  error,
  focusSignal,
  status,
  onChangeContent,
  onClose,
  onSubmit
}: {
  busy: boolean;
  content: string;
  disabledReason?: string;
  error?: string;
  focusSignal: number;
  status?: string;
  onChangeContent: (value: string) => void;
  onClose: () => void;
  onSubmit: () => unknown;
}) {
  const { styles } = useReaderThemeStyles(createStyles);
  const input = useRef<ComponentRef<typeof AppTextInput>>(null);
  const editable = !busy && !disabledReason;
  const canSubmit = editable && Boolean(content.trim());
  const editableRef = useCommittedRef(editable);
  useEffect(() => {
    if (focusSignal && editableRef.current) input.current?.focus();
  }, [editableRef, focusSignal]);
  return (
    <View style={styles.chatEditor}>
      {disabledReason ? (
        <Text style={styles.chatStatus} accessibilityLiveRegion="polite">
          {disabledReason}
        </Text>
      ) : null}
      {error ? (
        <Text style={styles.chatError} accessibilityLiveRegion="polite">
          {error}
        </Text>
      ) : null}
      {status ? (
        <Text style={styles.chatStatus} accessibilityLiveRegion="polite">
          {status}
        </Text>
      ) : null}
      <AppTextInput
        ref={input}
        accessibilityLabel="聊天回复内容"
        editable={editable}
        inputStyle={styles.chatInput}
        multiline
        value={content}
        onChangeText={editable ? onChangeContent : undefined}
      />
      <View style={styles.chatActions}>
        <AppButton variant="ghost" label="取消" onPress={onClose} />
        <AppButton
          label="发送回复"
          loading={busy}
          disabled={!canSubmit}
          onPress={() => {
            if (canSubmit) onSubmit();
          }}
        />
      </View>
    </View>
  );
}

export function MessageReplyComposerSheet({
  busy,
  uploadingImage = false,
  closeRequestRef,
  content,
  conversationId,
  dismissal,
  editorEpoch,
  disabledReason,
  discourseEmojiUrls,
  error,
  format,
  maxLength,
  nodeSeekMemberId,
  pendingNodeSeekPolls = [],
  pendingImageMarkup,
  routeActive = true,
  source,
  status,
  uploadProgress,
  onCancelUpload,
  visible,
  onBackAfterClose,
  onChangeContent,
  onClose,
  onDismissPendingImage,
  onInsertPendingImage,
  onLoadLinuxDoPollCapabilities,
  onResolveLinuxDoUpload,
  onLoadLinuxDoTemplates,
  onSnapshot,
  onSubmit,
  onUploadImage,
  onUseLinuxDoTemplate
}: {
  busy: boolean;
  uploadingImage?: boolean;
  closeRequestRef?: Ref<ComposerCloseRequest>;
  content: string;
  conversationId: string;
  dismissal?: ComposerDismissal;
  editorEpoch?: number;
  disabledReason?: string;
  discourseEmojiUrls?: DiscourseEmojiUrlMap;
  error?: string;
  format: 'markdown' | 'plain-text';
  maxLength?: number;
  nodeSeekMemberId?: string;
  pendingNodeSeekPolls?: PendingNodeSeekPoll[];
  pendingImageMarkup?: string | null;
  routeActive?: boolean;
  source: Source;
  status?: string;
  uploadProgress?: UploadProgressEvent;
  onCancelUpload?: () => void;
  visible: boolean;
  onBackAfterClose?: () => void;
  onChangeContent: (content: string) => void;
  onClose: () => void;
  onDismissPendingImage?: () => void;
  onInsertPendingImage?: (selection?: { start: number; end: number }) => unknown;
  onSubmit: (snapshot?: ComposerSnapshot, settleSubmission?: ComposerSubmissionSettlement) => unknown;
  onSnapshot?: (snapshot: ComposerSnapshot) => void;
  onUploadImage?: (selection?: { start: number; end: number }) => unknown;
  onLoadLinuxDoPollCapabilities?: () => Promise<LinuxDoPollCapabilities>;
  onResolveLinuxDoUpload?: (shortUrl: string) => Promise<string>;
  onLoadLinuxDoTemplates?: () => Promise<LinuxDoTemplate[]>;
  onUseLinuxDoTemplate?: (id: string) => Promise<void>;
}) {
  const { styles, theme } = useReaderThemeStyles(createStyles);
  const structured = format === 'markdown' && (source === 'linuxdo' || source === 'nodeseek');
  const structuredRef = useRef<StructuredReplyComposerHandle>(null);
  const openingKey = JSON.stringify([source, conversationId, format]);
  const {
    close,
    backDuringClose,
    closing,
    error: closeError,
    closeWithConfirmedDraft,
    onPendingBodyChange
  } = useComposerDismissal({
    owner: dismissal,
    document: openingKey,
    editor: structuredRef,
    visible,
    routeActive,
    closeRequestRef,
    onCloseStart: onCancelUpload,
    onClose,
    onBackAfterClose
  });
  const [presentation, setPresentation] = useState<ComposerPresentation>('sheet');
  useEffect(() => {
    if (!routeActive && visible) close();
  }, [close, openingKey, routeActive, visible]);
  return (
    <ComposerBottomSheet
      active={routeActive}
      backgroundStyle={styles.background}
      containerStyle={styles.container}
      contentStyle={styles.content}
      dark={theme.dark}
      dismissing={closing}
      fixedContent={structured}
      presentation={presentation}
      visible={visible}
      onBackDuringClose={onBackAfterClose ? backDuringClose : undefined}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      onPresentationChange={setPresentation}
    >
      {(focusSignal, awaitKeyboardSettled) =>
        structured ? (
          <StructuredReplyComposer
            key={editorEpoch}
            ref={structuredRef}
            actionBusy={busy}
            mediaBusy={uploadingImage}
            closeLabel="取消"
            content={content}
            disabledReason={disabledReason}
            discourseEmojiUrls={discourseEmojiUrls}
            error={closeError ?? error}
            focusSignal={focusSignal}
            intent={{ kind: 'private-message', site: source, conversationId }}
            nodeSeekMemberId={nodeSeekMemberId}
            pendingNodeSeekPolls={pendingNodeSeekPolls}
            presentation={presentation}
            status={status}
            uploadProgress={uploadProgress}
            onCancelUpload={onCancelUpload}
            submitLabel="发送回复"
            title="回复私信"
            visible={visible && routeActive && !closing}
            onLoadLinuxDoPollCapabilities={onLoadLinuxDoPollCapabilities}
            onResolveLinuxDoUpload={onResolveLinuxDoUpload}
            onLoadLinuxDoTemplates={onLoadLinuxDoTemplates}
            onOpenChange={(open) => {
              if (!open) close();
            }}
            onCloseWithConfirmedDraft={closeWithConfirmedDraft}
            onPendingBodyChange={onPendingBodyChange}
            onPresentationChange={setPresentation}
            onSnapshot={(snapshot) => {
              onChangeContent(snapshot.markdown);
              onSnapshot?.(snapshot);
            }}
            onSubmit={onSubmit}
            onUploadImage={onUploadImage ? () => onUploadImage() : undefined}
            awaitKeyboardSettled={awaitKeyboardSettled}
            onUseLinuxDoTemplate={onUseLinuxDoTemplate}
          />
        ) : source === 'linuxdo' && format === 'plain-text' ? (
          <ChatReplyEditor
            key={editorEpoch}
            busy={busy}
            content={content}
            disabledReason={disabledReason}
            error={closeError ?? error}
            focusSignal={focusSignal}
            status={status}
            onChangeContent={onChangeContent}
            onClose={() => close()}
            onSubmit={() => onSubmit()}
          />
        ) : source === 'yaohuo' && format === 'plain-text' ? (
          <YaohuoReplyComposer
            key={editorEpoch}
            actionBusy={busy}
            uploadingImage={uploadingImage}
            uploadProgress={uploadProgress}
            onCancelUpload={onCancelUpload}
            content={content}
            disabledReason={disabledReason}
            error={error}
            focusSignal={focusSignal}
            maxLength={maxLength}
            pendingImageMarkup={pendingImageMarkup}
            status={status}
            onContentChange={onChangeContent}
            onDismissPendingImage={onDismissPendingImage}
            onInsertPendingImage={onInsertPendingImage}
            onClose={() => close()}
            onSubmit={() => onSubmit()}
            onUploadImage={onUploadImage}
            awaitKeyboardSettled={awaitKeyboardSettled}
          />
        ) : null
      }
    </ComposerBottomSheet>
  );
}

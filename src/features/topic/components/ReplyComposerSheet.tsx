import { useCallback, useEffect, useMemo, useRef, useState, type Ref } from 'react';
import * as Clipboard from 'expo-clipboard';
import { Pressable, ScrollView, StyleSheet, Text, ToastAndroid, View } from 'react-native';
import { CheckSquare, Square, X } from 'lucide-react-native';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import type { TopicStyles } from '../styles';
import type { ReplyComposerIntent } from '../useTopicSessionController';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import { readerRadii, type ReaderTheme } from '@/ui/theme/tokens';
import type { Source } from '@/domain/forum/models';
import type { YaohuoEmoji, YaohuoMention } from '@/domain/forum/yaohuoUbbDocument';
import { UNKNOWN_UPLOAD_MESSAGE } from '@/platform/network/uploadOutcome';
import { ComposerBottomSheet } from '@/ui/sheets/ComposerBottomSheet';
import type { ComposerDismissal } from '@/ui/sheets/composerDismissal';
import { useComposerDismissal } from '@/ui/sheets/useComposerDismissal';
import { StructuredReplyComposer, type StructuredReplyComposerHandle } from '@/ui/composer/StructuredReplyComposer';
import type {
  ComposerIntent,
  ComposerPresentation,
  ComposerSnapshot,
  ComposerSubmissionSettlement,
  PendingNodeSeekPoll
} from '@/domain/forum/structuredComposer';
import type { LinuxDoTemplate } from '@/domain/forum/topicComposer';
import type { LinuxDoPollCapabilities } from '@/domain/forum/linuxDoPoll';
import type { UploadProgressEvent } from '@/platform/network/request';
import type { YaohuoReplyFile } from '@/sources/composerGateway';

export function ReplyComposerSheet({
  actionBusy,
  mediaBusy,
  closeRequestRef,
  dismissal,
  uploadProgress,
  uploadUncertain,
  onCancelUpload,
  discourseEmojiUrls = {},
  editRecoveryRef,
  intent,
  nodeSeekMemberId,
  pendingNodeSeekPolls,
  replyContent,
  replyFace,
  replyFiles = [],
  replyNotifyAuthor,
  recoveryContent = null,
  routeActive = true,
  source,
  styles,
  theme,
  topicId = '',
  visible,
  onBackAfterClose,
  onReplyComposerOpenChange,
  onReplyContentChange,
  onReplyFaceChange,
  onRemoveReplyFile,
  onPickReplyFiles,
  onReplyNotifyAuthorChange,
  onReplySnapshot,
  onSubmitReply,
  onLoadLinuxDoPollCapabilities,
  onResolveLinuxDoUpload,
  onLoadLinuxDoTemplates,
  onUseLinuxDoTemplate,
  onUploadReplyImage,
  onUploadReplyVideo,
  onLoadYaohuoEmoji,
  onLoadYaohuoMentions
}: {
  actionBusy: boolean;
  mediaBusy?: boolean;
  closeRequestRef?: Ref<() => void>;
  dismissal?: ComposerDismissal;
  uploadProgress?: UploadProgressEvent;
  uploadUncertain?: boolean;
  onCancelUpload?: () => void;
  discourseEmojiUrls?: DiscourseEmojiUrlMap;
  editRecoveryRef?: Ref<() => Promise<string>>;
  intent: ReplyComposerIntent;
  nodeSeekMemberId?: string;
  pendingNodeSeekPolls?: PendingNodeSeekPoll[];
  replyContent: string;
  replyFace: string;
  replyFiles?: readonly YaohuoReplyFile[];
  replyNotifyAuthor?: boolean;
  recoveryContent?: string | null;
  routeActive?: boolean;
  source?: Source;
  styles: TopicStyles;
  theme: ReaderTheme;
  topicId?: string;
  visible: boolean;
  onBackAfterClose?: () => void;
  onReplyComposerOpenChange: (open: boolean) => void;
  onReplyContentChange: (value: string) => void;
  onReplyFaceChange: (value: string) => void;
  onRemoveReplyFile?: (uri: string) => void;
  onPickReplyFiles?: () => void;
  onReplyNotifyAuthorChange?: (value: boolean) => void;
  onReplySnapshot?: (snapshot: ComposerSnapshot) => void;
  onSubmitReply: (snapshot?: ComposerSnapshot, settleSubmission?: ComposerSubmissionSettlement) => unknown;
  onLoadLinuxDoPollCapabilities?: () => Promise<LinuxDoPollCapabilities>;
  onResolveLinuxDoUpload?: (shortUrl: string) => Promise<string>;
  onLoadLinuxDoTemplates?: () => Promise<LinuxDoTemplate[]>;
  onUseLinuxDoTemplate?: (id: string) => Promise<void>;
  onUploadReplyImage?: () => unknown;
  onUploadReplyVideo?: () => unknown;
  onLoadYaohuoEmoji?: (category: string, signal?: AbortSignal) => Promise<YaohuoEmoji[]>;
  onLoadYaohuoMentions?: (query: string, signal?: AbortSignal) => Promise<YaohuoMention[]>;
}) {
  const structured = source === 'linuxdo' || source === 'nodeseek' || source === 'yaohuo';
  const structuredRef = useRef<StructuredReplyComposerHandle>(null);
  const { close, backDuringClose, closing, error, closeWithConfirmedDraft, onPendingBodyChange } = useComposerDismissal(
    {
      owner: dismissal,
      document: intent,
      editor: structuredRef,
      visible,
      routeActive,
      closeRequestRef,
      onCloseStart: onCancelUpload,
      onClose: () => onReplyComposerOpenChange(false),
      onBackAfterClose
    }
  );
  const lastVisibleWasEditRef = useRef(intent.kind === 'edit');
  const [presentation, setPresentation] = useState<ComposerPresentation>('sheet');
  const hasFiles = intent.kind === 'new' && replyFiles.length > 0;
  const notifyChecked = !hasFiles && Boolean(replyNotifyAuthor);
  const NotifyIcon = notifyChecked ? CheckSquare : Square;
  useEffect(() => {
    if (visible) lastVisibleWasEditRef.current = intent.kind === 'edit';
  }, [intent, visible]);
  let closeLabel = '收起回复';
  let submitLabel = '发送回复';
  let title = source === 'yaohuo' ? '回复主题' : '回复';
  if (intent.kind === 'floor') {
    const author = intent.target.author?.trim().replace(/^@+/, '');
    closeLabel = '取消楼层回复';
    title =
      source === 'yaohuo'
        ? `回复 #${intent.target.floor}${author ? ` · @${author}` : ''}`
        : `回复 ${author ? `@${author} · ` : ''}#${intent.target.floor}`;
  } else if (intent.kind === 'edit') {
    closeLabel = '取消编辑';
    submitLabel = '保存编辑';
    title = intent.target.floor ? `编辑 #${intent.target.floor}` : '编辑回复';
  }
  const structuredIntent = useMemo<ComposerIntent | null>(() => {
    if (!structured || !source || recoveryContent !== null) return null;
    if (intent.kind === 'edit') {
      return {
        kind: 'edit-reply',
        site: source,
        topicId,
        commentId: String(intent.target.commentId),
        sourceMarkdown: intent.target.contentMarkdown
      };
    }
    return {
      kind: 'reply',
      site: source,
      topicId,
      ...(intent.kind === 'floor' ? { replyTo: intent.target } : {})
    };
  }, [intent, recoveryContent, source, structured, topicId]);
  const handleSnapshot = useCallback(
    (snapshot: ComposerSnapshot) => {
      if (recoveryContent !== null || (!visible && lastVisibleWasEditRef.current)) return;
      if (onReplySnapshot) onReplySnapshot(snapshot);
      else onReplyContentChange(snapshot.markdown);
    },
    [onReplyContentChange, onReplySnapshot, recoveryContent, visible]
  );
  useEffect(() => {
    if (routeActive || !visible || closing) return;
    void structuredRef.current?.requestSnapshot().catch(() => undefined);
  }, [closing, routeActive, visible]);
  const handleOpenChange = useCallback(
    (open: boolean) => {
      if (open) onReplyComposerOpenChange(true);
      else close();
    },
    [close, onReplyComposerOpenChange]
  );
  return (
    <ComposerBottomSheet
      active={routeActive}
      backgroundStyle={styles.replyComposerBottomSheetBackground}
      containerStyle={styles.replyComposerBottomSheetContainer}
      contentStyle={styles.replyComposerBottomSheetContent}
      dark={theme.dark}
      dismissing={closing}
      fixedContent={structured && recoveryContent === null}
      presentation={presentation}
      releaseAfterClose
      visible={visible}
      onBackDuringClose={onBackAfterClose ? backDuringClose : undefined}
      onOpenChange={handleOpenChange}
      onPresentationChange={setPresentation}
    >
      {(focusSignal, awaitKeyboardSettled) =>
        recoveryContent !== null ? (
          <View style={{ gap: 8, padding: 16, flexShrink: 1 }}>
            <Text accessibilityRole="header" style={styles.panelTitle}>
              {'保留的编辑内容'}
            </Text>
            <ScrollView overScrollMode="never">
              <Text selectable style={{ color: theme.ink }}>
                {recoveryContent}
              </Text>
            </ScrollView>
            <AppButton
              label={'复制编辑内容'}
              onPress={() =>
                void Clipboard.setStringAsync(recoveryContent)
                  .then(() => ToastAndroid.show('已复制', ToastAndroid.SHORT))
                  .catch(() => ToastAndroid.show('复制失败', ToastAndroid.SHORT))
              }
            />
            <AppButton label={'关闭'} onPress={() => handleOpenChange(false)} />
          </View>
        ) : structuredIntent ? (
          <StructuredReplyComposer
            ref={structuredRef}
            actionBusy={actionBusy}
            mediaBusy={mediaBusy}
            closeLabel={closeLabel}
            content={replyContent}
            discourseEmojiUrls={discourseEmojiUrls}
            error={error}
            headerAccessory={({ submitting, isSubmitting }) => {
              if (
                source !== 'yaohuo' ||
                (intent.kind !== 'new' && intent.kind !== 'floor') ||
                replyNotifyAuthor === undefined ||
                !onReplyNotifyAuthorChange
              )
                return null;
              const disabled = hasFiles || actionBusy || closing || submitting;
              return (
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityLabel="是否通知楼主"
                  accessibilityHint={hasFiles ? '原站文件回复无法通知楼主' : undefined}
                  accessibilityState={{ checked: notifyChecked, disabled }}
                  disabled={disabled}
                  style={notificationStyles.control}
                  onPress={() => {
                    if (!disabled && !isSubmitting()) onReplyNotifyAuthorChange(!notifyChecked);
                  }}
                >
                  <NotifyIcon size={19} color={notifyChecked ? theme.primary : theme.muted} />
                  <Text style={[notificationStyles.label, { color: disabled ? theme.muted : theme.ink }]}>
                    是否通知楼主
                  </Text>
                </Pressable>
              );
            }}
            onPickAttachment={source === 'yaohuo' && intent.kind === 'new' ? onPickReplyFiles : undefined}
            attachmentPreview={({ submitting, isSubmitting }) =>
              hasFiles && onRemoveReplyFile ? (
                <View>
                  <Text
                    accessibilityLiveRegion="polite"
                    style={[notificationStyles.optionHint, { color: theme.muted }]}
                  >
                    文件回复无法通知楼主
                  </Text>
                  <ScrollView
                    horizontal
                    overScrollMode="never"
                    keyboardShouldPersistTaps="handled"
                    style={notificationStyles.fileTray}
                    contentContainerStyle={notificationStyles.fileList}
                  >
                    {replyFiles.map((file) => (
                      <View style={[notificationStyles.file, { borderColor: theme.line }]} key={file.uri}>
                        <Text numberOfLines={1} style={[notificationStyles.fileName, { color: theme.ink }]}>
                          {file.name}
                        </Text>
                        <IconButton
                          ghost
                          iconOnly
                          icon={X}
                          iconSize={18}
                          label={`移除附件 ${file.name}`}
                          disabled={actionBusy || closing || submitting}
                          onPress={() => {
                            if (!actionBusy && !closing && !isSubmitting()) onRemoveReplyFile(file.uri);
                          }}
                        />
                      </View>
                    ))}
                  </ScrollView>
                </View>
              ) : undefined
            }
            status={uploadUncertain ? UNKNOWN_UPLOAD_MESSAGE : undefined}
            uploadProgress={uploadProgress}
            onCancelUpload={onCancelUpload}
            editRecoveryRef={structuredIntent.kind === 'edit-reply' ? editRecoveryRef : undefined}
            focusSignal={focusSignal}
            intent={structuredIntent}
            nodeSeekMemberId={nodeSeekMemberId}
            yaohuoFace={source === 'yaohuo' ? replyFace : undefined}
            pendingNodeSeekPolls={pendingNodeSeekPolls || []}
            presentation={presentation}
            submitLabel={submitLabel}
            title={title}
            visible={visible && routeActive && !closing}
            onLoadLinuxDoPollCapabilities={onLoadLinuxDoPollCapabilities}
            onResolveLinuxDoUpload={onResolveLinuxDoUpload}
            onLoadLinuxDoTemplates={onLoadLinuxDoTemplates}
            onOpenChange={handleOpenChange}
            onCloseWithConfirmedDraft={closeWithConfirmedDraft}
            onPresentationChange={setPresentation}
            onPendingBodyChange={onPendingBodyChange}
            onSnapshot={handleSnapshot}
            onSubmit={onSubmitReply}
            onUploadImage={onUploadReplyImage}
            onUploadVideo={onUploadReplyVideo}
            onLoadYaohuoEmoji={onLoadYaohuoEmoji}
            onLoadYaohuoMentions={onLoadYaohuoMentions}
            onSelectYaohuoFace={source === 'yaohuo' ? onReplyFaceChange : undefined}
            awaitKeyboardSettled={awaitKeyboardSettled}
            onUseLinuxDoTemplate={onUseLinuxDoTemplate}
          />
        ) : null
      }
    </ComposerBottomSheet>
  );
}

const notificationStyles = StyleSheet.create({
  control: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 48,
    paddingHorizontal: 16
  },
  label: { fontSize: 13, flexShrink: 1 },
  optionHint: { fontSize: 11, paddingHorizontal: 16, paddingBottom: 4 },
  fileTray: { maxHeight: 56 },
  fileList: { paddingHorizontal: 16, paddingBottom: 8, gap: 8 },
  file: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: readerRadii.control,
    paddingLeft: 12
  },
  fileName: { maxWidth: 156, fontSize: 13 }
});

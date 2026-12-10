import { createComposerWriteOperations } from './composerWriteOperations';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { normalizeYaohuoEmoji, type YaohuoEmoji, type YaohuoMention } from '@/domain/forum/yaohuoUbbDocument';
import { YAOHUO_FACE_ITEMS } from './expressionCatalogs';
import { PortalHost } from '@gorhom/portal';
import { AppState, Pressable, StyleSheet, Text, View, type ViewInstance } from 'react-native';
import { focusManager } from '@tanstack/react-query';
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref
} from 'react';
import { WebView, type WebViewMessageEvent, type WebViewNavigation } from 'react-native-webview';
import { ChevronDown, CodeXml, Maximize2, Minimize2, Redo2, TextCursorInput, Undo2, X } from 'lucide-react-native';
import type { LinuxDoPollCapabilities } from '@/domain/forum/linuxDoPoll';
import { composerMarkdownIsEmpty, isTopicReplyIntent } from '@/domain/forum/structuredComposer';
import type {
  ComposerIntent,
  ComposerMode,
  ComposerPresentation,
  ComposerSnapshot,
  ComposerSubmissionSettlement,
  PendingNodeSeekPoll
} from '@/domain/forum/structuredComposer';
import { recordUserInteraction } from '@/platform/network/userPresence';
import {
  composerEditorMessageSchema,
  nextComposerRequestId,
  MAX_COMPOSER_ACTION_ERROR_LENGTH,
  MAX_COMPOSER_EMOJI_COUNT,
  type ComposerHostMessage,
  type ComposerToolbarAction,
  type ComposerToolbarState
} from './structuredComposerBridge';
import { ComposerToolbar } from './ComposerToolbar';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import {
  readerRadii,
  type ReaderStyleSettings,
  fontFamilyValue,
  type ReaderTheme,
  textSizeStyle
} from '@/ui/theme/tokens';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import type { UploadProgressEvent } from '@/platform/network/request';
import { UploadFeedback, uploadProgressLabel } from './UploadFeedback';
import { beginDiagnosticTrace, finishDiagnosticTrace, recordDiagnosticError } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import {
  ComposerNotReadyError,
  createComposerDocumentLifecycle,
  type ComposerDocumentEvent
} from './composerDocumentLifecycle';
import { createComposerHandoffs, type ComposerImageHandoff } from './composerHandoffs';

type TemplateSummary = { id: string; title: string; content: string };
type EmojiUrlMap = Record<string, string>;
const EMPTY_EMOJI_URLS: EmojiUrlMap = {};
type EditorDraft = Pick<ComposerSnapshot, 'markdown' | 'pendingNodeSeekPolls'>;

export type StructuredReplyComposerHandle = {
  hasPendingImageInsert?: () => boolean;
  requestCloseSnapshot: (signal: AbortSignal) => Promise<ComposerSnapshot | void>;
  requestSnapshot: () => Promise<ComposerSnapshot>;
  insertMarkup: (markup: string) => Promise<void>;
  beginImageUpload: () => Promise<string>;
  finishImageUpload: (uploadId: string, markup?: string) => Promise<void>;
};

function createStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const fontSize = (size: number) => Math.round(size * settings.uiFontScale);
  return StyleSheet.create({
    root: { alignSelf: 'stretch', backgroundColor: theme.surface, flex: 1, minHeight: 0, overflow: 'hidden' },
    header: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 4,
      minHeight: 56,
      paddingHorizontal: 0,
      borderBottomColor: theme.line,
      borderBottomWidth: StyleSheet.hairlineWidth
    },
    headerBody: { flex: 1, minWidth: 0 },
    replyHeader: { minHeight: 52, paddingHorizontal: 4, borderBottomWidth: 0 },
    replyOptions: {
      borderBottomColor: theme.line,
      borderBottomWidth: StyleSheet.hairlineWidth
    },
    replyButton: { minHeight: 48, justifyContent: 'center' },
    title: {
      color: theme.ink,
      fontFamily: fontFamilyValue(settings.uiFontFamily),
      ...textSizeStyle(fontSize(15)),
      fontWeight: '600'
    },
    modeSwitch: {
      alignItems: 'center',
      backgroundColor: theme.surface2,
      borderColor: theme.line,
      borderRadius: readerRadii.control,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      padding: 2
    },
    modeButton: {
      alignItems: 'center',
      borderRadius: readerRadii.control,
      justifyContent: 'center',
      minHeight: 48,
      minWidth: 48
    },
    modeButtonActive: { backgroundColor: theme.surface },
    editorFrame: { alignSelf: 'stretch', flex: 1, minHeight: 0, overflow: 'hidden' },
    webView: { flex: 1, backgroundColor: theme.surface },
    message: {
      color: theme.muted,
      fontFamily: fontFamilyValue(settings.uiFontFamily),
      ...textSizeStyle(fontSize(12)),
      paddingHorizontal: 12,
      paddingTop: 7
    },
    error: { color: theme.danger },
    uploadFeedback: { paddingHorizontal: 12, paddingVertical: 8 },
    footer: {
      alignItems: 'center',
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: 4,
      height: 60,
      justifyContent: 'flex-end',
      flexShrink: 0,
      paddingHorizontal: 12,
      paddingVertical: 6
    },
    footerBody: { flex: 1, minWidth: 0 },
    metaText: {
      color: theme.muted,
      fontFamily: fontFamilyValue(settings.uiFontFamily),
      ...textSizeStyle(fontSize(11))
    },
    rendererGone: { alignItems: 'center', flex: 1, gap: 12, justifyContent: 'center', padding: 24 }
  });
}

function modePreferenceKey(site: ComposerIntent['site']) {
  return `wz:composer:mode:${site}`;
}

function isAppForeground(state = AppState.currentState) {
  return state !== 'background' && state !== 'inactive' && focusManager.isFocused();
}

type RenderComposerAccessory = (state: { submitting: boolean; isSubmitting: () => boolean }) => ReactNode;

export const StructuredReplyComposer = forwardRef<
  StructuredReplyComposerHandle,
  {
    actionBusy: boolean;
    awaitKeyboardSettled?: () => Promise<void>;
    closeLabel?: string;
    content: string;
    disabledReason?: string;
    discourseEmojiUrls?: EmojiUrlMap;
    editRecoveryRef?: Ref<() => Promise<string>>;
    replacementDocument?: { onReady(): void };
    error?: string;
    focusSignal?: number;
    footerActions?: ReactNode;
    headerAccessory?: RenderComposerAccessory;
    attachmentPreview?: RenderComposerAccessory;
    onPickAttachment?: () => void;
    initialMode?: ComposerMode;
    readOnly?: boolean;
    intent: ComposerIntent;
    nodeSeekMemberId?: string;
    yaohuoFace?: string;
    pendingNodeSeekPolls: PendingNodeSeekPoll[];
    presentation: ComposerPresentation | 'embedded';
    status?: string;
    mediaBusy?: boolean;
    uploadProgress?: UploadProgressEvent | null;
    onCancelUpload?: () => void;
    submitLabel?: string;
    title?: string;
    visible: boolean;
    onLoadLinuxDoPollCapabilities?: () => Promise<LinuxDoPollCapabilities>;
    onResolveLinuxDoUpload?: (shortUrl: string) => Promise<string>;
    onLoadLinuxDoTemplates?: () => Promise<TemplateSummary[]>;
    onOpenChange?: (open: boolean) => void;
    onCloseWithConfirmedDraft?: () => void;
    onTogglePreview?: () => void;
    dismissPanels?: boolean;
    keepImageUploadWhileObscured?: boolean;
    attachmentUploadActivity?: { busy: boolean; isInProgress: () => boolean };
    mediaUploadBlockedReason?: string;
    onPanelChange?: (open: boolean) => void;
    onReturnToEditor?: () => void;
    onPresentationChange?: (presentation: ComposerPresentation) => void;
    onSnapshot: (snapshot: ComposerSnapshot) => void;
    onPendingBodyChange?: (pending: boolean) => void;
    onSubmit?: (snapshot: ComposerSnapshot, settleSubmission: ComposerSubmissionSettlement) => unknown;
    onUploadImage?: (onPickerOpening?: () => void) => unknown;
    onUploadVideo?: (onPickerOpening?: () => void) => unknown;
    onLoadYaohuoEmoji?: (category: string, signal?: AbortSignal) => Promise<YaohuoEmoji[]>;
    onLoadYaohuoMentions?: (query: string, signal?: AbortSignal) => Promise<YaohuoMention[]>;
    onSelectYaohuoFace?: (face: string) => void;
    pickerRoute?: { isFocused: () => boolean; addListener: (name: 'blur', callback: () => void) => () => void };
    onUseLinuxDoTemplate?: (id: string) => Promise<void>;
  }
>(
  (
    {
      actionBusy,
      awaitKeyboardSettled,
      closeLabel = '收起回复',
      content,
      disabledReason,
      discourseEmojiUrls = EMPTY_EMOJI_URLS,
      editRecoveryRef,
      replacementDocument,
      error,
      focusSignal = 0,
      footerActions,
      headerAccessory,
      attachmentPreview,
      onPickAttachment,
      initialMode,
      readOnly = false,
      intent,
      nodeSeekMemberId,
      yaohuoFace,
      pendingNodeSeekPolls,
      presentation,
      status,
      uploadProgress,
      mediaBusy = false,
      submitLabel = '发送回复',
      title = '回复',
      visible,
      onLoadLinuxDoPollCapabilities,
      onResolveLinuxDoUpload,
      onLoadLinuxDoTemplates,
      onOpenChange,
      onCloseWithConfirmedDraft,
      onTogglePreview,
      onPanelChange,
      onReturnToEditor,
      dismissPanels = false,
      keepImageUploadWhileObscured = false,
      attachmentUploadActivity,
      mediaUploadBlockedReason,
      onPresentationChange,
      onSnapshot,
      onPendingBodyChange,
      onSubmit,
      onUploadImage,
      onUploadVideo,
      onLoadYaohuoEmoji,
      onLoadYaohuoMentions,
      onSelectYaohuoFace,
      onCancelUpload,
      pickerRoute,
      onUseLinuxDoTemplate
    },
    ref
  ) => {
    const { settings, styles, theme } = useReaderThemeStyles(createStyles);
    const uploadAvailable = useCommittedRef(visible && !readOnly && !actionBusy);
    const attachmentUploadBusy = attachmentUploadActivity?.busy === true;
    const isAttachmentUploadInProgress = attachmentUploadActivity?.isInProgress;
    const currentReadOnly = useCommittedRef(readOnly);
    const mounted = useRef(true);
    useEffect(() => {
      mounted.current = true;
      return () => {
        mounted.current = false;
      };
    }, []);
    const editorTheme = useMemo(
      () => ({
        dark: theme.dark,
        ink: theme.ink,
        muted: theme.muted,
        surface: theme.surface,
        surface2: theme.surface2,
        line: theme.line,
        primary: theme.primary,
        primarySoft: theme.primarySoft,
        danger: theme.danger,
        fontScale: settings.fontScale,
        uiFontScale: settings.uiFontScale
      }),
      [
        settings.fontScale,
        settings.uiFontScale,
        theme.danger,
        theme.dark,
        theme.ink,
        theme.line,
        theme.muted,
        theme.primary,
        theme.primarySoft,
        theme.surface,
        theme.surface2
      ]
    );
    const intentKey =
      intent.kind === 'private-message'
        ? `${intent.site}:pm:${intent.conversationId}`
        : intent.kind === 'create-topic' || intent.kind === 'edit-topic'
          ? `${intent.site}:${intent.kind}:${intent.draftId}`
          : `${intent.site}:${intent.kind}:${intent.topicId}:${intent.kind === 'edit-reply' ? intent.commentId : ''}`;
    const currentIntentKey = useCommittedRef(intentKey);
    const replyTarget = intent.kind === 'reply' ? intent.replyTo : undefined;
    const currentReplyTarget = useCommittedRef(replyTarget);
    const submission = useCommittedRef({
      onSubmit,
      actionBusy,
      available: visible && !readOnly && !disabledReason
    });
    const webViewRef = useRef<WebView>(null);
    const editorFrameRef = useRef<ViewInstance>(null);
    const toolbarHostRef = useRef<ViewInstance>(null);
    const toolbarMenuHost = `composer-tools-${useId()}`;
    const consumedFocusSignalRef = useRef(0);
    const editRecovery = useRef<{
      id: string;
      parts: string[];
      finish: (text?: string) => void;
    } | null>(null);
    const snapshotResolversRef = useRef(
      new Map<
        string,
        {
          resolve: (snapshot: ComposerSnapshot) => void;
          reject: (error: Error) => void;
          timer: ReturnType<typeof setTimeout>;
          trace: DiagnosticTrace;
          closing: boolean;
        }
      >()
    );
    const [mode, setMode] = useState<ComposerMode>(initialMode ?? 'rich');
    const [documentLifecycle] = useState(() => createComposerDocumentLifecycle(Boolean(initialMode)));
    const [documentView, setDocumentView] = useState(documentLifecycle.snapshot);
    const { modeLoaded, webLoaded, ready, rendererGone, initializationTimedOut } = documentView;
    const transitionDocument = useCallback(
      (event: ComposerDocumentEvent) => setDocumentView(documentLifecycle.apply(event)),
      [documentLifecycle]
    );
    const [localError, setLocalError] = useState('');

    const [handoffs] = useState(createComposerHandoffs);
    const [handoffView, setHandoffView] = useState(handoffs.snapshot);
    const { image: uploadHandoff, panelPending: panelHandoffPending } = handoffView;
    const imageHandoffPending = Boolean(uploadHandoff);
    const publishHandoffs = useCallback(() => setHandoffView(handoffs.snapshot), [handoffs]);
    const [panelLayout, setPanelLayout] = useState<'compact' | 'form' | 'expression'>('compact');
    const panelRead = useRef<AbortController | null>(null);
    const expandedPanel = panelLayout === 'form';
    const expressionPanel = panelLayout === 'expression';
    const [toolbarState, setToolbarState] = useState<ComposerToolbarState | null>(null);
    const attachmentPicker = useCommittedRef({
      open: onPickAttachment,
      available: visible && !readOnly && !actionBusy && !dismissPanels && !rendererGone && Boolean(toolbarState)
    });
    const panelPresentationRef = useRef<ComposerPresentation | null>(null);
    const previousPresentationRef = useRef(presentation);
    const [editorState, setEditorState] = useState(() => ({
      isEmpty: composerMarkdownIsEmpty(content),
      canUndo: false,
      canRedo: false,
      markdownLength: content.length
    }));
    const lastConfirmedDraft = useRef<EditorDraft>({ markdown: content, pendingNodeSeekPolls });
    const lastExternalSentRef = useRef(content);
    const lastContentPropRef = useRef(content);
    const lastRevisionRef = useRef(0);
    const documentEpochRef = useRef(initialMode ? 0 : -1);
    const initializedReplacement = useRef(initialMode ? replacementDocument : undefined);
    const [webViewKey, setWebViewKey] = useState(0);
    const activeWebViewKey = useRef(0);
    const reloadDraft = useRef<{ intentKey: string; content: string; draft: EditorDraft } | null>(null);
    const [submissionSnapshot, publishSubmission] = useState<{ readonly epoch: number } | null>(null);
    const [writes] = useState(() => createComposerWriteOperations(publishSubmission));
    const submitting = submissionSnapshot !== null;
    const imageHandoffAllowed = !readOnly && !actionBusy && !submitting;
    const canPrepareImageHandoff = visible && !dismissPanels && imageHandoffAllowed;
    const canKeepImageHandoff = keepImageUploadWhileObscured && imageHandoffAllowed;
    const imageHandoffAvailability = useCommittedRef({ canPrepareImageHandoff, canKeepImageHandoff });
    const yaohuoReply = intent.site === 'yaohuo' && intent.kind === 'reply';
    const inlineUpload = isTopicReplyIntent(intent.kind);
    const uploadId = uploadHandoff?.epoch === documentEpochRef.current ? uploadHandoff.uploadId : undefined;

    const modePreferenceRef = useRef<ComposerMode>(initialMode ?? 'rich');
    const initKeyRef = useRef(initialMode ? intentKey : '');
    const acceptsDocumentCommands = useCallback(
      () =>
        documentLifecycle.snapshot.ready &&
        !documentLifecycle.initializing &&
        initKeyRef.current === currentIntentKey.current,
      [currentIntentKey, documentLifecycle]
    );
    const ownsDocument = useCallback(
      (epoch: number) =>
        mounted.current &&
        currentIntentKey.current === intentKey &&
        currentReplyTarget.current === replyTarget &&
        documentEpochRef.current === epoch &&
        acceptsDocumentCommands(),
      [acceptsDocumentCommands, currentIntentKey, currentReplyTarget, intentKey, replyTarget]
    );
    const sentThemeRef = useRef(editorTheme);
    const sentDiscourseEmojiRef = useRef<readonly { name: string; url: string }[] | null>(null);
    const wasVisibleRef = useRef(visible);
    const readyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const initializationTraceRef = useRef<DiagnosticTrace | null>(null);
    const initialModeRef = useRef(initialMode);
    initialModeRef.current = initialMode;
    const discourseEmoji = useMemo(
      () =>
        Object.entries(discourseEmojiUrls)
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && /^https?:\/\//i.test(entry[1]))
          .slice(0, MAX_COMPOSER_EMOJI_COUNT)
          .map(([name, url]) => ({ name, url })),
      [discourseEmojiUrls]
    );
    const memberId =
      intent.site === 'nodeseek' && nodeSeekMemberId && /^\d+$/.test(nodeSeekMemberId) ? nodeSeekMemberId : null;
    const sentNodeSeekMemberRef = useRef(memberId);
    const activeYaohuoFace = yaohuoReply ? (yaohuoFace ?? '') : '';
    const sentYaohuoFaceRef = useRef(activeYaohuoFace);
    const initPayload = useMemo(
      () => ({
        site: intent.site,
        intentKind: intent.kind,
        markdown: content,
        pendingNodeSeekPolls,
        mode: initialMode ?? mode,
        readOnly,
        ...(memberId ? { nodeSeekMemberId: memberId } : {}),
        ...(intent.site === 'yaohuo' && yaohuoFace !== undefined ? { yaohuoFace } : {}),
        discourseEmoji,
        theme: editorTheme
      }),
      [
        content,
        discourseEmoji,
        editorTheme,
        initialMode,
        intent.kind,
        intent.site,
        mode,
        memberId,
        pendingNodeSeekPolls,
        readOnly,
        yaohuoFace
      ]
    );
    const initialDocumentRef = useRef(
      initialMode ? { type: 'INIT', payload: { ...initPayload, documentEpoch: 0 } } : null
    );
    const initialSite = useRef(intent.site);
    const [useInitialDocument, setUseInitialDocument] = useState(Boolean(initialMode));
    const source = useMemo(() => {
      // Keep the initial HTML stable: later edits still use the versioned bridge.
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- Evaluate the large payload only when opening the editor.
      const editorDocument = require('./generated/editorDocument.js') as { html: string };
      const initialDocument = useInitialDocument ? initialDocumentRef.current : null;
      const documentHtml =
        initialSite.current === 'yaohuo'
          ? editorDocument.html.replace('<div id="root">', '<div id="root" data-site="yaohuo">')
          : editorDocument.html;
      const html = initialDocument
        ? documentHtml.replace(
            '</head>',
            () =>
              `<script type="application/json" id="composer-initial-document">${JSON.stringify(initialDocument).replaceAll('<', '\\u003c')}</script></head>`
          )
        : documentHtml;
      return { html, baseUrl: 'https://composer.local/' };
    }, [useInitialDocument]);

    useEffect(() => {
      const isEmpty = composerMarkdownIsEmpty(content);
      setEditorState((current) =>
        current.isEmpty === isEmpty && current.markdownLength === content.length
          ? current
          : { ...current, isEmpty, markdownLength: content.length }
      );
    }, [content]);

    const send = useCallback(
      (message: ComposerHostMessage) => {
        if (message.type !== 'INIT' && message.type !== 'DESTROY' && initKeyRef.current !== currentIntentKey.current)
          return;
        webViewRef.current?.postMessage(JSON.stringify(message));
      },
      [currentIntentKey]
    );
    const syncNodeSeekMember = useCallback(() => {
      if (intent.site !== 'nodeseek' || sentNodeSeekMemberRef.current === memberId) return;
      sentNodeSeekMemberRef.current = memberId;
      send({ type: 'SET_NODESEEK_MEMBER', payload: { documentEpoch: documentEpochRef.current, memberId } });
    }, [intent.site, memberId, send]);
    const syncYaohuoFace = useCallback(() => {
      if (!yaohuoReply || sentYaohuoFaceRef.current === activeYaohuoFace) return;
      sentYaohuoFaceRef.current = activeYaohuoFace;
      send({ type: 'SET_YAOHUO_FACE', payload: { documentEpoch: documentEpochRef.current, face: activeYaohuoFace } });
    }, [activeYaohuoFace, send, yaohuoReply]);
    useEffect(() => {
      if (!inlineUpload || !ready || !visible || !uploadProgress || !uploadId) return;
      send({
        type: 'COMMAND',
        payload: {
          name: 'upload-feedback',
          documentEpoch: documentEpochRef.current,
          uploadId,
          label: uploadProgressLabel(uploadProgress, true),
          ...(uploadProgress.fraction === undefined ? {} : { fraction: uploadProgress.fraction }),
          cancelable: Boolean(onCancelUpload)
        }
      });
    }, [inlineUpload, onCancelUpload, ready, send, uploadId, uploadProgress, visible]);
    useEffect(() => {
      // Android Back first collapses the native sheet. Close its expanded form too.
      if (expandedPanel && previousPresentationRef.current === 'fullscreen' && presentation === 'sheet') {
        panelPresentationRef.current = presentation;
        send({ type: 'COMMAND', payload: { name: 'blur' } });
      }
      previousPresentationRef.current = presentation;
    }, [expandedPanel, presentation, send]);
    useEffect(() => {
      if (dismissPanels && ready) send({ type: 'COMMAND', payload: { name: 'blur' } });
    }, [dismissPanels, ready, send]);
    const recordInvalidBridgeMessage = useCallback(
      (channel: 'native' | 'webview') => {
        const trace = beginDiagnosticTrace('webview', 'webview-transport', {
          site: intent.site,
          channel,
          isReady: ready,
          isVisible: visible
        });
        finishDiagnosticTrace(trace, 'failure', { reason: 'invalid_response' });
      },
      [intent.site, ready, visible]
    );
    const cancelUploadCommand = useCallback(() => writes.cancelCommand(), [writes]);
    const invalidateImageHandoff = useCallback(
      (reason: 'owner-changed' | 'background') => {
        const handoff = handoffs.image;
        if (!handoff) return;
        handoffs.invalidateImage(reason);
        const pending = writes.pendingCommand;
        if (
          pending?.command === 'begin-image-upload' &&
          pending.id === handoff.uploadId &&
          pending.epoch === handoff.epoch
        )
          cancelUploadCommand();
      },
      [cancelUploadCommand, handoffs, writes]
    );
    const invalidatePanelHandoff = useCallback(() => {
      panelRead.current?.abort();
      handoffs.invalidatePanel();
      publishHandoffs();
    }, [handoffs, publishHandoffs]);

    useLayoutEffect(() => {
      if (!canPrepareImageHandoff && !(canKeepImageHandoff && handoffs.imagePickerOpen))
        invalidateImageHandoff('owner-changed');
    }, [canKeepImageHandoff, canPrepareImageHandoff, handoffs, invalidateImageHandoff]);
    useLayoutEffect(
      () => pickerRoute?.addListener('blur', () => invalidateImageHandoff('owner-changed')),
      [invalidateImageHandoff, pickerRoute]
    );
    useLayoutEffect(() => {
      if (
        !visible ||
        readOnly ||
        actionBusy ||
        dismissPanels ||
        rendererGone ||
        !ready ||
        submitting ||
        attachmentUploadBusy
      )
        invalidatePanelHandoff();
    }, [
      actionBusy,
      attachmentUploadBusy,
      dismissPanels,
      invalidatePanelHandoff,
      readOnly,
      ready,
      rendererGone,
      submitting,
      visible
    ]);

    const clearReadyTimer = useCallback(() => {
      if (readyTimerRef.current) clearTimeout(readyTimerRef.current);
      readyTimerRef.current = null;
    }, []);
    const rejectSnapshots = useCallback((message: string, reason: 'canceled' | 'superseded' | 'renderer_gone') => {
      editRecovery.current?.finish();
      for (const { reject, timer, trace } of snapshotResolversRef.current.values()) {
        clearTimeout(timer);
        finishDiagnosticTrace(
          trace,
          reason === 'renderer_gone' ? 'failure' : reason === 'superseded' ? 'stale' : 'canceled',
          { reason }
        );
        reject(new Error(message));
      }
      snapshotResolversRef.current.clear();
    }, []);
    const scheduleInitializationTimeout = useCallback(
      (state = AppState.currentState) => {
        const trace = initializationTraceRef.current;
        if (!trace || !documentLifecycle.waitingForReady || !visible || !isAppForeground(state)) {
          clearReadyTimer();
          return;
        }
        if (readyTimerRef.current) return;
        readyTimerRef.current = setTimeout(() => {
          readyTimerRef.current = null;
          initializationTraceRef.current = null;
          finishDiagnosticTrace(trace, 'failure', { reason: 'timeout' });
          transitionDocument('initialization-timeout');
          setLocalError('编辑器启动超时，可重载后继续');
        }, 1500);
      },
      [clearReadyTimer, documentLifecycle, transitionDocument, visible]
    );
    const watchInitialization = useCallback(() => {
      initializationTraceRef.current = beginDiagnosticTrace('webview', 'composer-init', { site: intent.site, mode });
      scheduleInitializationTimeout();
    }, [intent.site, mode, scheduleInitializationTimeout]);
    useEffect(() => {
      scheduleInitializationTimeout();
      const subscription = AppState.addEventListener('change', scheduleInitializationTimeout);
      const unsubscribeFocus = focusManager.subscribe(() => scheduleInitializationTimeout());
      return () => {
        subscription.remove();
        unsubscribeFocus();
      };
    }, [scheduleInitializationTimeout]);

    const sendInit = useCallback(() => {
      if (!documentLifecycle.snapshot.modeLoaded) return;
      documentEpochRef.current++;
      initializedReplacement.current = replacementDocument;
      setToolbarState(null);
      writes.cancelSubmission();
      cancelUploadCommand();
      transitionDocument('initialize');
      rejectSnapshots('编辑文档已切换，请重试', 'superseded');
      clearReadyTimer();
      if (initializationTraceRef.current)
        finishDiagnosticTrace(initializationTraceRef.current, 'stale', { reason: 'superseded' });
      watchInitialization();
      setLocalError('');
      const restoring = reloadDraft.current;
      reloadDraft.current = null;
      const draft =
        restoring?.intentKey === intentKey && restoring.content === content
          ? restoring.draft
          : { markdown: content, pendingNodeSeekPolls: initPayload.pendingNodeSeekPolls };
      send({
        type: 'INIT',
        payload: {
          ...initPayload,
          ...draft,
          ...(restoring?.intentKey === intentKey ? { mode: modePreferenceRef.current } : {}),
          documentEpoch: documentEpochRef.current
        }
      });
      sentThemeRef.current = initPayload.theme;
      sentNodeSeekMemberRef.current = initPayload.nodeSeekMemberId ?? null;
      sentYaohuoFaceRef.current = yaohuoReply ? (initPayload.yaohuoFace ?? '') : '';
      sentDiscourseEmojiRef.current = discourseEmoji;
      initKeyRef.current = intentKey;
      lastConfirmedDraft.current = draft;
      lastExternalSentRef.current = draft.markdown;
      lastContentPropRef.current = content;
      lastRevisionRef.current = 0;
    }, [
      cancelUploadCommand,
      clearReadyTimer,
      content,
      discourseEmoji,
      documentLifecycle,
      initPayload,
      intentKey,
      replacementDocument,
      rejectSnapshots,
      send,
      transitionDocument,
      watchInitialization,
      writes,
      yaohuoReply
    ]);

    useEffect(() => {
      let current = true;
      if (initialModeRef.current) {
        modePreferenceRef.current = initialModeRef.current;
        setMode(initialModeRef.current);
        transitionDocument('mode-loaded');
        return;
      }
      transitionDocument('mode-loading');
      void AsyncStorage.getItem(modePreferenceKey(intent.site))
        .catch((error: unknown) => {
          recordDiagnosticError('webview', 'composer-error', error, { site: intent.site });
          return null;
        })
        .then((stored) => {
          if (!current) return;
          const storedMode = stored === 'source' ? 'source' : 'rich';
          modePreferenceRef.current = storedMode;
          setMode(storedMode);
          transitionDocument('mode-loaded');
        });
      return () => {
        current = false;
      };
    }, [intent.site, intentKey, transitionDocument]);

    useEffect(() => {
      if (!webLoaded || !modeLoaded || ready || rendererGone) return;
      if (!documentLifecycle.initializing) sendInit();
      else if (documentLifecycle.waitingForReady && !initializationTraceRef.current) watchInitialization();
    }, [documentLifecycle, modeLoaded, ready, rendererGone, sendInit, watchInitialization, webLoaded]);

    useEffect(() => {
      if (!ready || !modeLoaded || initKeyRef.current === intentKey) return;
      sendInit();
    }, [intentKey, modeLoaded, ready, sendInit]);

    useEffect(() => {
      // A replacement can update fields outside the editor while keeping the same Markdown.
      if (ready && replacementDocument && initializedReplacement.current !== replacementDocument) sendInit();
    }, [ready, replacementDocument, sendInit]);

    useEffect(() => {
      if (ready && !documentLifecycle.initializing) syncNodeSeekMember();
    }, [documentLifecycle, ready, syncNodeSeekMember]);

    useEffect(() => {
      if (ready && acceptsDocumentCommands()) syncYaohuoFace();
    }, [acceptsDocumentCommands, ready, syncYaohuoFace]);

    useEffect(() => {
      if (!ready || sentThemeRef.current === editorTheme) return;
      sentThemeRef.current = editorTheme;
      send({ type: 'SET_THEME', payload: editorTheme });
    }, [editorTheme, ready, send]);

    useEffect(() => {
      if (!ready || intent.site !== 'linuxdo' || sentDiscourseEmojiRef.current === discourseEmoji) return;
      sentDiscourseEmojiRef.current = discourseEmoji;
      send({ type: 'COMMAND', payload: { name: 'set-discourse-emoji', discourseEmoji } });
    }, [discourseEmoji, intent.site, ready, send]);

    useEffect(() => {
      if (!ready || content === lastContentPropRef.current) return;
      lastContentPropRef.current = content;
      if (content === lastConfirmedDraft.current.markdown || content === lastExternalSentRef.current) return;
      if (!content || intent.kind === 'create-topic' || intent.kind === 'edit-topic') {
        sendInit();
        return;
      }
      lastExternalSentRef.current = content;
      const confirmed = lastConfirmedDraft.current.markdown;
      const markdown = content.startsWith(confirmed) ? content.slice(confirmed.length) : content;
      send({ type: 'COMMAND', payload: { name: 'insert-markdown', markdown } });
    }, [content, intent.kind, ready, send, sendInit]);

    useEffect(() => {
      if (ready && (!replacementDocument || initializedReplacement.current === replacementDocument))
        send({ type: 'SET_READ_ONLY', payload: { readOnly } });
    }, [readOnly, ready, replacementDocument, send]);

    const requestSnapshot = useCallback(
      (purpose?: { submission: { documentEpoch: number } } | { closeDocumentEpoch: number }, signal?: AbortSignal) => {
        const trace = beginDiagnosticTrace('webview', 'composer-snapshot', {
          site: intent.site,
          isReady: ready,
          revision: lastRevisionRef.current
        });
        const canRequest =
          purpose && 'closeDocumentEpoch' in purpose
            ? !documentLifecycle.snapshot.rendererGone && initKeyRef.current === currentIntentKey.current
            : acceptsDocumentCommands();
        if (!canRequest) {
          finishDiagnosticTrace(trace, 'blocked', { reason: 'not_ready' });
          return Promise.reject(new ComposerNotReadyError());
        }
        const id = nextComposerRequestId('native');
        let cancel: (() => void) | undefined;
        const snapshot = new Promise<ComposerSnapshot>((resolve, reject) => {
          const timer = setTimeout(() => {
            snapshotResolversRef.current.delete(id);
            finishDiagnosticTrace(trace, 'failure', { reason: 'timeout' });
            reject(new Error('无法取得最新正文，草稿已保留'));
          }, 1500);
          snapshotResolversRef.current.set(id, {
            resolve,
            reject,
            timer,
            trace,
            closing: Boolean(purpose && 'closeDocumentEpoch' in purpose)
          });
          if (signal) {
            cancel = () => {
              if (!snapshotResolversRef.current.delete(id)) return;
              clearTimeout(timer);
              finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' });
              reject(new Error('已取消本次草稿交付'));
            };
            if (signal.aborted) return cancel();
            signal.addEventListener('abort', cancel, { once: true });
          }
          send({ type: 'REQUEST_SNAPSHOT', payload: { requestId: id, ...purpose } });
        });
        if (!signal) return snapshot;
        return snapshot.finally(() => {
          if (cancel) signal.removeEventListener('abort', cancel);
        });
      },
      [acceptsDocumentCommands, currentIntentKey, documentLifecycle, intent.site, ready, send]
    );
    const requestCloseSnapshot = useCallback(
      (signal: AbortSignal) => {
        // Once INIT has been sent, the WebView may already accept input before native receives READY.
        if (!initKeyRef.current || documentLifecycle.snapshot.rendererGone) return Promise.resolve();
        return requestSnapshot({ closeDocumentEpoch: documentEpochRef.current }, signal);
      },
      [documentLifecycle, requestSnapshot]
    );

    useImperativeHandle(
      ready && !rendererGone && intent.kind === 'edit-reply' ? editRecoveryRef : undefined,
      () => () => {
        if (!acceptsDocumentCommands() || intent.kind !== 'edit-reply')
          return Promise.reject(new Error('编辑器尚未就绪'));
        editRecovery.current?.finish();
        const id = nextComposerRequestId('native');
        return new Promise<string>((resolve, reject) => {
          const finish = (text?: string) => {
            clearTimeout(timer);
            if (editRecovery.current?.id === id) editRecovery.current = null;
            if (text === undefined) reject(new Error('未取得最新编辑内容'));
            else resolve(text);
          };
          const timer = setTimeout(finish, 1500);
          editRecovery.current = { id, parts: [], finish };
          send({ type: 'REQUEST_EDIT_RECOVERY', payload: { requestId: id, documentEpoch: documentEpochRef.current } });
        });
      },
      [acceptsDocumentCommands, intent.kind, send]
    );

    const insertMarkup = useCallback(
      async (markdown: string) => {
        if (!acceptsDocumentCommands()) throw new Error('编辑器尚未就绪');
        if (readOnly) throw new Error('请先退出预览');
        send({ type: 'COMMAND', payload: { name: 'insert-markdown', markdown } });
        await requestSnapshot();
      },
      [acceptsDocumentCommands, readOnly, requestSnapshot, send]
    );

    const sendUploadCommand = useCallback(
      (
        payload: Extract<ComposerHostMessage, { type: 'COMMAND' }>['payload'] & {
          uploadId: string;
          documentEpoch: number;
        }
      ) => writes.sendCommand(payload, send),
      [send, writes]
    );

    const beginImageUpload = useCallback(async () => {
      if (!acceptsDocumentCommands()) throw new Error('编辑器尚未就绪');
      if (readOnly) throw new Error('请先退出预览');
      if (handoffs.panel || handoffs.image || writes.upload?.epoch === documentEpochRef.current)
        throw new Error('请等待当前上传完成');
      const upload = writes.claimUpload(nextComposerRequestId('native'), documentEpochRef.current);
      try {
        await sendUploadCommand({ name: 'begin-image-upload', uploadId: upload.id, documentEpoch: upload.epoch });
        // Preserve current IME text; an ACK never replaces the document.
        await requestSnapshot();
        if (documentEpochRef.current !== upload.epoch) throw new Error('编辑文档已变化');
        return upload.id;
      } catch (error) {
        send({
          type: 'COMMAND',
          payload: { name: 'finish-image-upload', uploadId: upload.id, documentEpoch: upload.epoch }
        });
        writes.releaseUpload(upload);
        throw error;
      }
    }, [acceptsDocumentCommands, readOnly, requestSnapshot, send, sendUploadCommand, handoffs, writes]);

    const finishImageUpload = useCallback(
      async (uploadId: string, markdown?: string) => {
        const upload = writes.upload;
        if (!upload || upload.id !== uploadId || upload.epoch !== documentEpochRef.current)
          throw new Error('编辑文档已变化');
        try {
          if (!acceptsDocumentCommands()) throw new Error('编辑器尚未就绪');
          if (markdown && readOnly) throw new Error('请先退出预览');
          await sendUploadCommand({
            name: 'finish-image-upload',
            uploadId,
            documentEpoch: upload.epoch,
            ...(markdown ? { markdown } : {})
          });
        } catch (error) {
          // A lost ACK may follow a successful insertion. Only clear its placeholder, never replay the image.
          send({ type: 'COMMAND', payload: { name: 'finish-image-upload', uploadId, documentEpoch: upload.epoch } });
          throw error;
        } finally {
          writes.releaseUpload(upload);
        }
        await requestSnapshot();
      },
      [acceptsDocumentCommands, readOnly, requestSnapshot, send, sendUploadCommand, writes]
    );

    useImperativeHandle(
      ref,
      () => ({
        hasPendingImageInsert: () => Boolean(handoffs.image),
        requestCloseSnapshot,
        requestSnapshot,
        insertMarkup,
        beginImageUpload,
        finishImageUpload
      }),
      [beginImageUpload, finishImageUpload, handoffs, insertMarkup, requestCloseSnapshot, requestSnapshot]
    );

    useEffect(() => {
      if (focusSignal <= 0 || consumedFocusSignalRef.current === focusSignal) return;
      if (!visible) {
        consumedFocusSignalRef.current = focusSignal;
        return;
      }
      if (!ready || readOnly) return;
      consumedFocusSignalRef.current = focusSignal;
      webViewRef.current?.requestFocus();
      send({ type: 'COMMAND', payload: { name: 'focus' } });
    }, [focusSignal, readOnly, ready, send, visible]);

    useEffect(() => {
      if (wasVisibleRef.current && !visible && ready) {
        send({ type: 'COMMAND', payload: { name: 'blur' } });
      }
      wasVisibleRef.current = visible;
    }, [ready, send, visible]);

    useEffect(() => {
      // Topic drafts persist confirmed state on background; runtime autosnapshots resume with the WebView.
      if (!visible || !ready) return;
      const onBackground = () => {
        invalidateImageHandoff('background');
        invalidatePanelHandoff();
      };
      const subscription = AppState.addEventListener('change', (state) => {
        if (state !== 'active') {
          onBackground();
          if (intent.kind !== 'create-topic' && intent.kind !== 'edit-topic')
            void requestSnapshot().catch(() => undefined);
        }
      });
      const unsubscribeFocus = focusManager.subscribe((focused) => {
        if (!focused) onBackground();
      });
      return () => {
        subscription.remove();
        unsubscribeFocus();
      };
    }, [intent.kind, invalidateImageHandoff, invalidatePanelHandoff, ready, requestSnapshot, visible]);

    useEffect(
      () => () => {
        panelRead.current?.abort();
        writes.cancelSubmission();
        cancelUploadCommand();
        clearReadyTimer();
        if (initializationTraceRef.current)
          finishDiagnosticTrace(initializationTraceRef.current, 'canceled', { reason: 'canceled' });
        initializationTraceRef.current = null;
        rejectSnapshots('编辑器已关闭', 'canceled');
        send({ type: 'DESTROY' });
      },
      [cancelUploadCommand, clearReadyTimer, rejectSnapshots, send, writes]
    );

    const discardDocumentOperations = (reason: 'renderer_gone' | 'superseded') => {
      documentEpochRef.current++;
      clearReadyTimer();
      if (initializationTraceRef.current) {
        finishDiagnosticTrace(initializationTraceRef.current, reason === 'renderer_gone' ? 'failure' : 'stale', {
          reason
        });
        initializationTraceRef.current = null;
      }
      rejectSnapshots(reason === 'renderer_gone' ? '编辑器进程已退出' : '编辑器正在重载', reason);
      writes.cancelSubmission();
      writes.cancelCommand();
      if (writes.upload) writes.releaseUpload(writes.upload);
      if (handoffs.image) handoffs.releaseImage(handoffs.image);
      handoffs.invalidatePanel();
      publishHandoffs();
      setToolbarState(null);
      setPanelLayout('compact');
      onPanelChange?.(false);
      const previous = panelPresentationRef.current;
      panelPresentationRef.current = null;
      if (previous) onPresentationChange?.(previous);
    };
    const reloadEditor = () => {
      reloadDraft.current = {
        intentKey,
        content,
        draft:
          initKeyRef.current === intentKey && content === lastContentPropRef.current
            ? lastConfirmedDraft.current
            : { markdown: content, pendingNodeSeekPolls }
      };
      discardDocumentOperations('superseded');
      initKeyRef.current = '';
      const trace = beginDiagnosticTrace('webview', 'recover', { site: intent.site });
      finishDiagnosticTrace(trace, 'success', { state: 'started' });
      setUseInitialDocument(false);
      activeWebViewKey.current += 1;
      setWebViewKey(activeWebViewKey.current);
      transitionDocument('reload');
      setLocalError('');
    };

    const handleMessage = useCallback(
      (event: WebViewMessageEvent) => {
        let raw: unknown;
        try {
          raw = JSON.parse(event.nativeEvent.data);
        } catch {
          recordInvalidBridgeMessage('native');
          return;
        }
        const parsed = composerEditorMessageSchema.safeParse(raw);
        if (!parsed.success) {
          recordInvalidBridgeMessage('native');
          return;
        }
        const message = parsed.data;
        if (message.type !== 'USER_INTERACTION' && initKeyRef.current !== currentIntentKey.current) return;
        if (message.type === 'EDIT_RECOVERY') {
          const pending = editRecovery.current;
          const { requestId, documentEpoch, index, text, last } = message.payload;
          if (!pending || pending.id !== requestId || documentEpoch !== documentEpochRef.current) return;
          if (index !== pending.parts.length) {
            pending.finish();
            return;
          }
          pending.parts.push(text);
          if (last) pending.finish(pending.parts.join(''));
          return;
        }
        if (message.type === 'ERROR') {
          if ((message.payload.documentEpoch ?? 0) !== documentEpochRef.current) return;
          const pending = message.payload.requestId
            ? snapshotResolversRef.current.get(message.payload.requestId)
            : undefined;
          if (message.payload.requestId && !pending) return;
          if (pending && message.payload.requestId) {
            clearTimeout(pending.timer);
            snapshotResolversRef.current.delete(message.payload.requestId);
            finishDiagnosticTrace(pending.trace, 'failure', { reason: 'invalid_response' });
            pending.reject(new Error(message.payload.message));
            if (pending.closing) return;
          }
        }
        if (message.type === 'UPLOAD_COMMAND_RESULT') {
          writes.commandResult(message.payload, documentEpochRef.current);
          return;
        }
        // Revisions restart on INIT. A previous document can still have bridge messages in flight.
        if (
          (message.type === 'READY' ||
            message.type === 'RETURN_TO_EDITOR' ||
            message.type === 'STATE_CHANGED' ||
            message.type === 'TOOLBAR_STATE' ||
            message.type === 'SNAPSHOT' ||
            message.type === 'PANEL_CHANGED') &&
          (message.payload.documentEpoch ?? 0) !== documentEpochRef.current
        )
          return;
        if (message.type === 'TOOLBAR_STATE') {
          setToolbarState(message.payload.state);
          return;
        }
        if (message.type === 'RETURN_TO_EDITOR') {
          if (!ready || !visible || !isAppForeground() || readOnly || dismissPanels || rendererGone) return;
          onReturnToEditor?.();
          webViewRef.current?.requestFocus();
          return;
        }
        if (message.type === 'PANEL_CHANGED') {
          if (!message.payload.open) panelRead.current?.abort();
          onPanelChange?.(message.payload.open);
          const layout = message.payload.open ? (message.payload.layout ?? 'compact') : 'compact';
          const expanded = layout === 'form';
          setPanelLayout(layout);
          if (presentation !== 'embedded') {
            if (expanded && panelPresentationRef.current === null) {
              panelPresentationRef.current = presentation;
              onPresentationChange?.('fullscreen');
            } else if (!expanded && panelPresentationRef.current !== null) {
              const previous = panelPresentationRef.current;
              panelPresentationRef.current = null;
              onPresentationChange?.(previous);
            }
          }
          return;
        }
        if (message.type === 'USER_INTERACTION') {
          if (visible && isAppForeground()) recordUserInteraction();
          return;
        }
        if (message.type === 'ERROR' && message.payload.code.startsWith('bridge-invalid')) {
          recordInvalidBridgeMessage('webview');
          return;
        }
        if (message.type === 'READY') {
          transitionDocument('ready');
          syncNodeSeekMember();
          syncYaohuoFace();
          if (initializationTraceRef.current)
            finishDiagnosticTrace(initializationTraceRef.current, 'success', { state: 'ready' });
          initializationTraceRef.current = null;
          clearReadyTimer();
          setLocalError('');
          if (replacementDocument && initializedReplacement.current === replacementDocument)
            replacementDocument.onReady();
          return;
        }
        if (message.type === 'STATE_CHANGED') {
          if (message.payload.revision < lastRevisionRef.current) return;
          if (message.payload.revision > lastRevisionRef.current) onPendingBodyChange?.(true);
          else if (!message.payload.revision) onPendingBodyChange?.(false);
          lastRevisionRef.current = message.payload.revision;
          setMode(message.payload.mode);
          setEditorState((current) =>
            current.isEmpty === message.payload.isEmpty &&
            current.canUndo === message.payload.canUndo &&
            current.canRedo === message.payload.canRedo
              ? current
              : {
                  ...current,
                  isEmpty: message.payload.isEmpty,
                  canUndo: message.payload.canUndo,
                  canRedo: message.payload.canRedo
                }
          );
          if (modePreferenceRef.current !== message.payload.mode) {
            modePreferenceRef.current = message.payload.mode;
            void AsyncStorage.setItem(modePreferenceKey(intent.site), message.payload.mode).catch((error: unknown) =>
              recordDiagnosticError('webview', 'composer-error', error, { site: intent.site })
            );
          }
          return;
        }
        if (message.type === 'SNAPSHOT') {
          const snapshot = message.payload.snapshot;
          const resolver = message.payload.requestId
            ? snapshotResolversRef.current.get(message.payload.requestId)
            : undefined;
          if (message.payload.requestId && !resolver) return;
          if (snapshot.revision < lastRevisionRef.current) {
            if (resolver) {
              clearTimeout(resolver.timer);
              snapshotResolversRef.current.delete(message.payload.requestId!);
              finishDiagnosticTrace(resolver.trace, 'stale', { reason: 'stale', revision: snapshot.revision });
              resolver.reject(new Error('编辑器返回了过期正文，请重试'));
            }
            return;
          }
          lastRevisionRef.current = snapshot.revision;
          lastConfirmedDraft.current = {
            markdown: snapshot.markdown,
            pendingNodeSeekPolls: snapshot.pendingNodeSeekPolls
          };
          lastExternalSentRef.current = snapshot.markdown;
          onSnapshot(snapshot);
          onPendingBodyChange?.(false);
          setMode(snapshot.mode);
          setEditorState((current) =>
            current.isEmpty === snapshot.isEmpty && current.markdownLength === snapshot.markdown.length
              ? current
              : { ...current, isEmpty: snapshot.isEmpty, markdownLength: snapshot.markdown.length }
          );
          if (snapshot.validationIssues.length) setLocalError(snapshot.validationIssues[0]!.message);
          else if (localError && !rendererGone) setLocalError('');
          if (resolver && message.payload.requestId) {
            clearTimeout(resolver.timer);
            snapshotResolversRef.current.delete(message.payload.requestId);
            finishDiagnosticTrace(resolver.trace, 'success', { revision: snapshot.revision });
            resolver.resolve(snapshot);
          }
          return;
        }
        if (message.type === 'REQUEST_HOST_ACTION') {
          const { action, data } = message.payload;
          const legacyEpoch =
            action === 'prepare-panel' || action === 'upload-image' || action === 'upload-video'
              ? (data as { documentEpoch?: unknown } | undefined)?.documentEpoch
              : undefined;
          const requestEpoch = message.payload.documentEpoch ?? legacyEpoch ?? 0;
          if (requestEpoch !== documentEpochRef.current) return;
          const localEmoji = action === 'load-yaohuo-emoji' && data === 'recent';
          const read =
            !localEmoji && (action === 'load-yaohuo-emoji' || action === 'load-yaohuo-mentions')
              ? new AbortController()
              : null;
          if (read) {
            panelRead.current?.abort();
            panelRead.current = read;
          }
          let imageRequest: ComposerImageHandoff | undefined;
          let panelRequest: object | undefined;
          const reply = (result?: unknown, actionError?: string) => {
            if (requestEpoch !== documentEpochRef.current || !mounted.current) return;
            if (read?.signal.aborted) {
              result = undefined;
              actionError = '面板已关闭';
            }
            send({
              type: 'COMMAND',
              payload: {
                name: 'host-action-result',
                requestId: message.payload.requestId,
                ...(result === undefined ? {} : { result }),
                ...(actionError ? { error: actionError.slice(0, MAX_COMPOSER_ACTION_ERROR_LENGTH) } : {})
              }
            });
          };
          void (async () => {
            try {
              if (
                action !== 'cancel-upload' &&
                action !== 'resolve-linuxdo-upload' &&
                !handoffs.image &&
                isAttachmentUploadInProgress?.()
              )
                throw new Error('请等待当前上传完成');
              if (message.payload.action === 'preview-topic') {
                if (presentation !== 'embedded' || !visible || !isAppForeground() || actionBusy)
                  throw new Error('当前无法打开编辑选项');
                onTogglePreview?.();
                reply();
              } else if (message.payload.action === 'prepare-panel') {
                const epoch = (message.payload.data as { documentEpoch?: unknown } | undefined)?.documentEpoch;
                if (!awaitKeyboardSettled) throw new Error('当前入口尚未准备好编辑工具');
                if (handoffs.panel || handoffs.image || writes.submitting) throw new Error('正在准备编辑操作，请稍候');
                const request = handoffs.claimPanel();
                panelRequest = request;
                const assertCurrent = () => {
                  if (
                    handoffs.panel !== request ||
                    isAttachmentUploadInProgress?.() ||
                    !mounted.current ||
                    !uploadAvailable.current ||
                    !ready ||
                    dismissPanels ||
                    rendererGone ||
                    !isAppForeground() ||
                    currentIntentKey.current !== intentKey ||
                    epoch !== documentEpochRef.current
                  )
                    throw new Error('编辑文档已变化，请重新打开工具');
                };
                assertCurrent();
                handoffs.waitForPanel(request);
                publishHandoffs();
                await awaitKeyboardSettled();
                assertCurrent();
                reply();
              } else if (action === 'upload-image' || action === 'upload-video') {
                if (mediaUploadBlockedReason) throw new Error(mediaUploadBlockedReason);
                const upload =
                  action === 'upload-image' ? onUploadImage : intent.site === 'yaohuo' ? onUploadVideo : undefined;
                if (!upload) throw new Error('当前入口不支持所选媒体上传');
                if (!awaitKeyboardSettled) throw new Error('当前入口尚未准备好选择文件');
                if (
                  writes.submitting ||
                  handoffs.panel ||
                  handoffs.image ||
                  writes.upload?.epoch === documentEpochRef.current
                )
                  throw new Error('正在准备选择，请稍候');
                const data = message.payload.data as { uploadId?: unknown; documentEpoch?: unknown } | undefined;
                const uploadId = data?.uploadId;
                const epoch = data?.documentEpoch;
                if (
                  typeof uploadId !== 'string' ||
                  !uploadId.length ||
                  uploadId.length > 80 ||
                  typeof epoch !== 'number' ||
                  !Number.isInteger(epoch) ||
                  epoch < 0 ||
                  epoch !== documentEpochRef.current
                )
                  throw new Error('编辑文档已变化，请重新选择');
                const handoff = handoffs.claimImage(uploadId, epoch);
                imageRequest = handoff;
                publishHandoffs();
                const assertCurrent = () => {
                  const availability = imageHandoffAvailability.current;
                  if (
                    !handoffs.ownsImage(handoff) ||
                    writes.submitting ||
                    (isAttachmentUploadInProgress?.() && !handoffs.imagePickerOpen) ||
                    !mounted.current ||
                    (!availability.canPrepareImageHandoff &&
                      !(availability.canKeepImageHandoff && handoffs.imagePickerOpen)) ||
                    (pickerRoute && !pickerRoute.isFocused()) ||
                    !isAppForeground() ||
                    currentIntentKey.current !== intentKey ||
                    epoch !== documentEpochRef.current
                  )
                    throw new Error('编辑文档已变化，请重新选择');
                };
                assertCurrent();
                await awaitKeyboardSettled();
                assertCurrent();
                await sendUploadCommand({ name: 'begin-image-upload', uploadId, documentEpoch: epoch });
                assertCurrent();
                const topicUpload = intent.kind === 'create-topic' || intent.kind === 'edit-topic';
                const markdown = topicUpload
                  ? await upload(() => {
                      assertCurrent();
                      handoffs.openImagePicker(handoff);
                    })
                  : await upload();
                if (typeof markdown === 'string' && markdown && topicUpload) {
                  assertCurrent();
                  await sendUploadCommand({ name: 'finish-image-upload', uploadId, documentEpoch: epoch, markdown });
                  reply();
                } else reply(typeof markdown === 'string' ? { markdown } : undefined);
              } else if (action === 'cancel-upload') {
                const id = (data as { uploadId?: unknown } | undefined)?.uploadId;
                const image = handoffs.image;
                const upload = writes.upload;
                if (
                  (image?.epoch === requestEpoch && image.uploadId === id) ||
                  (upload?.epoch === requestEpoch && upload.id === id)
                )
                  onCancelUpload?.();
                reply();
              } else if (action === 'load-yaohuo-emoji' || action === 'remember-yaohuo-emoji') {
                if (intent.site !== 'yaohuo' || (!localEmoji && !uploadAvailable.current))
                  throw new Error('表情面板已关闭');
                const key = 'wz:composer:yaohuo-recent-emoji';
                const readRecent = async () => {
                  const saved = await AsyncStorage.getItem(key);
                  if (!saved) return [];
                  try {
                    const items: unknown = JSON.parse(saved);
                    return Array.isArray(items)
                      ? items.slice(0, 24).flatMap((item) => {
                          const emoji = normalizeYaohuoEmoji(item);
                          return emoji ? [emoji] : [];
                        })
                      : [];
                  } catch {
                    return [];
                  }
                };
                if (action === 'remember-yaohuo-emoji') {
                  const emoji = normalizeYaohuoEmoji(data);
                  if (!emoji) throw new Error('表情无效');
                  const recent = await readRecent();
                  if (requestEpoch !== documentEpochRef.current) return;
                  await AsyncStorage.setItem(
                    key,
                    JSON.stringify([emoji, ...recent.filter((item) => item.urls[0] !== emoji.urls[0])].slice(0, 24))
                  );
                  reply();
                } else if (localEmoji) reply(await readRecent());
                else if (typeof data === 'string' && onLoadYaohuoEmoji)
                  reply(await onLoadYaohuoEmoji(data, read?.signal));
                else throw new Error('表情分类无效');
              } else if (action === 'load-yaohuo-mentions') {
                if (
                  intent.site !== 'yaohuo' ||
                  !onLoadYaohuoMentions ||
                  !uploadAvailable.current ||
                  typeof data !== 'string'
                )
                  throw new Error('当前入口不支持提及用户');
                reply(await onLoadYaohuoMentions(data.slice(0, 20), read?.signal));
              } else if (action === 'select-yaohuo-face') {
                if (
                  intent.site !== 'yaohuo' ||
                  !onSelectYaohuoFace ||
                  !uploadAvailable.current ||
                  !YAOHUO_FACE_ITEMS.some((item) => item.value === data)
                )
                  throw new Error('经典表情无效');
                onSelectYaohuoFace(data as string);
                reply();
              } else if (message.payload.action === 'resolve-linuxdo-upload') {
                if (intent.site !== 'linuxdo' || !onResolveLinuxDoUpload) throw new Error('当前入口不支持图片地址解析');
                const shortUrl = (message.payload.data as { shortUrl?: unknown } | undefined)?.shortUrl;
                if (typeof shortUrl !== 'string') throw new Error('图片短地址不正确');
                reply({ url: await onResolveLinuxDoUpload(shortUrl) });
              } else if (message.payload.action === 'load-linuxdo-templates') {
                if (!onLoadLinuxDoTemplates) throw new Error('当前入口不支持动态模板');
                reply({ templates: await onLoadLinuxDoTemplates() });
              } else if (message.payload.action === 'load-linuxdo-poll-capabilities') {
                if (!onLoadLinuxDoPollCapabilities) throw new Error('当前入口不支持 LinuxDo 投票配置');
                reply(await onLoadLinuxDoPollCapabilities());
              } else {
                if (!onUseLinuxDoTemplate) throw new Error('当前入口不支持动态模板');
                const data = message.payload.data as { id?: unknown } | undefined;
                const id = String(data?.id || '').trim();
                if (!id) throw new Error('模板 id 不正确');
                await onUseLinuxDoTemplate(id);
                reply({ used: true });
              }
            } catch (actionError) {
              if (imageRequest && imageRequest.epoch === documentEpochRef.current)
                send({
                  type: 'COMMAND',
                  payload: {
                    name: 'finish-image-upload',
                    uploadId: imageRequest.uploadId,
                    documentEpoch: imageRequest.epoch
                  }
                });
              reply(undefined, (actionError instanceof Error && actionError.message) || '操作失败');
            } finally {
              if (read && panelRead.current === read) panelRead.current = null;
              if (panelRequest && handoffs.panel === panelRequest) {
                handoffs.releasePanel(panelRequest);
                if (mounted.current) publishHandoffs();
              }
              if (imageRequest && handoffs.image === imageRequest) {
                handoffs.releaseImage(imageRequest);
                if (mounted.current) publishHandoffs();
              }
            }
          })();
          return;
        }
        if (message.payload.revision >= lastRevisionRef.current) {
          const editorError = (
            ['markdown-invalid', 'markdown-parse-failed', 'image-upload-pending', 'template-usage-failed'] as const
          ).find((code) => code === message.payload.code);
          const trace = beginDiagnosticTrace('webview', 'composer-error', {
            site: intent.site,
            revision: message.payload.revision
          });
          finishDiagnosticTrace(
            trace,
            editorError === 'markdown-invalid' || editorError === 'image-upload-pending' ? 'blocked' : 'failure',
            { reason: 'invalid_response', ...(editorError ? { editorError } : {}) }
          );
          setLocalError(message.payload.message);
        }
      },
      [
        intent.kind,
        intent.site,
        intentKey,
        currentIntentKey,
        clearReadyTimer,
        localError,
        onLoadLinuxDoPollCapabilities,
        onResolveLinuxDoUpload,
        onLoadLinuxDoTemplates,
        onSnapshot,
        onPendingBodyChange,
        onUploadImage,
        onUploadVideo,
        onCancelUpload,
        onLoadYaohuoEmoji,
        onLoadYaohuoMentions,
        onSelectYaohuoFace,
        pickerRoute,
        onUseLinuxDoTemplate,
        onTogglePreview,
        onPanelChange,
        onReturnToEditor,
        replacementDocument,
        onPresentationChange,
        presentation,
        actionBusy,
        awaitKeyboardSettled,
        dismissPanels,
        readOnly,
        ready,
        recordInvalidBridgeMessage,
        rendererGone,
        send,
        sendUploadCommand,
        syncNodeSeekMember,
        syncYaohuoFace,
        transitionDocument,
        visible,
        uploadAvailable,
        imageHandoffAvailability,
        isAttachmentUploadInProgress,
        mediaUploadBlockedReason,
        handoffs,
        publishHandoffs,
        writes
      ]
    );

    const changeMode = useCallback(
      (nextMode: ComposerMode) => {
        setLocalError('');
        webViewRef.current?.requestFocus();
        send({ type: 'SET_MODE', payload: { mode: nextMode } });
      },
      [send]
    );

    const runToolbarAction = (action: ComposerToolbarAction) => {
      if (
        !acceptsDocumentCommands() ||
        !toolbarState ||
        !visible ||
        isAttachmentUploadInProgress?.() ||
        readOnly ||
        dismissPanels ||
        rendererGone ||
        actionBusy ||
        writes.submitting ||
        handoffs.panel ||
        handoffs.image
      )
        return;
      recordUserInteraction();
      send({ type: 'COMMAND', payload: { name: 'toolbar-action', documentEpoch: documentEpochRef.current, action } });
    };

    const pickAttachment = async () => {
      const epoch = documentEpochRef.current;
      const canPick = () =>
        ownsDocument(epoch) &&
        attachmentPicker.current.available &&
        Boolean(attachmentPicker.current.open) &&
        !writes.submitting &&
        !writes.upload &&
        !handoffs.image &&
        pickerRoute?.isFocused() !== false &&
        isAppForeground();
      if (!awaitKeyboardSettled || handoffs.panel || !canPick()) return;

      recordUserInteraction();
      const request = handoffs.claimPanel();
      handoffs.waitForPanel(request);
      publishHandoffs();
      try {
        send({ type: 'COMMAND', payload: { name: 'blur' } });
        await awaitKeyboardSettled();
        if (handoffs.panel !== request || !canPick()) return;
        handoffs.releasePanel(request);
        publishHandoffs();
        await attachmentPicker.current.open?.();
      } catch (error) {
        if (canPick()) setLocalError(error instanceof Error ? error.message : '无法选择附件');
      } finally {
        if (handoffs.panel === request) {
          handoffs.releasePanel(request);
          if (mounted.current) publishHandoffs();
        }
      }
    };

    const submit = useCallback(() => {
      if (writes.submitting || handoffs.image || handoffs.panel || submission.current.actionBusy) return;
      const documentEpoch = documentEpochRef.current;
      if (!ownsDocument(documentEpoch) || !submission.current.available) return;
      const request = writes.claimSubmission(documentEpoch);
      if (!request) return;
      const ownsSubmission = () => writes.ownsSubmission(request) && ownsDocument(documentEpoch);
      setLocalError('');
      void requestSnapshot()
        .then((snapshot) => {
          if (
            !ownsSubmission() ||
            !submission.current.available ||
            submission.current.actionBusy ||
            handoffs.image ||
            handoffs.panel
          )
            return;
          if (snapshot.validationIssues.length) {
            setLocalError(snapshot.validationIssues[0]!.message);
            return;
          }
          if (snapshot.isEmpty) {
            setLocalError('请输入回复内容');
            return;
          }
          const settleSubmission: ComposerSubmissionSettlement = async (complete) => {
            if (!ownsSubmission()) return false;
            let completed = false;
            try {
              // The runtime locks this document while capturing it. Editor transactions can
              // advance the revision without changing the Markdown or any pending poll.
              const current = await requestSnapshot({ submission: { documentEpoch } });
              if (
                ownsSubmission() &&
                current.markdown === snapshot.markdown &&
                current.validationIssues.length === 0 &&
                JSON.stringify(current.pendingNodeSeekPolls) === JSON.stringify(snapshot.pendingNodeSeekPolls)
              )
                completed = complete();
              return completed;
            } catch {
              return false;
            } finally {
              // A successful React settlement keeps the old document locked until its replacement INIT.
              if (!completed && writes.ownsSubmission(request) && documentEpochRef.current === documentEpoch)
                send({ type: 'SET_READ_ONLY', payload: { readOnly: Boolean(currentReadOnly.current) } });
            }
          };
          return submission.current.onSubmit?.(snapshot, settleSubmission);
        })
        .catch((snapshotError) => {
          if (ownsSubmission())
            setLocalError(snapshotError instanceof Error ? snapshotError.message : '无法取得最新正文');
        })
        .finally(() => {
          writes.releaseSubmission(request);
        });
    }, [currentReadOnly, handoffs, ownsDocument, requestSnapshot, send, submission, writes]);

    const submissionState = { submitting, isSubmitting: () => writes.submitting };
    const replyOptions = headerAccessory?.(submissionState);
    const displayError = localError || error || disabledReason;
    const CloseIcon = closeLabel.includes('收起') ? ChevronDown : X;
    const embedded = presentation === 'embedded';
    const yaohuoToolOpen = yaohuoReply && Boolean(toolbarState?.builder);
    const sendBusy = submitting || (actionBusy && !mediaBusy && !(inlineUpload && (uploadId || uploadProgress)));
    const modeSwitch = (
      <View accessibilityRole="tablist" style={styles.modeSwitch}>
        {(['rich', 'source'] as const).map((value) => {
          const active = mode === value;
          const label = value === 'rich' ? '富文本' : '源码';
          const ModeIcon = value === 'rich' ? TextCursorInput : CodeXml;
          return (
            <Pressable
              key={value}
              accessibilityRole="tab"
              accessibilityLabel={label}
              accessibilityState={{ selected: active, disabled: readOnly }}
              disabled={readOnly}
              style={[styles.modeButton, active && styles.modeButtonActive]}
              onPress={() => changeMode(value)}
            >
              <ModeIcon color={active ? theme.primary : theme.muted} size={19} strokeWidth={1.9} />
            </Pressable>
          );
        })}
      </View>
    );
    const historyActions = (
      <>
        <IconButton
          ghost
          iconOnly
          icon={Undo2}
          iconSize={19}
          label="撤销"
          disabled={readOnly || !ready || !editorState.canUndo}
          onPress={() => send({ type: 'COMMAND', payload: { name: 'undo' } })}
        />
        <IconButton
          ghost
          iconOnly
          icon={Redo2}
          iconSize={19}
          label="重做"
          disabled={readOnly || !ready || !editorState.canRedo}
          onPress={() => send({ type: 'COMMAND', payload: { name: 'redo' } })}
        />
      </>
    );
    const count = ready ? `${editorState.markdownLength} 字符` : '编辑器初始化中';

    return (
      <View ref={toolbarHostRef} collapsable={false} style={styles.root}>
        {!embedded && !expandedPanel ? (
          <>
            <View testID="structured-composer-header" style={[styles.header, yaohuoReply && styles.replyHeader]}>
              <IconButton
                ghost
                iconOnly
                icon={CloseIcon}
                iconSize={20}
                label={closeLabel}
                onPress={() => onOpenChange?.(false)}
              />
              <View style={styles.headerBody}>
                <Text accessibilityRole={yaohuoReply ? 'header' : undefined} numberOfLines={1} style={styles.title}>
                  {title}
                </Text>
              </View>
              {modeSwitch}
              <IconButton
                ghost
                iconOnly
                icon={presentation === 'fullscreen' ? Minimize2 : Maximize2}
                iconSize={20}
                label={presentation === 'fullscreen' ? '退出全屏' : '全屏'}
                onPress={() => onPresentationChange?.(presentation === 'fullscreen' ? 'sheet' : 'fullscreen')}
              />
            </View>
            {replyOptions ? (
              <View testID="structured-composer-reply-options" style={styles.replyOptions}>
                {replyOptions}
              </View>
            ) : null}
          </>
        ) : null}
        <View
          ref={editorFrameRef}
          collapsable={false}
          testID="structured-composer-editor-frame"
          style={styles.editorFrame}
        >
          {rendererGone ? (
            <View style={styles.rendererGone}>
              <Text style={[styles.message, styles.error]}>编辑器进程已退出，最后确认草稿仍在。</Text>
              <AppButton label="重载编辑器" onPress={reloadEditor} />
            </View>
          ) : (
            <WebView
              key={webViewKey}
              ref={webViewRef}
              testID="structured-composer-webview"
              source={source}
              style={styles.webView}
              originWhitelist={['https://composer.local']}
              javaScriptEnabled
              domStorageEnabled={false}
              cacheEnabled
              saveFormDataDisabled
              sharedCookiesEnabled={false}
              thirdPartyCookiesEnabled={false}
              allowFileAccess={false}
              allowFileAccessFromFileURLs={false}
              allowUniversalAccessFromFileURLs={false}
              javaScriptCanOpenWindowsAutomatically={false}
              setSupportMultipleWindows={false}
              mixedContentMode="never"
              automaticallyAdjustContentInsets={false}
              androidLayerType="hardware"
              androidPrewarmOnWindowVisible
              nestedScrollEnabled
              overScrollMode="never"
              onLoadEnd={() => {
                if (activeWebViewKey.current === webViewKey) transitionDocument('web-loaded');
              }}
              onMessage={(event) => {
                if (activeWebViewKey.current === webViewKey) handleMessage(event);
              }}
              onRenderProcessGone={() => {
                if (activeWebViewKey.current !== webViewKey) return;
                activeWebViewKey.current += 1;
                const trace = beginDiagnosticTrace('webview', 'composer-error', {
                  site: intent.site,
                  revision: lastRevisionRef.current
                });
                finishDiagnosticTrace(trace, 'failure', { reason: 'renderer_gone' });
                discardDocumentOperations('renderer_gone');
                transitionDocument('renderer-gone');
                setLocalError('编辑器进程已退出，最后确认草稿仍在');
              }}
              onShouldStartLoadWithRequest={(request: WebViewNavigation) =>
                request.url === 'about:blank' || request.url.startsWith('https://composer.local/')
              }
            />
          )}
        </View>
        {initializationTimedOut && !rendererGone ? <AppButton label="重载编辑器" onPress={reloadEditor} /> : null}
        {!expandedPanel && !expressionPanel ? attachmentPreview?.(submissionState) : null}
        {!readOnly && !expandedPanel && !expressionPanel && !rendererGone ? (
          <ComposerToolbar
            state={toolbarState}
            site={intent.site}
            intentKind={intent.kind}
            yaohuoFace={yaohuoFace}
            onPickAttachment={onPickAttachment ? () => void pickAttachment() : undefined}
            disabled={
              !ready ||
              !toolbarState ||
              !visible ||
              Boolean(dismissPanels) ||
              actionBusy ||
              submitting ||
              panelHandoffPending ||
              imageHandoffPending ||
              attachmentUploadBusy
            }
            onAction={runToolbarAction}
            viewportRef={editorFrameRef}
            hostRef={toolbarHostRef}
            menuHostName={toolbarMenuHost}
          />
        ) : null}
        {!inlineUpload ? (
          <UploadFeedback progress={uploadProgress} onCancel={onCancelUpload} style={styles.uploadFeedback} />
        ) : null}
        {status ? (
          <Text accessibilityLiveRegion="polite" style={styles.message}>
            {status}
          </Text>
        ) : null}
        {displayError ? (
          <Text accessibilityLiveRegion="polite" style={[styles.message, styles.error]}>
            {displayError}
          </Text>
        ) : null}
        {onCloseWithConfirmedDraft && (
          <AppButton compact label="按上次草稿收起，最新输入可能丢失" onPress={onCloseWithConfirmedDraft} />
        )}
        {(!embedded || readOnly) && !expandedPanel && !expressionPanel ? (
          <View testID="structured-composer-footer" style={styles.footer}>
            {embedded ? (
              footerActions
            ) : (
              <>
                <View style={styles.footerBody}>
                  <Text numberOfLines={1} style={[styles.metaText, { fontVariant: ['tabular-nums'] }]}>
                    {count}
                  </Text>
                </View>
                {historyActions}
                <AppButton
                  compact={!yaohuoReply}
                  minWidth={76}
                  style={yaohuoReply ? styles.replyButton : undefined}
                  variant="solid"
                  accessibilityLabel={submitLabel}
                  label={sendBusy ? '发送中' : submitLabel}
                  loading={sendBusy}
                  disabled={
                    !ready ||
                    actionBusy ||
                    submitting ||
                    panelHandoffPending ||
                    imageHandoffPending ||
                    editorState.isEmpty ||
                    Boolean(disabledReason) ||
                    yaohuoToolOpen ||
                    rendererGone
                  }
                  onPress={submit}
                />
              </>
            )}
          </View>
        ) : null}
        <PortalHost name={toolbarMenuHost} />
      </View>
    );
  }
);

StructuredReplyComposer.displayName = 'StructuredReplyComposer';

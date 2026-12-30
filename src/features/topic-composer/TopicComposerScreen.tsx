import { actionTarget } from '@/ui/theme/layout';
import {
  useComposerKeyboardSource,
  type KeyboardSource,
  type PublishKeyboardSource
} from '@/ui/hooks/useComposerKeyboardSource';
import { AppSwitch as Switch } from '@/ui/controls/InputControls';
import { ActivityIndicator } from 'react-native-paper';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { focusManager } from '@tanstack/react-query';
import {
  Keyboard,
  Pressable,
  ScrollView,
  StatusBar as NativeStatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
  type TextInputInstance
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, {
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  runOnJS,
  type SharedValue
} from 'react-native-reanimated';
import { KeyboardState } from 'react-native-keyboard-controller';
import {
  Check,
  Circle,
  CircleCheck,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Eye,
  ImagePlus,
  Paperclip,
  Pencil,
  Trash2
} from 'lucide-react-native';
import { sourceCatalog, topicCreationSources } from '@/domain/forum/sourceCatalog';
import { canonicalTopicUrl } from '@/domain/reader/readerData';
import type { TopicComposerRouteRuntimeValue } from './TopicComposerRouteRuntime';
import type { TopicDraftAttachment } from '@/domain/forum/topicComposer';
import { requiredTagGroupMessage, validateTopicDraft, validateTopicEdit } from '@/domain/forum/topicComposer';
import { createTopicComposerPanels, type TopicComposerPanel, type TopicPanelRequest } from './topicComposerPanels';
import type { SiteSessionViewModels } from '@/domain/session/siteSessionState';
import { accountSessionIdentityKey } from '@/domain/session/siteSessionState';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import { LoadingState } from '@/ui/controls/FeedbackStates';
import { ModalSheetFrame, ModalSheetHeader } from '@/ui/controls/ModalSheetFrame';
import { TOUCH_HIT_SLOP } from '@/ui/controls/touchTarget';
import { NavigationBackdropProvider, NavigationGlass } from '@/ui/navigation/NavigationGlass';
import { StructuredReplyComposer } from '@/ui/composer/StructuredReplyComposer';
import { ComposerKeyboardHost, type ComposerKeyboardHostHandle } from '@/ui/composer/ComposerKeyboardHost';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createTopicComposerStyles } from './topicComposerStyles';
import { useStartupPageLayout } from '@/ui/navigation/startupPageLayout';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useKeyboardHandoff } from '@/ui/hooks/useKeyboardHandoff';
import { useComposerKeyboardAdmission, visibleComposerKeyboardHeight } from '@/ui/hooks/useComposerKeyboardAdmission';
import type { useTopicComposerController } from './useTopicComposerController';
import { Field, kindLabels, TopicAttachmentPanel, YaohuoTopicOptions } from './TopicComposerSheets';
import { TopicSelectionPanel } from './TopicSelectionPanel';
import { useTopicTagSearch } from './useTopicTagSearch';
import { isUnresolvedSubmission, manualSubmissionOutcome } from '@/domain/forum/topicDraftState';

type Controller = ReturnType<typeof useTopicComposerController>;

function rankLabel(rank: number) {
  if (rank === 255) return '私有';
  return rank ? `Lv${rank}` : '公开';
}

function topicSettingsSummary(draft: Controller['draft'], editing: boolean) {
  if (!draft) return '';
  if (draft.source === 'nodeseek') return rankLabel(draft.rank);
  if (draft.source === 'linuxdo') return draft.postVoting ? '问答主题' : '普通主题';
  if (editing) return '追加悬赏';
  if (draft.kind !== 'normal') return kindLabels[draft.kind];
  return draft.reward ? `悬赏 ${draft.reward} 妖晶` : '普通帖';
}

function groupAttachments(files: TopicDraftAttachment[] = [], fileKind?: 'attachment' | 'yaohuo-file') {
  const imageAttachments: TopicDraftAttachment[] = [];
  const fileAttachments: TopicDraftAttachment[] = [];
  let unresolvedPanel: 'images' | 'attachments' | undefined;
  let pendingImage = false;
  for (const file of files) {
    const media = file.kind === 'image' || file.kind === 'video';
    if (file.status === 'unknown') unresolvedPanel ??= media ? 'images' : 'attachments';
    if (media) {
      imageAttachments.push(file);
      if (file.status !== 'uploaded') pendingImage = true;
    } else if (file.kind === fileKind) fileAttachments.push(file);
  }
  return { imageAttachments, fileAttachments, pendingImage, unresolvedPanel };
}

function TopicComposerKeyboardObserver({
  bottomInset,
  publish,
  pickerReady,
  onOpened
}: {
  bottomInset: number;
  publish: PublishKeyboardSource;
  pickerReady: SharedValue<boolean>;
  onOpened: () => void;
}) {
  const keyboard = useComposerKeyboardSource(publish);
  useAnimatedReaction(
    () =>
      keyboard.height.value === 0 &&
      (keyboard.state.value === KeyboardState.CLOSED || keyboard.state.value === KeyboardState.UNKNOWN),
    (ready) => pickerReady.set(ready)
  );
  // A positive height can belong to the previous hide; only a new OPEN confirms the return.
  useAnimatedReaction(
    () => keyboard.state.value === KeyboardState.OPEN && keyboard.height.value > bottomInset,
    (opened, previous) => {
      if (opened && !previous) runOnJS(onOpened)();
    }
  );
  useEffect(
    () => () => {
      pickerReady.set(false);
    },
    [pickerReady]
  );
  return null;
}

export function TopicComposerScreen({
  active = true,
  routeFocus,
  editorEnabled = true,
  controller: c,
  sessions,
  enabledSources,
  onBack,
  onOpenAccount,
  onCheckAccount,
  onOpenMyTopics,
  onOpenOriginal,
  onManageSources
}: {
  active?: boolean;
  routeFocus?: { isFocused: () => boolean; addListener: (name: 'blur', callback: () => void) => () => void };
  editorEnabled?: boolean;
  controller: Controller;
  sessions: SiteSessionViewModels;
  enabledSources: readonly string[];
  onBack: () => void;
  onOpenAccount: TopicComposerRouteRuntimeValue['openAccount'];
  onCheckAccount: TopicComposerRouteRuntimeValue['checkAccount'];
  onOpenMyTopics: (identityKey: string) => void;
  onOpenOriginal: (url: string) => void;
  onManageSources: () => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createTopicComposerStyles);
  const onLayout = useStartupPageLayout();
  const insets = useSafeAreaInsets();
  const [titleEditing, setTitleEditing] = useState(false);
  const [titleMetadataExpanded, setTitleMetadataExpanded] = useState(false);
  const [keyboardShown, setKeyboardShown] = useState(false);
  const [editorPanelOpen, setEditorPanelOpen] = useState(false);
  const [pendingBodyDraft, setPendingBodyDraft] = useState<string | null>(null);
  const [editorFocusPending, setEditorFocusPending] = useState(false);
  const returnToEditor = useCallback(() => {
    setTitleMetadataExpanded(false);
    if (editorPanelOpen || !keyboardShown) setEditorFocusPending(true);
  }, [editorPanelOpen, keyboardShown]);
  const keyboardOpened = useCallback(() => {
    setTitleMetadataExpanded(false);
    setKeyboardShown(true);
    setEditorFocusPending(false);
  }, []);
  const changeEditorPanel = useCallback((open: boolean) => {
    setEditorPanelOpen(open);
    if (open) setEditorFocusPending(false);
  }, []);
  const [keyboard, setKeyboard] = useState<KeyboardSource | null>(null);
  const pickerReady = useSharedValue(false);
  const keyboardHost = useRef<ComposerKeyboardHostHandle>(null);
  const modalKeyboardHost = useRef<ComposerKeyboardHostHandle>(null);
  // The Modal has its own window. Its native completion owns IME readiness;
  // reuse the handoff's UI-frame check without subscribing the Activity again.
  const modalPickerReady = useSharedValue(true);
  const { foreground, retainedWhileBackground, ignoreOldKeyboard, resumedKeyboardHeight, onImeInsets } =
    useComposerKeyboardAdmission(keyboard);
  // Each mapper must capture the shared inputs itself to receive native IME frames.
  useAnimatedReaction(
    () =>
      visibleComposerKeyboardHeight(
        keyboard,
        foreground,
        retainedWhileBackground,
        ignoreOldKeyboard,
        resumedKeyboardHeight
      ) > insets.bottom,
    (shown, previous) => {
      if (shown !== previous) runOnJS(setKeyboardShown)(shown);
    }
  );
  const keyboardStyle = useAnimatedStyle(() => {
    const height = visibleComposerKeyboardHeight(
      keyboard,
      foreground,
      retainedWhileBackground,
      ignoreOldKeyboard,
      resumedKeyboardHeight
    );
    return { paddingBottom: Math.max(0, height - insets.bottom) };
  });
  const metadataCollapsed =
    !titleEditing && !titleMetadataExpanded && (keyboardShown || editorPanelOpen || editorFocusPending);
  const [panelFlow] = useState(createTopicComposerPanels);
  const [presentation, setPanelView] = useState(panelFlow.presentation);
  const { panel } = presentation;
  const publishPanels = useCallback(() => setPanelView(panelFlow.presentation), [panelFlow]);
  const presentPanel = useCallback(
    (next: TopicComposerPanel) => {
      panelFlow.show(next);
      publishPanels();
    },
    [panelFlow, publishPanels]
  );
  useLayoutEffect(() => routeFocus?.addListener('blur', () => presentPanel(null)), [presentPanel, routeFocus]);
  useEffect(() => () => panelFlow.cancel(), [panelFlow]);
  const panelOwner = useCommittedRef({ active, busy: c.busy, draftId: c.draft?.id });
  const settleKeyboard = useKeyboardHandoff(pickerReady, active && panel === null, keyboardHost);
  const awaitModalKeyboardSettled = useKeyboardHandoff(modalPickerReady, active && panel !== null, modalKeyboardHost);
  const [preview, setPreview] = useState(false);
  const uploading = c.attachmentPhase === 'uploading';
  const attachmentBusy = c.attachmentPhase !== 'idle';
  const togglePreview = () => {
    if (c.busy || attachmentBusy) return;
    Keyboard.dismiss();
    setPreview((value) => !value);
  };
  const [tagQuery, setTagQuery] = useState('');
  const [categoryQuery, setCategoryQuery] = useState('');
  const [bodyFocusSignal, setBodyFocusSignal] = useState(0);
  const [insertionError, setInsertionError] = useState('');
  const [descriptionFileUri, setDescriptionFileUri] = useState<string | null>(null);
  const titleRef = useRef<TextInputInstance>(null);
  const awaitKeyboardSettled = useCallback(async () => {
    await settleKeyboard();
    if (titleEditing) {
      titleRef.current?.blur();
      setTitleEditing(false);
    }
  }, [settleKeyboard, titleEditing]);
  const { draft, context, searchTags } = c;
  const appFocused = useSyncExternalStore(focusManager.subscribe, () => focusManager.isFocused());
  const rulesLoading = c.contextLoading && !context;
  const editorObscured = Boolean(
    draft &&
    (c.loading ||
      !c.enabled ||
      draft.source !== c.source ||
      draft.identityKey !== accountSessionIdentityKey(sessions[draft.source]))
  );
  const tagSearch = useTopicTagSearch({
    context,
    draft,
    enabled: active && appFocused && panel === 'tags' && !editorObscured,
    query: tagQuery,
    search: searchTags
  });
  const freshTagResult = tagSearch.rulesCurrent ? tagSearch.result : undefined;
  const allowed = (field: keyof NonNullable<typeof c.editContext>['permissions']) =>
    !c.editing || (!c.replacementDocument && c.editContext?.permissions[field] === true);
  const yaohuo = draft?.source === 'yaohuo';
  const titleEditable = !c.busy && !c.traveling && !(yaohuo && preview) && allowed('title');
  const bodyReadOnly = c.busy || c.traveling || preview || !allowed('body');
  useEffect(() => {
    if (titleEditing || !active || !appFocused || panel !== null || bodyReadOnly || editorObscured)
      setEditorFocusPending(false);
  }, [active, appFocused, bodyReadOnly, editorFocusPending, editorObscured, panel, titleEditing]);
  const draftErrors = useMemo(
    () =>
      draft && context
        ? c.editing && c.editContext
          ? validateTopicEdit(draft, c.editContext)
          : validateTopicDraft(draft, context)
        : {},
    [draft, context, c.editing, c.editContext]
  );
  const invalidPostType =
    (draft?.source === 'linuxdo' && context?.source === 'linuxdo' && draft.postVoting && !context.postVotingEnabled) ||
    (draft?.source === 'yaohuo' && context?.source === 'yaohuo' && !context.kinds.includes(draft.kind));
  const categoryError =
    c.errors.categoryId || (draft?.categoryId || invalidPostType ? draftErrors.categoryId : undefined);
  const rankError = c.errors.rank || draftErrors.rank;
  const tagsMessage =
    c.errors.tags ||
    draftErrors.tags ||
    (draft?.source === 'linuxdo' && freshTagResult?.requiredGroup
      ? requiredTagGroupMessage(freshTagResult.requiredGroup)
      : '');
  const tagsError = c.errors.tags || (draft?.source === 'linuxdo' && draft.tags.length ? tagsMessage : undefined);
  const tagsHint = tagsError ? undefined : tagsMessage;
  const category = useMemo(
    () => context?.categories.find((item) => item.id === draft?.categoryId),
    [context?.categories, draft?.categoryId]
  );
  const mediaTitle = draft?.source === 'linuxdo' ? '附件' : '文件';
  const imageHistoryLabel = draft?.source === 'yaohuo' ? '图片与视频上传记录' : '图片上传记录';
  const fileKind =
    draft?.source === 'linuxdo'
      ? 'attachment'
      : draft?.source === 'yaohuo' && draft.kind === 'files'
        ? 'yaohuo-file'
        : undefined;
  const hasFilePanel = Boolean(fileKind);
  const { imageAttachments, fileAttachments, pendingImage, unresolvedPanel } = useMemo(
    () => groupAttachments(draft?.attachments, fileKind),
    [draft?.attachments, fileKind]
  );
  const mediaLabel = `${mediaTitle}${fileAttachments.length ? ` ${fileAttachments.length}` : ''}`;
  const errorPanel = useMemo(() => {
    if (!hasFilePanel || pendingImage) return 'images';
    if (draft?.source !== 'linuxdo' || !imageAttachments.length) return 'attachments';
    if (!fileAttachments.length) return 'images';
    // Only a mixed LinuxDo selection needs a second validation to locate the error.
    if (
      c.errors.attachments &&
      context?.source === 'linuxdo' &&
      validateTopicDraft({ ...draft, attachments: imageAttachments }, context).attachments
    )
      return 'images';
    return 'attachments';
  }, [c.errors.attachments, context, draft, fileAttachments.length, hasFilePanel, imageAttachments, pendingImage]);
  const attachmentErrorPanel = useCommittedRef<'images' | 'attachments'>(errorPanel);
  const settingsSummary = topicSettingsSummary(draft, c.editing);
  const unresolved = Boolean(c.receiptRecovery) || isUnresolvedSubmission(c.attempt);
  const outcome = manualSubmissionOutcome(c.attempt);
  const checkMyTopics = yaohuo && !c.editing && unresolved;
  const checkYaohuoEdit = yaohuo && c.editing && unresolved;
  const publishNotice = (checkMyTopics || checkYaohuoEdit) && !c.busy ? c.attempt?.result?.message : undefined;
  const hasPanelAccess = () =>
    (!routeFocus || routeFocus.isFocused()) &&
    panelFlow.presentation === presentation &&
    panelOwner.current.draftId === draft?.id;
  function panelAction<Args extends unknown[]>(action: (...args: Args) => unknown) {
    return (...args: Args) => {
      if (hasPanelAccess()) action(...args);
    };
  }
  const changePanelDraft = panelAction(c.change);
  const currentPanelRequest = (request: TopicPanelRequest) => hasPanelAccess() && panelFlow.owns(request);
  const currentPanelAccess = (request: TopicPanelRequest) =>
    currentPanelRequest(request) && panelOwner.current.active && !panelOwner.current.busy;
  const openPanel = async (next: TopicComposerPanel) => {
    if (!hasPanelAccess() || c.busy) return;
    const request = panelFlow.opening(next);
    if (!request) return;
    setInsertionError('');
    try {
      await (panel === null ? awaitKeyboardSettled() : awaitModalKeyboardSettled());
      if (!currentPanelAccess(request) || !focusManager.isFocused()) return;
      if (next === 'attachments' || next === 'images') setPreview(false);
      if (next === 'categories') setCategoryQuery('');
      if (next === 'tags' && !tagSearch.rulesCurrent) tagSearch.retry();
      if (panelFlow.opened(request)) publishPanels();
    } catch (cause) {
      if (currentPanelAccess(request))
        setInsertionError(cause instanceof Error ? cause.message : '键盘尚未收起，请重试');
    } finally {
      panelFlow.finished(request);
    }
  };
  const reviewLatest = async () => {
    if (hasPanelAccess() && (await c.reviewLatest())) await openPanel('latest');
  };
  const pickPanelAttachment = async (kind: 'attachment' | 'yaohuo-file') => {
    if (!hasPanelAccess()) return;
    const request = panelFlow.working('pick');
    if (!request) return;
    setInsertionError('');
    try {
      await awaitModalKeyboardSettled();
      if (!currentPanelAccess(request) || !focusManager.isFocused()) return;
      await c.pickAttachments(kind, 'panel');
    } catch (cause) {
      if (currentPanelAccess(request))
        setInsertionError(cause instanceof Error ? cause.message : '选择附件失败，请重试');
    } finally {
      panelFlow.finished(request);
    }
  };

  useEffect(() => {
    setPreview(false);
    presentPanel(null);
    setTagQuery('');
    setInsertionError('');
    setDescriptionFileUri(null);
    setTitleMetadataExpanded(false);
    setEditorPanelOpen(false);
    setEditorFocusPending(false);
  }, [draft?.id, presentPanel]);
  useEffect(() => {
    if (uploading) {
      panelFlow.uploadStarted();
      publishPanels();
    }
  }, [uploading, panelFlow, publishPanels]);
  useEffect(() => {
    if (editorObscured || (routeFocus && !routeFocus.isFocused())) return;
    if (c.errors.title) {
      setPreview(false);
      titleRef.current?.focus();
    } else if (c.errors.categoryId) presentPanel('categories');
    else if (c.errors.tags) presentPanel('tags');
    else if (c.errors.attachments) presentPanel(attachmentErrorPanel.current);
    else if (c.errors.body || (draft?.source === 'nodeseek' && c.errors.poll)) {
      setPreview(false);
      setBodyFocusSignal((value) => value + 1);
    } else if (
      c.errors.rank ||
      c.errors.reward ||
      c.errors.additionalReward ||
      c.errors.gift ||
      c.errors.poll ||
      c.errors.resources
    )
      presentPanel('options');
  }, [attachmentErrorPanel, c.errors, draft?.source, editorObscured, presentPanel, routeFocus]);
  const insertAndClose = async (markup: string) => {
    if (!hasPanelAccess() || c.busy || preview) return;
    const request = panelFlow.working('insert');
    if (!request) return;
    setInsertionError('');
    try {
      await c.insertMarkup(markup);
      if (currentPanelRequest(request) && panelFlow.closed(request)) publishPanels();
    } catch (error) {
      if (currentPanelRequest(request)) setInsertionError(error instanceof Error ? error.message : '插入失败，请重试');
    } finally {
      panelFlow.finished(request);
    }
  };
  const rebaseAndClose = async () => {
    if (!hasPanelAccess()) return;
    const request = panelFlow.working('rebase');
    if (!request) return;
    try {
      const saved = await c.rebaseEdit();
      if (saved && currentPanelRequest(request) && panelFlow.closed(request)) publishPanels();
    } finally {
      panelFlow.finished(request);
    }
  };
  const panelTitle = {
    latest: '原站最新内容',
    sites: '选择发帖网站',
    more: '附件与草稿',
    options: '帖子设置',
    categories: '选择版块',
    tags: '选择标签',
    attachments: mediaTitle,
    images: imageHistoryLabel
  };
  const footerActions = yaohuo ? undefined : (
    <View style={styles.tools}>
      <IconButton
        icon={preview ? Pencil : Eye}
        iconOnly
        iconSize={21}
        label={preview ? '继续编辑' : '预览'}
        disabled={c.busy || attachmentBusy}
        onPress={togglePreview}
      />
    </View>
  );
  const accountName = c.session?.currentUser?.username || c.session?.statusLabel || '选择发帖账号';
  const saveStatus = uploading ? '上传中…' : c.saveStatus;
  const siteIdentity = (
    <View style={[styles.siteIdentity, yaohuo && styles.yaohuoIdentity]}>
      <View style={[styles.siteName, yaohuo && styles.yaohuoSiteName]}>
        <Text numberOfLines={1} style={[styles.heading, yaohuo && styles.yaohuoHeading]}>
          {c.source ? sourceCatalog[c.source].label : '发帖'}
        </Text>
        {!c.editing ? <ChevronDown color={theme.ink} size={15} accessible={false} /> : null}
        {yaohuo ? (
          <Text numberOfLines={1} style={styles.muted}>
            {accountName}
          </Text>
        ) : null}
      </View>
      <Text numberOfLines={1} style={styles.muted}>
        {yaohuo ? saveStatus : draft ? `${accountName} · ${saveStatus}` : accountName}
      </Text>
    </View>
  );
  const submitDisabled =
    !draft ||
    (c.editing && !c.hasChanges && !(allowed('body') && pendingBodyDraft === draft.id)) ||
    !context ||
    !editorEnabled ||
    c.busy ||
    c.traveling ||
    c.loading ||
    c.contextLoading ||
    Boolean(c.replacementDocument) ||
    attachmentBusy ||
    unresolved ||
    !c.session?.hasConfirmedAccount ||
    !c.enabled;
  const checkingAccount = Boolean(
    c.session?.isVerifying ||
    c.session?.loggingOut ||
    c.session?.status === 'verifying' ||
    c.session?.status === 'authorizing'
  );
  const renderDraftRecovery = () => {
    if (c.loading && (!draft || c.enabled)) return <LoadingState compact text="恢复草稿中" />;
    if (!c.enabled)
      return (
        <>
          <Text style={styles.text}>此网站已停用</Text>
          <AppButton label="管理内容来源" onPress={onManageSources} />
        </>
      );
    if (c.recoverInitialEditRead)
      return (
        <>
          <Text style={styles.text}>请完成验证后继续读取主帖</Text>
          <AppButton label="完成验证后继续" onPress={c.recoverInitialEditRead} disabled={editorObscured && c.busy} />
        </>
      );
    if (draft)
      return (
        <>
          <Text style={styles.error}>尚未完成草稿保存与切换，原草稿仍保留。</Text>
          <AppButton label="重试保存并恢复" onPress={() => c.retryDraft()} disabled={c.busy} />
        </>
      );
    const { session, source } = c;
    if (
      source &&
      session &&
      (session.restoreFailed ||
        session.logoutPending ||
        (session.identityTrust === 'unknown' && (session.currentUser || session.lastError || session.isVerifying)))
    ) {
      const label = session.restoreFailed ? '重试读取' : session.logoutPending ? '核对退出结果' : '核对账号';
      return (
        <>
          <Text style={styles.text}>{session.summaryLabel}</Text>
          <AppButton
            label={session.isVerifying && !session.restoreFailed ? '核对中' : label}
            disabled={checkingAccount}
            onPress={() => onCheckAccount(source)}
          />
        </>
      );
    }
    const loggedIn = session?.isLoggedIn;
    return (
      <>
        <Text style={styles.text}>{loggedIn ? '草稿暂时无法读取' : '登录后创建和恢复你的草稿'}</Text>
        <AppButton
          label={loggedIn ? '重试读取草稿' : '登录当前网站'}
          disabled={!loggedIn && checkingAccount}
          onPress={() => {
            if (loggedIn) c.retryDraft();
            else if (source) onOpenAccount(source);
          }}
        />
      </>
    );
  };
  function metadataButton(field: 'categoryId' | 'tags') {
    const tags = field === 'tags';
    const count = draft?.source === 'linuxdo' ? draft.tags.length : 0;
    const disabled = c.busy || !context || !allowed(field);
    const label = tags ? (count ? `标签 ${count}` : '选择标签') : category?.name || '选择版块';
    const loadingLabel = tags ? '正在加载标签规则' : '正在加载版块';
    const text = tags && !count && tagsHint ? '选择标签 · 必填' : label;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={rulesLoading ? loadingLabel : label}
        accessibilityHint={tags ? tagsHint : undefined}
        accessibilityState={{ disabled, busy: rulesLoading }}
        disabled={disabled}
        style={[
          yaohuo ? styles.settingsControl : styles.metadataControl,
          yaohuo && styles.yaohuoControl,
          disabled && styles.disabled
        ]}
        onPress={() => {
          if (allowed(field)) openPanel(tags ? 'tags' : 'categories');
        }}
      >
        <Text
          numberOfLines={1}
          style={[tags && !count ? styles.muted : styles.text, yaohuo && styles.settingsLabel, yaohuo && styles.flex]}
        >
          {rulesLoading ? (tags ? '加载标签…' : '加载版块…') : text}
        </Text>
        {rulesLoading ? (
          <ActivityIndicator size="small" color={theme.muted} />
        ) : (
          <ChevronDown size={14} color={theme.muted} />
        )}
      </Pressable>
    );
  }

  const metadataBar = draft ? (
    <View style={[styles.metadataBar, yaohuo && styles.yaohuoBar]}>
      {yaohuo && !metadataCollapsed && !c.editing ? metadataButton('categoryId') : null}
      {metadataCollapsed ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="查看标题与标签"
          accessibilityHint={draft.title || '查看标题、版块和标签'}
          hitSlop={TOUCH_HIT_SLOP}
          style={styles.metadataSummary}
          onPress={() => {
            if (!titleEditable) {
              setTitleMetadataExpanded(true);
              return;
            }
            setTitleEditing(true);
            requestAnimationFrame(() => titleRef.current?.focus());
          }}
        >
          <Text numberOfLines={1} style={[draft.title.trim() ? styles.text : styles.muted, styles.flex]}>
            {draft.title.trim() || '标题'}
          </Text>
          <ChevronDown size={14} color={theme.muted} />
        </Pressable>
      ) : null}
      {!c.editing || draft.source === 'nodeseek' || allowed('additionalReward') ? (
        <Pressable
          testID="composer-settings-trigger"
          accessibilityRole="button"
          accessibilityLabel="帖子设置"
          accessibilityHint={settingsSummary}
          accessibilityState={{ disabled: c.busy || !context, busy: rulesLoading }}
          disabled={c.busy || !context}
          hitSlop={TOUCH_HIT_SLOP}
          style={[
            styles.settingsControl,
            yaohuo && styles.yaohuoControl,
            metadataCollapsed && styles.settingsControlCompact,
            (c.busy || !context) && styles.disabled
          ]}
          onPress={() => openPanel('options')}
        >
          <Text numberOfLines={1} style={[styles.text, styles.settingsLabel, !metadataCollapsed && styles.flex]}>
            {rulesLoading ? '读取规则中' : settingsSummary}
          </Text>
          <ChevronRight size={16} color={theme.muted} />
        </Pressable>
      ) : null}
      <Pressable
        testID="composer-more-trigger"
        accessibilityRole="button"
        accessibilityLabel="附件与草稿"
        accessibilityState={{ disabled: c.busy }}
        disabled={c.busy}
        accessibilityHint="管理图片、附件和本机草稿"
        hitSlop={TOUCH_HIT_SLOP}
        style={[
          styles.settingsControl,
          yaohuo && styles.yaohuoControl,
          metadataCollapsed && styles.settingsControlCompact,
          c.busy && styles.disabled
        ]}
        onPress={() => openPanel('more')}
      >
        <View style={[styles.attachmentLabelRow, !metadataCollapsed && styles.flex]}>
          {yaohuo ? <Paperclip size={16} color={theme.muted} /> : null}
          <Text numberOfLines={1} style={[styles.text, styles.settingsLabel]}>
            {yaohuo ? '附件' : '附件与草稿'}
          </Text>
          {draft.attachments.length ? <Text style={styles.attachmentCount}>{draft.attachments.length}</Text> : null}
        </View>
        <ChevronRight size={16} color={theme.muted} />
      </Pressable>
    </View>
  ) : null;

  return (
    <NavigationBackdropProvider>
      <ComposerKeyboardHost
        testID="topic-keyboard-host"
        ref={keyboardHost}
        enabled={active && panel === null}
        trackImeInsets
        onImeInsets={onImeInsets}
        style={styles.root}
      >
        <Animated.View testID="create-topic-keyboard-viewport" style={[styles.root, keyboardStyle]}>
          {/* A Modal/picker owns a different window and can consume the Activity's final IME hide frame. */}
          {active && panel === null ? (
            <TopicComposerKeyboardObserver
              bottomInset={insets.bottom}
              publish={setKeyboard}
              pickerReady={pickerReady}
              onOpened={keyboardOpened}
            />
          ) : null}
          <SafeAreaView
            testID="create-topic-safe-area"
            style={[styles.root, { paddingTop: Math.max(insets.top, NativeStatusBar.currentHeight ?? 0) }]}
            edges={['bottom']}
            onLayout={onLayout}
          >
            <View style={styles.header}>
              <IconButton
                icon={ChevronLeft}
                iconSize={24}
                iconOnly
                ghost
                label="返回"
                onPress={onBack}
                disabled={c.busy}
              />
              {c.editing ? (
                <View style={[styles.siteButton, yaohuo && styles.yaohuoSite]}>{siteIdentity}</View>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="切换发帖网站"
                  accessibilityHint={
                    c.session?.currentUser?.username
                      ? `当前发布账号：${c.session.currentUser.username}`
                      : c.session?.statusLabel
                  }
                  accessibilityState={{ disabled: c.busy, expanded: panel === 'sites' }}
                  disabled={c.busy}
                  style={[styles.siteButton, yaohuo && styles.yaohuoSite]}
                  onPress={() => openPanel('sites')}
                >
                  {siteIdentity}
                </Pressable>
              )}
              {yaohuo ? (
                <AppButton
                  label={preview ? '编辑' : '预览'}
                  accessibilityLabel={preview ? '继续编辑' : '预览'}
                  variant="ghost"
                  style={actionTarget}
                  disabled={c.busy || c.traveling || attachmentBusy || !editorEnabled || editorObscured}
                  onPress={togglePreview}
                />
              ) : null}
              <AppButton
                backdrop={<NavigationGlass accent={!submitDisabled || c.busy} sampleBackdrop={false} />}
                minWidth={c.editing ? 84 : 68}
                label={c.editing ? '保存修改' : '发布'}
                style={actionTarget}
                loading={c.busy}
                variant="primary"
                disabled={submitDisabled}
                onPress={() => {
                  Keyboard.dismiss();
                  void c.submit();
                }}
              />
            </View>
            <View style={styles.flex} testID="composer-glass-content">
              {c.error && c.error !== publishNotice ? (
                <View style={[styles.banner, styles.spread]}>
                  <Text accessibilityRole="alert" style={[styles.error, styles.flex]}>
                    {c.error}
                  </Text>
                  {c.editing && !c.busy && !checkYaohuoEdit ? (
                    <AppButton compact label="核对原站最新内容" onPress={() => void reviewLatest()} />
                  ) : null}
                </View>
              ) : null}
              {c.receiptRecovery ? (
                <View style={styles.banner}>
                  <Text accessibilityRole="alert" style={styles.error}>
                    {c.receiptRecovery.message}
                  </Text>
                  <AppButton
                    label="重试保存本机记录"
                    variant="primary"
                    disabled={c.busy}
                    onPress={() => void c.receiptRecovery?.retry()}
                  />
                </View>
              ) : unresolved && !c.busy ? (
                <View style={styles.banner}>
                  <Text accessibilityRole="alert" style={styles.error}>
                    {checkMyTopics
                      ? publishNotice?.replace(/请先?到原站核对[^。]*。?$/, '请在「我的帖子」中核对。') ||
                        '请在「我的帖子」中核对发布结果。'
                      : checkYaohuoEdit
                        ? '上次保存结果尚未确认，请核对最新内容，避免重复追加悬赏。'
                        : c.editing
                          ? '上次保存结果尚未确认，请先到原站核对。'
                          : '上次发布结果尚未确认，请先到原站核对。'}
                  </Text>
                  <View style={styles.row}>
                    <AppButton
                      label={checkMyTopics ? '我的帖子' : checkYaohuoEdit ? '核对最新内容' : '到原站核对'}
                      variant={checkMyTopics || checkYaohuoEdit ? 'primary' : 'default'}
                      onPress={() => {
                        if (!c.source || !hasPanelAccess()) return;
                        if (checkMyTopics && c.attempt) return onOpenMyTopics(c.attempt.identityKey);
                        if (checkYaohuoEdit) return void reviewLatest();
                        onOpenOriginal(
                          draft?.edit
                            ? canonicalTopicUrl(draft.source, draft.edit.topicId)
                            : sourceCatalog[c.source].baseUrl
                        );
                      }}
                    />
                    {outcome ? (
                      <AppButton
                        label={outcome === 'posted' ? '已发布' : '原站已保存'}
                        onPress={() => void c.acknowledgeUnknown(outcome)}
                      />
                    ) : null}
                    {outcome ? (
                      <AppButton
                        label={outcome === 'saved' ? '已核对，未保存' : checkMyTopics ? '未发布' : '已核对，未发布'}
                        onPress={() => void c.acknowledgeUnknown()}
                      />
                    ) : null}
                  </View>
                </View>
              ) : null}
              {!draft ? (
                <View style={styles.center}>{renderDraftRecovery()}</View>
              ) : (
                <View style={styles.flex}>
                  <View
                    style={styles.flex}
                    pointerEvents={editorObscured ? 'none' : 'auto'}
                    accessibilityElementsHidden={editorObscured}
                    importantForAccessibility={editorObscured ? 'no-hide-descendants' : 'auto'}
                  >
                    {yaohuo ? metadataBar : null}
                    <ScrollView
                      overScrollMode="never"
                      style={[styles.metaViewport, metadataCollapsed && styles.metaCollapsed]}
                      accessibilityElementsHidden={metadataCollapsed}
                      importantForAccessibility={metadataCollapsed ? 'no-hide-descendants' : 'auto'}
                      contentContainerStyle={[styles.meta, draft.source === 'yaohuo' && styles.yaohuoMeta]}
                      keyboardShouldPersistTaps="handled"
                    >
                      {!c.session?.hasConfirmedAccount ? (
                        <View style={styles.row}>
                          <Text style={styles.error}>请确认登录状态后发布</Text>
                          <AppButton
                            label="检测登录"
                            disabled={checkingAccount}
                            onPress={panelAction(() => onCheckAccount(draft.source))}
                          />
                        </View>
                      ) : null}
                      {!yaohuo ? (
                        <ScrollView
                          overScrollMode="never"
                          horizontal
                          showsHorizontalScrollIndicator={false}
                          contentContainerStyle={styles.metadataRow}
                          keyboardShouldPersistTaps="handled"
                        >
                          {!c.editing || draft.source === 'linuxdo' ? metadataButton('categoryId') : null}
                          {draft.source === 'linuxdo' ? metadataButton('tags') : null}
                        </ScrollView>
                      ) : null}
                      {!c.editing &&
                      draft.source === 'nodeseek' &&
                      draft.categoryId === 'inside' &&
                      context?.source === 'nodeseek' ? (
                        <Text style={styles.muted}>内版发布费用：{context.insideFee} 鸡腿</Text>
                      ) : null}
                      <View style={yaohuo ? styles.yaohuoTitleRow : undefined}>
                        <TextInput
                          ref={titleRef}
                          accessibilityLabel="帖子标题"
                          placeholder={yaohuo && context?.titleMin ? `标题（至少 ${context.titleMin} 字）` : '标题'}
                          placeholderTextColor={theme.muted}
                          value={draft.title}
                          onChangeText={(title) => c.change((value) => ({ ...value, title }))}
                          onFocus={() => setTitleEditing(true)}
                          onBlur={() => setTitleEditing(false)}
                          editable={titleEditable}
                          multiline
                          style={[styles.title, draft.source === 'yaohuo' && styles.yaohuoTitle]}
                        />
                        {yaohuo && context?.titleMax && !preview ? (
                          <Text
                            style={[styles.titleCount, draft.title.trim().length > context.titleMax && styles.error]}
                          >
                            {draft.title.trim().length}/{context.titleMax}
                          </Text>
                        ) : null}
                      </View>
                      {c.errors.title ? <Text style={styles.error}>{c.errors.title}</Text> : null}
                      {[categoryError, rankError, tagsError].filter(Boolean).map((error) => (
                        <Text key={error} accessibilityLiveRegion="polite" style={styles.error}>
                          {error}
                        </Text>
                      ))}
                      {c.contextError ? (
                        <View style={styles.row}>
                          <Text style={styles.error}>{c.contextError}</Text>
                          {c.contextAccountAction === 'login' ? (
                            <AppButton label="去登录" disabled={c.busy} onPress={() => onOpenAccount(draft.source)} />
                          ) : c.contextAccountAction === 'verification' ? (
                            <AppButton
                              label="去验证"
                              disabled={c.busy}
                              onPress={() =>
                                onOpenAccount(draft.source, c.contextError, {
                                  kind: 'website',
                                  isCurrent: () => panelOwner.current.active && hasPanelAccess()
                                })
                              }
                            />
                          ) : null}
                          <AppButton
                            label="重试加载规则"
                            disabled={c.busy || c.contextLoading}
                            onPress={c.reloadContext}
                          />
                        </View>
                      ) : null}
                    </ScrollView>
                    {!yaohuo ? metadataBar : null}
                    {c.canRetrySave ? (
                      <View style={styles.saveLine}>
                        <Text accessibilityLiveRegion="polite" style={styles.error}>
                          {c.saveStatus}
                        </Text>
                        <AppButton
                          label="重试保存草稿"
                          compact
                          variant="ghost"
                          disabled={c.busy}
                          onPress={() => {
                            void c.flush().catch(() => undefined);
                          }}
                        />
                      </View>
                    ) : null}
                    {panel === null && insertionError ? (
                      <Text accessibilityRole="alert" style={styles.error}>
                        {insertionError}
                      </Text>
                    ) : null}
                    {c.errors.body || (draft.source === 'nodeseek' && c.errors.poll) ? (
                      <Text accessibilityLiveRegion="polite" style={styles.error}>
                        {c.errors.body || c.errors.poll}
                      </Text>
                    ) : null}
                    <View style={styles.editor}>
                      {unresolvedPanel ? (
                        <AppButton
                          variant="ghost"
                          label="上传结果待核对，查看记录"
                          onPress={() => void openPanel(unresolvedPanel)}
                        />
                      ) : null}
                      {!editorEnabled ? (
                        <View style={styles.center}>
                          <LoadingState compact text="准备正文中" />
                        </View>
                      ) : (
                        <StructuredReplyComposer
                          uploadProgress={c.attachmentProgress?.event}
                          onCancelUpload={c.cancelAttachmentUpload}
                          key={draft.id}
                          ref={c.editorRef}
                          presentation="embedded"
                          dismissPanels={titleEditing || panel !== null}
                          keepImageUploadWhileObscured={active && !editorObscured && (titleEditing || panel !== null)}
                          attachmentUploadActivity={{
                            busy: uploading || c.attachmentPhase === 'reviewing' || c.attachmentPhase === 'picking',
                            isInProgress: c.isAttachmentUploadInProgress
                          }}
                          mediaUploadBlockedReason={
                            context?.source === draft.source ? undefined : '请先加载当前站点的发帖设置'
                          }
                          footerActions={footerActions}
                          onTogglePreview={togglePreview}
                          onPanelChange={changeEditorPanel}
                          onReturnToEditor={returnToEditor}
                          actionBusy={c.busy || c.traveling}
                          visible={active && !editorObscured && panel === null}
                          content={c.replacementDocument?.draft.body ?? draft.body}
                          initialMode={c.replacementDocument?.draft.mode ?? draft.mode}
                          readOnly={bodyReadOnly}
                          preview={yaohuo && preview}
                          replacementDocument={c.replacementDocument}
                          focusSignal={bodyFocusSignal}
                          intent={
                            draft.edit
                              ? {
                                  kind: 'edit-topic',
                                  site: draft.source,
                                  topicId: draft.edit.topicId,
                                  draftId: draft.id
                                }
                              : { kind: 'create-topic', site: draft.source, draftId: draft.id }
                          }
                          pendingNodeSeekPolls={
                            c.replacementDocument?.draft.pendingNodeSeekPolls ?? draft.pendingNodeSeekPolls
                          }
                          nodeSeekMemberId={
                            draft.source === 'nodeseek' ? draft.identityKey.slice('nodeseek:'.length) : undefined
                          }
                          discourseEmojiUrls={c.emojiUrls}
                          onSnapshot={(snapshot) => c.acceptSnapshot(snapshot, draft.id)}
                          onDocumentReady={c.onDocumentReady}
                          onPendingBodyChange={(pending) => setPendingBodyDraft(pending ? draft.id : null)}
                          pickerRoute={routeFocus}
                          onUploadImage={(onPickerOpening) => c.pickAttachments('image', 'editor', onPickerOpening)}
                          onUploadVideo={
                            draft.source === 'yaohuo'
                              ? (onPickerOpening) => c.pickAttachments('video', 'editor', onPickerOpening)
                              : undefined
                          }
                          {...c.editorServices}
                          awaitKeyboardSettled={awaitKeyboardSettled}
                        />
                      )}
                    </View>
                  </View>
                  {editorObscured ? (
                    <View testID="draft-owner-overlay" style={[StyleSheet.absoluteFill, styles.root, styles.center]}>
                      {renderDraftRecovery()}
                    </View>
                  ) : null}
                </View>
              )}
            </View>
            <ModalSheetFrame
              keyboardHostRef={modalKeyboardHost}
              visible={
                Boolean(panel) && (!routeFocus || routeFocus.isFocused()) && (!editorObscured || panel === 'sites')
              }
              backdropLabel="收起发帖面板"
              onRequestClose={panelAction(() => presentPanel(null))}
            >
              <ModalSheetHeader
                title={panel ? panelTitle[panel] : ''}
                subtitle={panel === 'more' && draft ? `${c.saveStatus} · ${draft.body.length} 字符` : undefined}
                closeLabel="关闭发帖选项"
                onClose={panelAction(() => presentPanel(null))}
              />
              {c.error ? (
                <Text accessibilityRole="alert" style={styles.error}>
                  {c.error}
                </Text>
              ) : null}
              {panel === 'categories' || panel === 'tags' ? (
                <TopicSelectionPanel
                  mode={panel}
                  controller={c}
                  query={panel === 'categories' ? categoryQuery : tagQuery}
                  onQueryChange={panelAction(panel === 'categories' ? setCategoryQuery : setTagQuery)}
                  error={panel === 'categories' ? categoryError : tagsError}
                  hint={panel === 'tags' ? tagsHint : undefined}
                  tagSearch={tagSearch}
                  onChangeDraft={changePanelDraft}
                  onChangeCategory={panelAction(c.changeCategory)}
                  onRetryTags={panelAction(tagSearch.retry)}
                  onSelectCategory={() => openPanel('categories')}
                  onClose={panelAction(() => presentPanel(null))}
                />
              ) : (
                <ScrollView
                  overScrollMode="never"
                  key={panel}
                  keyboardShouldPersistTaps="handled"
                  contentContainerStyle={styles.sheetBody}
                >
                  {insertionError ? (
                    <Text accessibilityRole="alert" style={styles.error}>
                      {insertionError}
                    </Text>
                  ) : null}
                  {panel === 'latest' && c.editContext ? (
                    <View style={styles.section}>
                      {unresolved && c.attempt?.additionalReward ? (
                        <Text accessibilityRole="alert" style={styles.error}>
                          上次申请追加 {c.attempt.additionalReward}{' '}
                          妖晶。原帖内容无法证明加款结果，请在原站核对，勿重复提交。
                        </Text>
                      ) : null}
                      <Text selectable style={styles.heading}>
                        {c.editContext.original.title}
                      </Text>
                      <Text selectable style={styles.text}>
                        {c.editContext.original.body}
                      </Text>
                      <Text selectable style={styles.muted}>
                        版块：{c.editContext.original.categoryId} · 标签：
                        {c.editContext.original.tags?.map((tag) => tag.name).join('、') || '无'} · 阅读权限：
                        {c.editContext.original.rank ?? '无'}
                      </Text>
                      <AppButton
                        label="保留本机修改继续"
                        disabled={unresolved || c.busy}
                        onPress={() => {
                          void rebaseAndClose();
                        }}
                      />
                    </View>
                  ) : null}
                  {panel === 'options' && c.editing && draft?.source === 'yaohuo' && allowed('additionalReward') ? (
                    <Field
                      label="追加悬赏妖晶（选填）"
                      numeric
                      disabled={c.busy}
                      value={draft.additionalReward || ''}
                      error={c.errors.additionalReward}
                      onChange={(additionalReward) => changePanelDraft((value) => ({ ...value, additionalReward }))}
                    />
                  ) : null}
                  {panel === 'sites'
                    ? topicCreationSources.map((site) => (
                        <Pressable
                          key={site}
                          accessibilityRole="button"
                          accessibilityLabel={`选择 ${sourceCatalog[site].label}`}
                          accessibilityState={{ selected: site === c.source, disabled: c.busy }}
                          disabled={c.busy}
                          style={[styles.option, styles.optionRow, site === c.source && styles.selected]}
                          onPress={panelAction(() => {
                            presentPanel(null);
                            void c.switchSource(site);
                          })}
                        >
                          <View style={styles.optionText}>
                            <Text style={[styles.text, site === c.source && styles.selectedText]}>
                              {sourceCatalog[site].label}
                              {c.draftSites[site] ? ' · 有草稿' : ''}
                            </Text>
                            <Text style={styles.muted}>
                              {!enabledSources.includes(site)
                                ? '已停用'
                                : sessions[site].currentUser?.username || sessions[site].statusLabel}
                            </Text>
                          </View>
                          <View style={styles.choiceIndicator}>
                            {site === c.source ? <Check size={20} color={theme.primary} /> : null}
                          </View>
                        </Pressable>
                      ))
                    : null}
                  {panel === 'more' && draft ? (
                    <>
                      {hasFilePanel ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={mediaLabel}
                          disabled={c.busy}
                          style={[styles.option, styles.optionRow]}
                          onPress={() => openPanel('attachments')}
                        >
                          <Paperclip size={20} color={theme.ink} />
                          <Text style={styles.text}>{mediaLabel}</Text>
                        </Pressable>
                      ) : null}
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={imageHistoryLabel}
                        accessibilityState={{ disabled: c.busy }}
                        disabled={c.busy}
                        style={[styles.option, styles.optionRow]}
                        onPress={() => openPanel('images')}
                      >
                        <ImagePlus size={20} color={theme.ink} />
                        <Text style={styles.text}>
                          {imageHistoryLabel}
                          {imageAttachments.length ? ` · ${imageAttachments.length}` : ''}
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="丢弃草稿"
                        accessibilityState={{ disabled: c.busy || attachmentBusy }}
                        disabled={c.busy || attachmentBusy}
                        style={[styles.option, styles.optionRow]}
                        onPress={panelAction(() => {
                          presentPanel(null);
                          void c.discard();
                        })}
                      >
                        <Trash2 size={20} color={theme.danger} />
                        <Text style={[styles.text, { color: theme.danger }]}>丢弃当前草稿</Text>
                      </Pressable>
                    </>
                  ) : null}
                  {panel === 'options' && draft?.source === 'nodeseek' && context?.source === 'nodeseek' ? (
                    <>
                      <Text style={[styles.label, styles.sectionLabel]}>阅读权限</Text>
                      {rankError ? <Text style={styles.error}>{rankError}</Text> : null}
                      {context.ranks.map((rank) => (
                        <Pressable
                          key={rank}
                          accessibilityRole="radio"
                          accessibilityLabel={rankLabel(rank)}
                          accessibilityState={{ checked: draft.rank === rank, disabled: c.busy }}
                          disabled={c.busy}
                          style={[styles.option, styles.optionRow, draft.rank === rank && styles.selected]}
                          onPress={() =>
                            changePanelDraft((value) => (value.source === 'nodeseek' ? { ...value, rank } : value))
                          }
                        >
                          <Text style={[styles.text, styles.flex, draft.rank === rank && styles.selectedText]}>
                            {rankLabel(rank)}
                          </Text>
                          <View style={styles.choiceIndicator}>
                            {draft.rank === rank ? (
                              <CircleCheck size={20} color={theme.primary} />
                            ) : (
                              <Circle size={20} color={theme.muted} />
                            )}
                          </View>
                        </Pressable>
                      ))}
                      {!c.editing && draft.categoryId === 'inside' ? (
                        <Text style={styles.muted}>发布到内版将收取 {context.insideFee} 鸡腿</Text>
                      ) : null}
                    </>
                  ) : null}
                  {!c.editing && panel === 'options' && draft?.source === 'linuxdo' && context?.source === 'linuxdo' ? (
                    <>
                      <View style={styles.switchRow}>
                        <Text style={[styles.text, styles.flex]}>问答／帖子投票主题</Text>
                        <Switch
                          accessibilityLabel="问答／帖子投票主题"
                          disabled={c.busy || !context.postVotingEnabled || category?.onlyPostVoting}
                          value={draft.postVoting}

                          onValueChange={(postVoting) =>
                            changePanelDraft((value) => (value.source === 'linuxdo' ? { ...value, postVoting } : value))
                          }
                        />
                      </View>
                      {category?.onlyPostVoting ? <Text style={styles.muted}>此版块要求使用问答主题</Text> : null}
                      {!context.postVotingEnabled ? <Text style={styles.muted}>当前站点未开放问答主题</Text> : null}
                      {category?.template && draft.body !== category.template ? (
                        <AppButton
                          label="插入版块模板"
                          disabled={c.busy || preview}
                          onPress={() => void insertAndClose(category.template!)}
                        />
                      ) : null}
                    </>
                  ) : null}
                  {!c.editing && panel === 'options' && draft?.source === 'yaohuo' && context?.source === 'yaohuo' ? (
                    <YaohuoTopicOptions
                      draft={draft}
                      kinds={context.kinds}
                      busy={c.busy}
                      errors={c.errors}
                      attachmentBusy={attachmentBusy}
                      changeDraft={changePanelDraft}
                      openAttachments={panelAction(() => presentPanel('attachments'))}
                    />
                  ) : null}
                  {(panel === 'attachments' || panel === 'images') && draft ? (
                    <TopicAttachmentPanel
                      controller={c}
                      draft={draft}
                      panel={panel}
                      preview={preview}
                      bodyEditable={allowed('body')}
                      imageAttachments={imageAttachments}
                      fileAttachments={fileAttachments}
                      imageHistoryLabel={imageHistoryLabel}
                      mediaTitle={mediaTitle}
                      openPanel={openPanel}
                      pickAttachment={pickPanelAttachment}
                      insertMarkup={insertAndClose}
                      panelAction={panelAction}
                      descriptionFileUri={descriptionFileUri}
                      setDescriptionFileUri={setDescriptionFileUri}
                    />
                  ) : null}
                </ScrollView>
              )}
            </ModalSheetFrame>
          </SafeAreaView>
        </Animated.View>
      </ComposerKeyboardHost>
    </NavigationBackdropProvider>
  );
}

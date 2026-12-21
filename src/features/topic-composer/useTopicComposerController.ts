import { useTopicAttachmentUploadController, type UploadReceipt } from './useTopicAttachmentUploadController';
import { useUntouchedTopicEditRebase } from './useUntouchedTopicEditRebase';
import { loadTopicCreationRules, searchLinuxDoTopicTags } from '@/sources/topicPublishing';
import {
  topicSubmissionConfirmations,
  linuxDoSubmissionTagIssue,
  submitTopicDraft,
  readReconciledAttempt
} from './topicSubmission';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { AppDialog, useDialogSignal } from '@/ui/controls/appDialog';
import { focusManager, useQueryClient } from '@tanstack/react-query';
import { linuxDoComposerServices } from '@/ui/composer/linuxDoComposerServices';
import { forumQueryKeys, linuxDoPollCapabilitiesQuery } from '@/platform/query/serverState';
import { invalidateTopicLists } from '@/platform/query/topicViews';
import { YaohuoEditPasswordRequired } from '@/domain/forum/yaohuoTopicManagement';
import type { Topic } from '@/domain/forum/models';
import {
  applyTopicCategory,
  applyTopicEditReceipt,
  topicSubmissionWithReceipt,
  emptyTopicDraft,
  validateTopicDraft,
  type CreateTopicResult,
  type TopicEditContext,
  type TopicEditResult,
  type TopicCreationSource,
  type TopicDraft,
  type TopicDraftAttachment,
  type TopicSubmissionAttempt,
  hasTopicEditChanges,
  topicDraftTarget,
  topicEditChanges,
  validateTopicEdit,
  type TopicComposerIntent
} from '@/domain/forum/topicComposer';
import { firstNodeSeekStardustIssue, sameDraftItems, type ComposerSnapshot } from '@/domain/forum/structuredComposer';
import { ComposerNotReadyError } from '@/ui/composer/composerDocumentLifecycle';
import { accountSessionIdentityKey } from '@/domain/session/siteSessionState';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { errorMessage } from '@/platform/network/errors';
import {
  RequestCanceledError,
  withRequestBeforeSend,
  type Fetcher,
  type RequestDispatchState
} from '@/platform/network/request';
import {
  acknowledgeTopicSubmissionAttempt,
  discardTopicDraft,
  loadTopicDraft,
  readLastTopicCreationSource,
  readTopicSubmissionAttempt,
  saveLastTopicCreationSource,
  settleTopicSubmissionAttempt
} from '@/platform/persistence/topicDrafts';
import {
  removeSubmittedTopicDraftAttachments,
  removeTopicDraftAttachmentFile
} from '@/platform/media/topicDraftAttachments';
import {
  loadYaohuoEmoji,
  fetchLinuxDoTemplates,
  recordLinuxDoTemplateUse,
  loadLinuxDoEditorPollRules,
  resolveLinuxDoUpload
} from '@/sources/composerGateway';

import type { LinuxDoPollCapabilities } from '@/domain/forum/linuxDoPoll';

import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { classifyForumSessionResponse } from '@/sources/sessionFailure';
import type { StructuredReplyComposerHandle } from '@/ui/composer/StructuredReplyComposer';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import type { TopicComposerRouteRuntimeValue } from './TopicComposerRouteRuntime';
import { TopicDraftConflictError, useTopicDraftPersistence } from './useTopicDraftPersistence';
import { useTopicComposerOperation } from './useTopicComposerOperation';
import { useTopicDraftHydration } from './useTopicDraftHydration';
import { useTopicDraftContext } from './useTopicDraftContext';
import {
  applyTopicDraftSnapshot,
  isAcceptedCreation,
  sameTopicSubmission,
  isCompletedSubmission,
  isUnresolvedSubmission,
  savedThisRevision,
  draftDisposition
} from '@/domain/forum/topicDraftState';

const SOURCES: TopicCreationSource[] = ['nodeseek', 'linuxdo', 'yaohuo'];
const NO_ERRORS: Record<string, string> = {};
const PARTIAL_SAVE_MESSAGE = '部分修改已保存，请核对剩余修改后继续';
const REVIEW_SUBMISSION_MESSAGE = '请先核对上次保存结果';

type EditorSubmission =
  | { kind: 'recorded'; receipt: TopicSubmissionAttempt | null }
  | Extract<Awaited<ReturnType<typeof submitTopicDraft>>, { kind: 'receipt-error' }>;

export function useTopicComposerController({
  runtime,
  intent,
  active,
  isRouteFocused,
  onPosted,
  closeEditor,
  refreshSavedTopic
}: {
  runtime: TopicComposerRouteRuntimeValue;
  intent: TopicComposerIntent;
  active: boolean;
  isRouteFocused: () => boolean;
  onPosted: (topic: Topic) => void;
  closeEditor: () => void;
  refreshSavedTopic: (ticket: WritableSessionTicket, topicId: string) => void;
}) {
  const queryClient = useQueryClient();
  const initialSource = intent.kind === 'edit' ? intent.source : intent.initialSource;
  const editTopicId = intent.kind === 'edit' ? intent.topicId : undefined;
  const target = editTopicId ? `edit:${editTopicId}` : 'create';
  const targetRef = useCommittedRef(target);
  const runtimeRef = useCommittedRef(runtime);
  const appFocused = useSyncExternalStore(focusManager.subscribe, () => focusManager.isFocused());
  const pageFocused = active && appFocused;
  const editorRef = useRef<StructuredReplyComposerHandle>(null);
  const [source, setSource] = useState<TopicCreationSource | null>(initialSource || null);
  const sourceRef = useCommittedRef(source);
  const [draft, setDraft] = useState<TopicDraft | null>(null);
  const draftRef = useRef<TopicDraft | null>(null);
  const completedSubmission = useRef<TopicSubmissionAttempt | null>(null);
  const bodyIssue = useRef<{
    draftId: string;
    body: string;
    polls: TopicDraft['pendingNodeSeekPolls'];
    message: string;
  } | null>(null);

  const mounted = useRef(true);
  const [error, setError] = useState('');

  const [errors, setErrors] = useState(NO_ERRORS);

  const [submission, setSubmission] = useState<EditorSubmission>({ kind: 'recorded', receipt: null });
  const attempt = submission.receipt;
  const pendingReceipt = submission.kind === 'receipt-error' ? submission : undefined;
  const attemptRef = useRef<TopicSubmissionAttempt | null>(null);
  const [draftSites, setDraftSites] = useState<Partial<Record<TopicCreationSource, boolean>>>({});
  const markDraftSite = useCallback((site: TopicCreationSource, saved: boolean) => {
    setDraftSites((previous) => (previous[site] === saved ? previous : { ...previous, [site]: saved }));
  }, []);

  const installSubmission = useCallback((value: EditorSubmission) => {
    attemptRef.current = value.receipt;
    if (mounted.current) setSubmission(value);
  }, []);
  const installAttempt = useCallback(
    (receipt: TopicSubmissionAttempt | null) => installSubmission({ kind: 'recorded', receipt }),
    [installSubmission]
  );
  // A late receipt may still update a mounted draft while its route is in the background.
  const isMountedDraft = useCallback(
    (owner: TopicDraft | TopicSubmissionAttempt) => {
      const id = 'draftId' in owner ? owner.draftId : owner.id;
      return (
        mounted.current &&
        draftRef.current?.id === id &&
        accountSessionIdentityKey(runtimeRef.current.sessions[owner.source]) === owner.identityKey
      );
    },
    [runtimeRef]
  );
  const showReconciledAttempt = useCallback(
    (receipt: TopicSubmissionAttempt) => {
      if (!isMountedDraft(receipt)) return;
      const completed = isCompletedSubmission(receipt.status);
      if (completed) completedSubmission.current = receipt;
      installAttempt(receipt);
      setError(completed ? '' : receipt.result?.message || (receipt.status === 'partial' ? PARTIAL_SAVE_MESSAGE : ''));
    },
    [installAttempt, isMountedDraft]
  );
  const {
    busy,
    traveling,
    isIdle: operationIdle,
    isSubmitting: operationSubmitting,
    canChangeDraft,
    begin: beginOperation,
    travelAfterUploads,
    release: releaseOperation
  } = useTopicComposerOperation(mounted);
  const {
    saveStatus,
    persist,
    savedRevision,
    flush: flushDraft,
    edited: markDraftEdited,
    restored: restoreDraftPersistence,
    restorationFailed: reportDraftRestorationFailure,
    conflict: reportDraftConflict,
    retire: retireDraft,
    reset: resetDraftPersistence
  } = useTopicDraftPersistence({
    getDraft: () => draftRef.current,
    isMounted: () => mounted.current,
    completedSubmissionId: (value) => {
      const receipt = completedSubmission.current;
      return receipt && draftDisposition(value, receipt) === 'continue' ? receipt.id : undefined;
    },
    onSaved: (site) => markDraftSite(site, true)
  });

  const session = source ? runtime.sessions[source] : null;
  const identityKey = session ? accountSessionIdentityKey(session) : '';
  const enabled = Boolean(source && runtime.enabledSources.includes(source));
  const sessionEpoch = source ? runtime.sessionEpochs[source] : 0;
  // Picking an attachment can pause the app without leaving its editor. A publish or discard must stay in the foreground.
  const editorScope = JSON.stringify([source, identityKey, target, sessionEpoch, enabled]);
  const editorVisit = useScopedVisit(active ? editorScope : null);
  const actionVisit = useScopedVisit(
    pageFocused && runtime.appActive ? JSON.stringify([editorVisit.scope, draft?.id]) : null
  );
  const ownsFocus = useCallback(
    () => actionVisit.isCurrent() && focusManager.isFocused() && isRouteFocused(),
    [actionVisit, isRouteFocused]
  );
  const confirmationSignal = useDialogSignal(actionVisit.scope === null ? null : actionVisit);
  const confirmOnCurrentRoute = useCallback(
    async (
      title: string,
      message: string,
      label = '确定',
      cancelLabel = '取消',
      style: 'default' | 'destructive' = 'default'
    ) => {
      const signal = confirmationSignal();
      if (!signal || !ownsFocus()) return false;
      const confirmed = await AppDialog.ask(title, message, { text: label, style }, { signal, cancelLabel });
      return confirmed && ownsFocus();
    },
    [confirmationSignal, ownsFocus]
  );
  useEffect(() => {
    if (
      !pendingReceipt &&
      draft?.edit &&
      savedThisRevision(draft, attempt) &&
      pageFocused &&
      enabled &&
      draft.identityKey === identityKey
    )
      closeEditor();
  }, [attempt, pendingReceipt, draft, pageFocused, enabled, identityKey, closeEditor]);

  const readEditContext = useCallback(
    async (
      site: TopicCreationSource,
      ownerKey: string,
      topicId: string,
      signal?: AbortSignal,
      verifiedEpoch?: number
    ) => {
      const owner = runtimeRef.current;
      // The verification page can authorize one foreground read while writes remain blocked.
      const ticket = verifiedEpoch === undefined ? await owner.ensureWritableSession(site) : undefined;
      const canRead = () => {
        const current = runtimeRef.current;
        if (signal?.aborted || accountSessionIdentityKey(current.sessions[site]) !== ownerKey) return false;
        if (ticket) return current.isWritableSessionTicketCurrent(ticket);
        const plan = current.getReadPlan(site, 'topic-edit-context');
        return current.sessionEpochs[site] === verifiedEpoch && plan.state === 'ready' && plan.lane === 'authenticated';
      };
      await owner.ensureNetworkProxyReady();
      if (!canRead()) throw new Error('站点或账号已变化，请重新进入');
      const value = await owner.getTopicEditContext({
        source: site,
        identityKey: ownerKey,
        topicId,
        signal,
        userAgent: owner.getUserAgent(site)
      });
      if (!canRead()) throw new Error('编辑读取已失效');
      return value;
    },
    [runtimeRef]
  );

  const installDraft = useCallback((value: TopicDraft | null) => {
    draftRef.current = value;
    if (mounted.current) setDraft(value);
  }, []);
  const revise = useCallback(
    (draft: TopicDraft) => {
      const next = { ...draft, revision: draft.revision + 1, updatedAt: Date.now() };
      installDraft(next);
      return next;
    },
    [installDraft]
  );
  const change = useCallback(
    (update: (current: TopicDraft) => TopicDraft): void | false => {
      const current = draftRef.current;
      // Read the latest revision, but only within the draft that issued this callback.
      if (
        !current ||
        current.id !== draft?.id ||
        !editorVisit.isCurrent() ||
        !isMountedDraft(current) ||
        !canChangeDraft()
      )
        return false;
      const next = update(current);
      if (next === current) return;
      revise(next);
      markDraftEdited();
      setErrors(NO_ERRORS);
    },
    [canChangeDraft, draft?.id, editorVisit, isMountedDraft, revise, markDraftEdited]
  );

  const acceptSnapshot = useCallback(
    (snapshot: ComposerSnapshot, draftId?: string) => {
      const current = draftRef.current;
      if (!current || (draftId && current.id !== draftId)) return;
      const update = applyTopicDraftSnapshot(
        current,
        snapshot,
        savedRevision(current.id) !== null,
        completedSubmission.current
      );
      const body = update?.draft ?? current;
      const issue = snapshot.validationIssues[0];
      bodyIssue.current = issue
        ? { draftId: body.id, body: body.body, polls: body.pendingNodeSeekPolls, message: issue.message }
        : null;
      if (!update) return;
      installDraft(body);
      if (body.revision !== current.revision) markDraftEdited();
      if (update.changedBody)
        setErrors((previous) => {
          if (previous === NO_ERRORS) return previous;
          const next = { ...previous };
          delete next.body;
          delete next.poll;
          return Object.keys(next).length ? next : NO_ERRORS;
        });
    },
    [installDraft, markDraftEdited, savedRevision]
  );

  const flush = useCallback(
    (purpose?: 'travel' | 'discard') => {
      const editor = editorRef.current;
      if (!editor) return flushDraft();
      return flushDraft(async (draft) => {
        let snapshot: ComposerSnapshot;
        try {
          snapshot = await editor.requestSnapshot('draft');
        } catch (cause) {
          if (!purpose || !(cause instanceof ComposerNotReadyError) || draftRef.current?.id !== draft.id) throw cause;
          if (purpose === 'discard') return;
          try {
            // INIT can accept input before READY. A close request publishes through onSnapshot.
            await editor.requestCloseSnapshot(new AbortController().signal);
          } catch (closeError) {
            if (
              draftRef.current?.id !== draft.id ||
              !(await confirmOnCurrentRoute(
                '无法确认最新正文',
                '继续将使用已确认的本机草稿，编辑器内最后的输入可能尚未保存。',
                '使用已确认草稿继续',
                '留在编辑器'
              ))
            )
              throw closeError;
          }
          return;
        }
        acceptSnapshot(snapshot, draft.id);
      });
    },
    [acceptSnapshot, confirmOnCurrentRoute, flushDraft]
  );

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (initialSource) return;
    let alive = true;
    void readLastTopicCreationSource()
      .catch(() => null)
      .then((previous) => {
        if (!alive) return;
        const available = runtimeRef.current.enabledSources;
        setSource(
          previous && available.includes(previous)
            ? previous
            : SOURCES.find((site) => available.includes(site)) || 'nodeseek'
        );
      });
    return () => {
      alive = false;
    };
  }, [initialSource, runtimeRef]);

  useEffect(() => {
    let alive = true;
    void Promise.all(
      SOURCES.map(async (site) => {
        const key = accountSessionIdentityKey(runtime.sessions[site]);
        return [site, !key.endsWith(':anonymous') && Boolean(await loadTopicDraft(site, key))] as const;
      })
    )
      .then((rows) => {
        if (alive)
          setDraftSites((previous) =>
            rows.every(([site, saved]) => previous[site] === saved) ? previous : Object.fromEntries(rows)
          );
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [runtime.sessions]);

  useEffect(() => {
    const listener = AppState.addEventListener('change', (state) => {
      const value = draftRef.current;
      // Pickers pause the WebView. Its queued autosnapshot resumes with it; requesting
      // another snapshot on native foreground can time out before the renderer wakes.
      if (state !== 'active' && value) void persist(value).catch(() => undefined);
    });
    return () => listener.remove();
  }, [persist]);

  const ownsVisibleDraft = useCallback(
    (value: TopicDraft) =>
      sourceRef.current === value.source && targetRef.current === topicDraftTarget(value) && isMountedDraft(value),
    [isMountedDraft, sourceRef, targetRef]
  );
  const isLocalOwner = useCallback(
    (value: TopicDraft, ticket?: WritableSessionTicket) => {
      const currentRuntime = runtimeRef.current;
      return (
        ownsVisibleDraft(value) &&
        editorVisit.isCurrent() &&
        isRouteFocused() &&
        draftRef.current?.identityKey === value.identityKey &&
        currentRuntime.enabledSources.includes(value.source) &&
        (!ticket ||
          (ticket.source === value.source &&
            ticket.identityKey === value.identityKey &&
            ticket.sessionEpoch === sessionEpoch &&
            currentRuntime.isWritableSessionTicketCurrent(ticket)))
      );
    },
    [editorVisit, isRouteFocused, ownsVisibleDraft, runtimeRef, sessionEpoch]
  );
  const assertOwner = useCallback(
    (value: TopicDraft, ticket?: WritableSessionTicket) => {
      if (!isLocalOwner(value, ticket) || !focusManager.isFocused()) {
        throw new Error('站点或账号已变化，请重新确认后重试');
      }
    },
    [isLocalOwner]
  );
  const requestAccess = useCallback(
    async (value: TopicDraft, dispatchState?: RequestDispatchState) => {
      const owner = runtimeRef.current;
      const ticket = await owner.ensureWritableSession(value.source);
      assertOwner(value, ticket);
      await owner.ensureNetworkProxyReady();
      assertOwner(value, ticket);
      let reported = false;
      const accountFetcher: Fetcher = async (input, init) => {
        const response = await owner.fetcher(input, init);
        const reason =
          !reported && (await classifyForumSessionResponse(value.source, input, response, init?.signal ?? undefined));
        // An already dispatched request belongs to the session even after the editor loses focus.
        if (
          reason &&
          reason !== 'verification-required' &&
          !reported &&
          !init?.signal?.aborted &&
          runtimeRef.current.isWritableSessionTicketCurrent(ticket)
        ) {
          reported = true;
          if (reason === 'http-401') runtimeRef.current.onSessionExpired(ticket.source, ticket.sessionEpoch);
          else runtimeRef.current.requestAccountRecheck(ticket.source, ticket.sessionEpoch);
        }
        return response;
      };
      const fetcher: Fetcher = (input, init) =>
        withRequestBeforeSend(
          accountFetcher,
          () => assertOwner(value, ticket),
          init?.method && !['GET', 'HEAD', 'OPTIONS'].includes(init.method.toUpperCase()) ? dispatchState : undefined
        )(input, init);
      return { ticket, fetcher, accountFetcher, userAgent: owner.getUserAgent(value.source) };
    },
    [assertOwner, runtimeRef]
  );

  const readWithVerification = useCallback(
    async <T>(value: TopicDraft, signal: AbortSignal, key: readonly unknown[], read: () => Promise<T>): Promise<T> => {
      const epoch = runtimeRef.current.sessionEpochs[value.source];
      let settled = false;
      const isCurrent = () => {
        try {
          assertOwner(value);
          return !settled && !signal.aborted && runtimeRef.current.sessionEpochs[value.source] === epoch;
        } catch {
          return false;
        }
      };
      let challenge: unknown;
      try {
        return await read();
      } catch (cause) {
        if (
          !isCurrent() ||
          value.source !== 'linuxdo' ||
          sourceErrorFromUnknown('linuxdo', cause).kind !== 'verification-required'
        )
          throw cause;
        challenge = cause;
      }
      return new Promise<T>((resolve, reject) => {
        const finish = (result: { value: T } | { error: unknown }) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', cancel);
          if ('value' in result) resolve(result.value);
          else reject(result.error);
        };
        const cancel = () => finish({ error: new Error('验证已取消，草稿已保留，请重试读取') });
        const recovery: ReadRecovery = {
          queryKey: ['create-topic', value.identityKey, value.id, epoch, ...key],
          isCurrent,
          cancel,
          resume: async () => {
            if (!isCurrent()) {
              cancel();
              return 'stale';
            }
            try {
              const result = await read();
              if (!isCurrent()) {
                cancel();
                return 'stale';
              }
              finish({ value: result });
              return 'completed';
            } catch (cause) {
              if (!isCurrent()) {
                cancel();
                return 'stale';
              }
              if (sourceErrorFromUnknown('linuxdo', cause).kind === 'verification-required')
                return 'verification-required';
              finish({ error: cause });
              throw cause;
            }
          }
        };
        signal.addEventListener('abort', cancel, { once: true });
        void Promise.resolve(runtimeRef.current.openAccount('linuxdo', errorMessage(challenge), recovery)).then(
          (accepted) => {
            if (!accepted) cancel();
          },
          (error: unknown) => finish({ error })
        );
      });
    },
    [assertOwner, runtimeRef]
  );
  const {
    remoteLift,
    currentRemoteLift,
    validateRemoteLift,
    stageRemoteLift,
    cancelRemoteLift,
    retainBaseline,
    hasBaseline,
    reconcileRules
  } = useUntouchedTopicEditRebase({
    isMounted: () => mounted.current,
    ownsFocus,
    epoch: (source) => runtimeRef.current.sessionEpochs[source],
    ownsDraft: (value) => isLocalOwner(value) && focusManager.isFocused(),
    getDraft: () => draftRef.current,
    installAttempt,
    installRebasedDraft: (value, stored) => {
      installDraft(value);
      restoreDraftPersistence(value, stored, 'remote');
    },
    showReconciledAttempt,
    onStorageConflict: reportDraftConflict,
    onRestoredEdit: (editing) => installRestoredEdit(editing),
    onRestorationFailure: reportDraftRestorationFailure,
    setError
  });
  const {
    loading,
    retry: retryDraft,
    resumeVerifiedEdit,
    editPasswordPage,
    recoverInitialEditRead
  } = useTopicDraftHydration({
    scope: { source, identityKey, target, editTopicId },
    sessionEpoch,
    getDraft: () => draftRef.current,
    waitForPendingUpload: () => pendingUpload(),
    flush: () => flush('travel'),
    persist,
    readEditContext,
    captureEditVerification: ({ source, identityKey, target, sessionEpoch }) => {
      return {
        isCurrent: () =>
          ownsFocus() &&
          focusManager.isFocused() &&
          runtimeRef.current.enabledSources.includes(source) &&
          targetRef.current === target &&
          runtimeRef.current.sessionEpochs[source] === sessionEpoch &&
          accountSessionIdentityKey(runtimeRef.current.sessions[source]) === identityKey,
        open: (message, recovery) => runtimeRef.current.openAccount(source, message, recovery)
      };
    },
    reportVerificationError: (cause) => setError(errorMessage(cause)),
    started: () => {
      retainBaseline(null);
      cancelRemoteLift();
      setError('');
      resetDraftContext();
      setErrors(NO_ERRORS);
    },
    restored: (result) => {
      if (!result) {
        retainBaseline(null);
        cancelRemoteLift();
        installDraft(null);
        installAttempt(null);
        return;
      }
      const previous = draftRef.current;
      if (result.editing && result.bodySource === 'remote' && result.stored && previous?.id === result.draft.id) {
        retainBaseline(result.untouchedEditBaseline);
        void stageRemoteLift({
          previous,
          draft: result.draft,
          stored: result.stored,
          origin: { kind: 'hydration', editing: result.editing }
        });
      } else {
        retainBaseline(result.bodySource === 'local' ? result.untouchedEditBaseline : null);
        cancelRemoteLift();
        restoreDraftPersistence(result.draft, result.stored, result.bodySource);
        installDraft(result.draft);
        if (result.editing) installRestoredEdit(result.editing, result.verifiedNow ? result.draft.id : undefined);
      }
      installAttempt(result.attempt);
      if (result.attempt?.status === 'partial' && result.attempt.draftId === result.draft.id)
        setError(result.attempt.result?.message || PARTIAL_SAVE_MESSAGE);
    },
    failed: (cause) => {
      setError(errorMessage(cause));
      reportDraftRestorationFailure(cause);
    }
  });
  const {
    context,
    editContext,
    contextLoading,
    failure: contextFailure,
    editPasswordPage: contextPasswordPage,
    dismissEditPassword,
    emojiUrls,
    reload: reloadContext,
    reset: resetDraftContext,
    installRestoredEdit,
    reviewedEdit: reviewEditContext,
    beginCategory: beginCategoryChange,
    ownsCategory: ownsCategoryChange
  } = useTopicDraftContext({
    source,
    identityKey,
    target,
    draft,
    sessionEpoch,
    canRead:
      !loading &&
      pageFocused &&
      enabled &&
      Boolean(session?.hasConfirmedAccount) &&
      remoteLift?.request.origin.kind !== 'hydration',
    getDraft: () => draftRef.current,
    readRules: async (value, signal) => {
      const read = async () => {
        const access = await requestAccess(value);
        const options = { ...access, signal };
        const pollKey = forumQueryKeys.linuxDoPollCapabilities(access.ticket.identityKey, access.ticket.sessionEpoch);
        const started = Date.now();
        const rememberPollRules = (pollCapabilities: LinuxDoPollCapabilities) => {
          if ((queryClient.getQueryState(pollKey)?.dataUpdatedAt ?? 0) <= started)
            queryClient.setQueryData(pollKey, pollCapabilities);
        };
        if (value.edit) {
          const editing = await runtimeRef.current.getTopicEditContext({
            source: value.source,
            topicId: value.edit.topicId,
            identityKey: value.identityKey,
            userAgent: access.userAgent,
            signal
          });
          assertOwner(value, access.ticket);
          if (editing.rules.source === 'linuxdo') rememberPollRules(editing.rules.pollCapabilities);
          return { context: editing.rules, editing };
        }
        const context = await loadTopicCreationRules(value.source, options, () =>
          runtimeRef.current.getLinuxDoTopicCreationContext({ source: 'linuxdo', signal })
        );
        assertOwner(value, access.ticket);
        if (context.source === 'linuxdo') rememberPollRules(context.pollCapabilities);
        return { context, editing: null };
      };
      const resolved = await readWithVerification(value, signal, ['rules'], read);
      if (resolved.editing) await reconcileRules(value, resolved.editing, signal);
      return resolved;
    },
    readEmojis: (signal) => runtimeRef.current.getEmojiUrls({ source: 'linuxdo', signal }),
    rulesReady: (value, rules) => {
      const current = draftRef.current;
      const defaultCategoryId = rules.defaultCategoryId;
      if (
        !value.edit &&
        current?.id === value.id &&
        !current.categoryId &&
        defaultCategoryId &&
        rules.categories.some((item) => item.id === defaultCategoryId && item.canCreate !== false)
      ) {
        if (current.revision > 0) change((draft) => applyTopicCategory(draft, defaultCategoryId, rules));
        else if (
          operationIdle() &&
          accountSessionIdentityKey(runtimeRef.current.sessions[current.source]) === current.identityKey
        )
          installDraft(applyTopicCategory(current, defaultCategoryId, rules));
      }
    }
  });
  const captureLinuxDoVerification = useCallback(() => {
    const linuxDoEpoch = runtimeRef.current.sessionEpochs.linuxdo;
    return (value: TopicDraft, message: string, ticket?: WritableSessionTicket) => {
      const isCurrent = () => {
        if (
          value.source !== 'linuxdo' ||
          !ownsFocus() ||
          runtimeRef.current.sessionEpochs.linuxdo !== linuxDoEpoch ||
          !runtimeRef.current.sessions.linuxdo.hasConfirmedAccount
        )
          return false;
        try {
          assertOwner(value, ticket);
          return true;
        } catch {
          return false;
        }
      };
      if (isCurrent())
        void (async () => runtimeRef.current.openAccount('linuxdo', message, { kind: 'website', isCurrent }))().catch(
          () => undefined
        );
    };
  }, [assertOwner, ownsFocus, runtimeRef]);

  // A dispatched upload can settle after leaving the editor. Apply its receipt to the
  // latest revision of its own draft, independent of which editor is now visible.
  async function saveAttachments(owner: TopicDraft, receipt?: UploadReceipt) {
    const current = () => {
      const draft = draftRef.current;
      if (!draft || draft.id !== owner.id || draft.identityKey !== owner.identityKey)
        throw new Error('上传所属草稿已变化，请先核对上传结果');
      return draft;
    };
    if (!receipt) return persist(current());
    const { file, patch } = receipt;
    const apply = (fields: UploadReceipt['patch']) => {
      const value = current();
      return revise({
        ...value,
        attachments: value.attachments.map((item) => (item.uri === file.uri ? { ...item, ...fields } : item))
      });
    };
    const next = apply(patch);
    try {
      await persist(next);
    } catch (error) {
      // Before dispatch we can restore this file without losing unrelated edits.
      if (patch.status === 'uploading') apply({ status: file.status, error: file.error });
      throw error;
    }
  }

  const { hasAttachmentWork, pendingUpload, waitForUploads, ...attachments } = useTopicAttachmentUploadController({
    active,
    editorScope,
    ownsFocus,
    mounted,
    draftRef,
    editorRef,
    ownsVisibleDraft,
    runtimeRef,
    context,
    editContext,
    isLocalOwner,
    assertOwner,
    operationIdle,
    saveAttachments,
    flush,
    addAttachment: (file) => change((current) => ({ ...current, attachments: [...current.attachments, file] })),
    setError,
    requestAccess,
    captureLinuxDoVerification
  });
  async function removeAttachment(file: TopicDraftAttachment) {
    const value = draftRef.current;
    if (!value || hasAttachmentWork() || !operationIdle()) return;
    if (
      file.status === 'unknown' &&
      !(await confirmOnCurrentRoute(
        '移除上传记录',
        '请先核对远端文件。移除后将删除本机的待核对记录。',
        '已核对，移除记录',
        '取消',
        'destructive'
      ))
    )
      return;
    if (draftRef.current?.id !== value.id || hasAttachmentWork() || !operationIdle()) return;
    if (
      change((current) => ({
        ...current,
        attachments: current.attachments.filter((item) => item.uri !== file.uri)
      })) === false
    )
      return;
    try {
      await saveAttachments(value);
      await removeTopicDraftAttachmentFile(value, file);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }

  useLayoutEffect(() => {
    if (remoteLift) validateRemoteLift(remoteLift.request);
  }, [draft, enabled, identityKey, pageFocused, remoteLift, sessionEpoch, target, validateRemoteLift]);

  const retirePublishedDraft = useCallback(
    (receipt: TopicSubmissionAttempt, leaving = false) => {
      const value = draftRef.current;
      if (!value || !isAcceptedCreation(receipt.status) || draftDisposition(value, receipt) !== 'consume') return false;
      retainBaseline(null);
      retireDraft(value.id);
      if (!leaving) {
        installDraft(emptyTopicDraft(value.source, value.identityKey));
        resetDraftPersistence('fresh');
        markDraftSite(value.source, false);
      }
      return true;
    },
    [installDraft, markDraftSite, resetDraftPersistence, retainBaseline, retireDraft]
  );

  const wasFocusedRef = useRef(pageFocused);
  useEffect(() => {
    const regained = pageFocused && !wasFocusedRef.current;
    wasFocusedRef.current = pageFocused;
    if (!regained || loading || operationSubmitting()) return;
    const currentDraft = draftRef.current;
    if (
      !currentDraft?.identityKey ||
      currentDraft.identityKey.endsWith(':anonymous') ||
      !ownsVisibleDraft(currentDraft)
    )
      return;
    const currentAttempt = attemptRef.current;
    let canceled = false;
    void readTopicSubmissionAttempt(currentDraft.source, currentDraft.identityKey, topicDraftTarget(currentDraft))
      .then((persisted) => {
        if (
          canceled ||
          operationSubmitting() ||
          attemptRef.current !== currentAttempt ||
          !ownsVisibleDraft(currentDraft)
        )
          return;
        const liveDraft = draftRef.current;
        if (!liveDraft) return;
        if (isUnresolvedSubmission(persisted)) {
          // A failed local save leaves an older sending record. The live editor still has the site's reply.
          if (pendingReceipt && sameTopicSubmission(pendingReceipt.receipt, persisted)) return;
          if (
            currentAttempt?.id !== persisted.id ||
            currentAttempt.status !== persisted.status ||
            currentAttempt.result?.message !== persisted.result?.message
          )
            installAttempt(persisted);
          return;
        }
        if (!persisted || draftDisposition(liveDraft, persisted) === 'other-draft') {
          if (!pendingReceipt && !isUnresolvedSubmission(currentAttempt)) return;
          const staleMessage = currentAttempt?.result?.message;
          installAttempt(null);
          setError((previous) =>
            previous === REVIEW_SUBMISSION_MESSAGE || (staleMessage && previous === staleMessage) ? '' : previous
          );
          if (hasBaseline(liveDraft)) reloadContext();
          return;
        }
        if (currentAttempt?.id === persisted.id && currentAttempt.status === persisted.status) return;
        const savedOtherRevision = persisted.status === 'saved' && !savedThisRevision(liveDraft, persisted);
        if (savedOtherRevision && liveDraft.edit?.confirmedAttemptId === persisted.id) {
          if (isUnresolvedSubmission(currentAttempt)) installAttempt(null);
          return;
        }
        if (persisted.status === 'partial' || savedOtherRevision) {
          const updated = applyTopicEditReceipt(liveDraft, persisted);
          if (updated !== liveDraft) installDraft(updated);
        }
        showReconciledAttempt(persisted);
        retirePublishedDraft(persisted);
      })
      .catch(() => undefined);
    return () => {
      canceled = true;
    };
  }, [
    hasBaseline,
    pendingReceipt,
    retirePublishedDraft,
    installAttempt,
    installDraft,
    loading,
    operationSubmitting,
    ownsVisibleDraft,
    pageFocused,
    reloadContext,
    showReconciledAttempt
  ]);
  useEffect(() => {
    if (!draft || loading) return;
    const timer = setTimeout(() => {
      void persist(draft).catch(() => undefined);
    }, 400);
    return () => clearTimeout(timer);
  }, [draft, loading, persist]);
  useEffect(() => {
    if (editTopicId || !source || !enabled || loading || draft?.source !== source) return;
    let alive = true;
    void saveLastTopicCreationSource(source).catch((cause) => {
      if (alive) setError(`无法保存上次使用的网站：${errorMessage(cause)}`);
    });
    return () => {
      alive = false;
    };
  }, [source, enabled, loading, draft?.source, editTopicId]);

  const uploadDecisionSignal = useDialogSignal(
    attachments.attachmentPhase === 'uploading' && actionVisit.scope !== null ? actionVisit : null
  );
  const travel = useCallback(
    async (next?: TopicCreationSource) => {
      if (next && (!ownsFocus() || editTopicId || next === source)) return false;
      if (editorRef.current?.hasPendingImageInsert?.()) {
        setError('图片正在选择或插入，请在完成后再离开编辑器');
        return false;
      }
      const run = beginOperation('waiting-upload');
      if (!run) {
        if (!next) setError('正在保存或发布，请等待结果');
        return false;
      }
      try {
        if (!(await waitForUploads(uploadDecisionSignal())) || !travelAfterUploads(run)) return false;
        await flush('travel');
        if (next && ownsFocus()) setSource(next);
        return true;
      } catch (cause) {
        setError(errorMessage(cause));
        if (!next && cause instanceof TopicDraftConflictError) {
          const conflictedDraft = draftRef.current;
          const discardLocal = await confirmOnCurrentRoute(
            '其他页面已更新草稿',
            '本页修改尚未保存。返回将放弃本页修改，保留其他页面保存的草稿。',
            '放弃本页修改并返回',
            '继续编辑',
            'destructive'
          );
          return discardLocal && draftRef.current === conflictedDraft;
        }
        return false;
      } finally {
        releaseOperation(run);
      }
    },
    [
      source,
      editTopicId,
      beginOperation,
      ownsFocus,
      confirmOnCurrentRoute,
      flush,
      releaseOperation,
      travelAfterUploads,
      uploadDecisionSignal,
      waitForUploads
    ]
  );
  const leave = useCallback(() => travel(), [travel]);
  const switchSource = useCallback(
    async (next: TopicCreationSource) => {
      await travel(next);
    },
    [travel]
  );

  const applyConfirmedEdit = useCallback(
    async (value: TopicDraft, receipt: TopicSubmissionAttempt) => {
      if (draftRef.current?.id === value.id) value = draftRef.current;
      const updated = applyTopicEditReceipt(value, receipt);
      if (updated === value) return value;
      // Install before awaiting disk so late editor snapshots build on this revision.
      if (draftRef.current?.id === value.id) installDraft(updated);
      await persist(updated);
      return updated;
    },
    [persist, installDraft]
  );

  const settleSubmission = useCallback(
    async (submitted: TopicDraft, submission: TopicSubmissionAttempt, result: CreateTopicResult | TopicEditResult) => {
      let receipt = topicSubmissionWithReceipt(submission, result);
      // A newer snapshot can queue behind this transaction. SQLite authorizes only its matching receipt.
      if (isCompletedSubmission(receipt.status)) completedSubmission.current = receipt;
      if (!(await settleTopicSubmissionAttempt(submission, result))) {
        const stored = await readReconciledAttempt(submission);
        // The receipt can be durable even when saving the updated draft failed afterwards.
        if (stored.status === 'unknown' || stored.status !== receipt.status) {
          showReconciledAttempt(stored);
          return null;
        }
        receipt = stored;
      }
      if (draftDisposition(submitted, receipt) === 'consume') {
        await removeSubmittedTopicDraftAttachments(submitted, () => {
          const live = draftDisposition(draftRef.current, receipt);
          return live === 'consume' || (live === 'other-draft' && isAcceptedCreation(receipt.status));
        });
      }
      const current = draftRef.current;
      if (current && draftDisposition(current, receipt) === 'continue') {
        if (current.edit) await applyConfirmedEdit(current, receipt);
        if (draftRef.current?.id === current.id) await flushDraft();
      } else if (submitted.edit && !isCompletedSubmission(receipt.status)) {
        await applyConfirmedEdit(submitted, receipt);
        if (draftRef.current?.id === submitted.id) await flushDraft();
      }
      return receipt;
    },
    [applyConfirmedEdit, flushDraft, showReconciledAttempt]
  );

  const finishSubmission = useCallback(
    (value: TopicDraft, receipt: TopicSubmissionAttempt, result: CreateTopicResult | TopicEditResult) => {
      const published = isAcceptedCreation(result.status);
      if (!isMountedDraft(value)) return;
      setError('');
      installAttempt(receipt);
      if (result.status === 'saved') runtimeRef.current.notify(result.message);
      else if (published) {
        const canNavigate = ownsFocus() && runtimeRef.current.enabledSources.includes(value.source);
        retirePublishedDraft(receipt, canNavigate);
        if (!canNavigate) return;
        runtimeRef.current.notify(result.message);
        if (result.status === 'posted' && result.topic) onPosted(result.topic);
        else closeEditor();
      } else {
        setError(result.message);
      }
    },
    [closeEditor, installAttempt, isMountedDraft, onPosted, ownsFocus, retirePublishedDraft, runtimeRef]
  );

  async function retryLocalReceipt() {
    if (!pendingReceipt || hasAttachmentWork()) return;
    const { draft: sent, receipt: prior, result } = pendingReceipt;
    const ownsReceipt = () => attemptRef.current === prior && ownsFocus() && isMountedDraft(prior);
    if (!ownsReceipt()) return;
    const run = beginOperation('submitting');
    if (!run) return;
    try {
      // The editor was editable again after the local failure. Freeze and persist its latest revision before settlement.
      if (!(await flush()) || !ownsReceipt()) return;
      const saved = await settleSubmission(sent, prior, result);
      if (saved && attemptRef.current === prior) finishSubmission(sent, saved, result);
    } catch {
      if (ownsReceipt()) runtimeRef.current.notify('本机记录仍未保存，请稍后重试。');
    } finally {
      releaseOperation(run);
    }
  }

  const submit = useCallback(async () => {
    if (pendingReceipt || !ownsFocus() || hasAttachmentWork() || loading || currentRemoteLift.current) return;
    if (editTopicId && (!editContext || savedThisRevision(draftRef.current, attempt))) return;
    const run = beginOperation('submitting');
    if (!run) return;
    const showVerification = captureLinuxDoVerification();
    setError('');
    const dispatchState: RequestDispatchState = { mayHaveSent: false };
    let owner = editTopicId ? null : draftRef.current;
    const recoverAccess = (cause: unknown) => {
      if (
        cause instanceof YaohuoEditPasswordRequired &&
        owner?.source === 'yaohuo' &&
        owner.edit?.topicId === cause.page.topicId &&
        ownsFocus() &&
        isMountedDraft(owner)
      )
        reloadContext();
      if (owner?.source === 'linuxdo' && sourceErrorFromUnknown('linuxdo', cause).kind === 'verification-required')
        showVerification(owner, errorMessage(cause));
    };
    try {
      let value = await flush();
      if (!ownsFocus()) return;
      let editing = editTopicId ? editContext : null;
      if (editing) {
        owner = value;
        if (!value?.edit) return;
        const previous = await readTopicSubmissionAttempt(value.source, value.identityKey, topicDraftTarget(value));
        assertOwner(value);
        if (savedThisRevision(draftRef.current, previous)) {
          installAttempt(previous);
          return;
        }
        const unresolved = isUnresolvedSubmission(previous);
        if (previous && !unresolved) value = await applyConfirmedEdit(value, previous);
        if (!value.edit) return;
        if (!hasTopicEditChanges(value)) {
          runtimeRef.current.notify('没有需要保存的修改');
          return;
        }
        if (unresolved) {
          installAttempt(previous);
          throw new Error(REVIEW_SUBMISSION_MESSAGE);
        }
      }
      const rules = editing?.rules ?? context;
      if (!value || !rules || (!editing && rules.source !== value.source))
        throw new Error('请先加载当前站点的发帖设置');
      const validation = editing ? validateTopicEdit(value, editing) : validateTopicDraft(value, rules);
      const sendsBody = !editing || value.source !== 'linuxdo' || value.body !== value.edit?.original.body;
      const issue = bodyIssue.current;
      if (
        sendsBody &&
        issue?.draftId === value.id &&
        issue.body === value.body &&
        sameDraftItems(issue.polls, value.pendingNodeSeekPolls)
      )
        validation.body = issue.message;
      if (value.source === 'nodeseek' && !validation.body) {
        const memberId = runtimeRef.current.sessions.nodeseek.currentUser?.id;
        const markerIssue = firstNodeSeekStardustIssue(value.body, memberId);
        if (markerIssue) validation.body = markerIssue;
      }
      setErrors(validation);
      if (Object.keys(validation).length) return;

      const access = await requestAccess(value, dispatchState);
      if (!ownsFocus()) return;
      const sentDraft = value;
      const assertCurrent = () => {
        if (!ownsFocus()) throw new RequestCanceledError();
        assertOwner(sentDraft, access.ticket);
        if (draftRef.current?.revision !== sentDraft.revision)
          throw new Error(editTopicId ? '草稿已更新，请确认后重试' : '草稿已更新，请确认最新内容后重新发布');
      };
      for (const confirmation of topicSubmissionConfirmations(sentDraft, rules)) {
        assertCurrent();
        if (!(await confirmOnCurrentRoute(...confirmation))) return;
      }
      if (sentDraft.source === 'linuxdo') {
        if (editing && sentDraft.edit) {
          assertCurrent();
          editing = await readEditContext(sentDraft.source, sentDraft.identityKey, sentDraft.edit.topicId);
        }
        const tags = await linuxDoSubmissionTagIssue(sentDraft, editing, access, assertCurrent);
        if (tags) {
          setErrors({ tags });
          return;
        }
      }
      const outcome = await submitTopicDraft({
        dispatchState,
        onSending: installAttempt,
        settle: (acknowledged, result) => {
          if (result.status === 'posted')
            invalidateTopicLists(queryClient, sentDraft.source, result.status, access.ticket.sessionEpoch);
          if (result.status === 'saved' && sentDraft.edit) refreshSavedTopic(access.ticket, sentDraft.edit.topicId);
          return settleSubmission(sentDraft, acknowledged, result);
        },
        draft: sentDraft,
        editing,
        access,
        assertCurrent,
        confirmReplacement: () =>
          editing
            ? confirmOnCurrentRoute('投票已有创建记录', '修改后的投票会创建新对象，继续？', '继续保存')
            : confirmOnCurrentRoute('投票已有创建记录', '修改后的投票会创建一个新对象，继续？', '继续发布'),
        notify: runtimeRef.current.notify
      });
      if (outcome.kind === 'receipt-error') {
        if (isMountedDraft(outcome.receipt)) installSubmission(outcome);
        return;
      }
      if (outcome.kind === 'send-error') {
        showReconciledAttempt(outcome.receipt);
        recoverAccess(outcome.cause);
        return;
      }
      const { receipt, result } = outcome;
      if (!receipt) return;
      finishSubmission(value, receipt, result);
      if (isMountedDraft(value) && 'verificationRequired' in result && result.verificationRequired)
        showVerification(value, result.message);
    } catch (cause) {
      if (owner && ownsFocus() && isMountedDraft(owner)) setError(errorMessage(cause));
      recoverAccess(cause);
    } finally {
      releaseOperation(run);
    }
  }, [
    loading,
    hasAttachmentWork,
    currentRemoteLift,
    finishSubmission,
    editTopicId,
    editContext,
    attempt,
    pendingReceipt,
    installSubmission,
    beginOperation,
    captureLinuxDoVerification,
    flush,
    applyConfirmedEdit,
    confirmOnCurrentRoute,
    context,
    requestAccess,
    assertOwner,
    readEditContext,
    runtimeRef,
    showReconciledAttempt,
    reloadContext,
    settleSubmission,
    ownsFocus,
    isMountedDraft,
    installAttempt,
    refreshSavedTopic,
    queryClient,
    releaseOperation
  ]);

  const acknowledgeUnknown = useCallback(
    async (outcome: 'posted' | 'not-posted' = 'not-posted') => {
      if (pendingReceipt || attemptRef.current !== attempt) return;
      const posted = outcome === 'posted';
      if (posted && (editTopicId || attempt?.source !== 'yaohuo' || attempt.status !== 'unknown')) return;
      if (
        !ownsFocus() ||
        operationSubmitting() ||
        !attempt ||
        !(await confirmOnCurrentRoute(
          posted ? '确认已发布这篇帖子？' : editTopicId ? '确认未保存的部分' : '确认没有发布成功',
          posted
            ? '请先在「我的帖子」中核对。确认后将移除已发布的本机草稿，保留后续修改。'
            : editTopicId
              ? '请在原站核对剩余修改和追加悬赏，确认未生效后才解除再次保存限制。已确认保存的字段不会重发。'
              : attempt.source === 'yaohuo'
                ? '请先到「我的帖子」中核对。确认未发布后，才可以再次发布本稿。'
                : '请先在原站核对。确认未发布后，才解除本稿的再次发布限制。',
          posted ? '确认已发布' : editTopicId ? '已核对，未保存' : '已核对，未发布'
        ))
      )
        return;
      if (!ownsFocus()) return;
      const run = beginOperation('travel');
      if (!run) return;
      const ownsAccount = () =>
        draftRef.current?.source === attempt.source &&
        accountSessionIdentityKey(runtimeRef.current.sessions[attempt.source]) === attempt.identityKey;
      try {
        if (!ownsAccount()) throw new Error('站点或账号已变化，请重新核对当前草稿');
        if (posted) {
          const value = await flush();
          if (!value || !ownsFocus() || !ownsAccount()) return;
          const result = { status: 'posted' as const, message: '已确认发布' };
          const receipt = await settleSubmission(value, attempt, result);
          if (!receipt) return;
          invalidateTopicLists(
            queryClient,
            attempt.source,
            result.status,
            runtimeRef.current.sessionEpochs[attempt.source]
          );
          if (!isMountedDraft(value)) return;
          installAttempt(null);
          setError('');
          const retired = retirePublishedDraft(receipt);
          if (ownsFocus()) runtimeRef.current.notify(retired ? result.message : '已确认发布，已保留当前草稿');
          return;
        }
        if (editTopicId) {
          // Keep the durable checkpoint until its confirmed baseline is safely in the draft.
          const recorded = await readTopicSubmissionAttempt(attempt.source, attempt.identityKey, target);
          if (!ownsFocus()) return;
          if (!recorded || !sameTopicSubmission(recorded, attempt)) throw new Error('保存记录已变化，请重新进入后核对');
          const value = await flush();
          if (!ownsFocus()) return;
          if (value?.id === recorded.draftId) await applyConfirmedEdit(value, recorded);
        }
        if (!ownsFocus()) return;
        if (!ownsAccount()) throw new Error('站点或账号已变化，请重新核对当前草稿');
        if (!(await acknowledgeTopicSubmissionAttempt(attempt.source, attempt.identityKey, attempt.id, target))) {
          showReconciledAttempt(await readReconciledAttempt(attempt));
          return;
        }
        if (!mounted.current || !ownsAccount()) return;
        installAttempt(null);
        setError('');
        if (hasBaseline(draftRef.current)) reloadContext();
      } catch (cause) {
        setError(errorMessage(cause));
      } finally {
        releaseOperation(run);
      }
    },
    [
      attempt,
      pendingReceipt,
      ownsFocus,
      confirmOnCurrentRoute,
      hasBaseline,
      runtimeRef,
      editTopicId,
      target,
      flush,
      applyConfirmedEdit,
      queryClient,
      isMountedDraft,
      retirePublishedDraft,
      settleSubmission,
      operationSubmitting,
      beginOperation,
      installAttempt,
      showReconciledAttempt,
      reloadContext,
      releaseOperation
    ]
  );
  const discard = useCallback(async () => {
    if (!ownsFocus() || hasAttachmentWork() || !draftRef.current) return;
    const owner = draftRef.current;
    const run = beginOperation('travel');
    if (!run) return;
    try {
      const message = owner.attachments.some((file) => file.status === 'unknown')
        ? '草稿含有待核对的上传记录。请先核对远端文件，丢弃后将删除本机记录和附件。'
        : '只删除当前站点当前账号的本机草稿。';
      if (!(await confirmOnCurrentRoute('丢弃当前草稿', message, '丢弃', '取消', 'destructive'))) return;
      if (
        draftRef.current?.id !== owner.id ||
        accountSessionIdentityKey(runtimeRef.current.sessions[owner.source]) !== owner.identityKey
      )
        throw new Error('站点或账号已变化，请重新确认后重试');
      const value = await flush('discard');
      if (!value || !ownsFocus()) return;
      if (
        savedRevision(value.id) !== null &&
        !(await discardTopicDraft(value.source, value.identityKey, value.id, value.revision, topicDraftTarget(value)))
      )
        throw new Error('草稿已更新，请重试');
      retainBaseline(null);
      cancelRemoteLift();
      retireDraft(value.id);
      if (draftRef.current?.id === value.id) {
        setError('');
        setErrors(NO_ERRORS);
        if (value.edit) {
          installDraft(null);
          closeEditor();
        } else installDraft(emptyTopicDraft(value.source, value.identityKey));
        resetDraftPersistence('discarded');
        markDraftSite(value.source, false);
      }
      for (const file of value.attachments) await removeTopicDraftAttachmentFile(value, file);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      releaseOperation(run);
    }
  }, [
    beginOperation,
    ownsFocus,
    confirmOnCurrentRoute,
    flush,
    savedRevision,
    hasAttachmentWork,
    retainBaseline,
    installDraft,
    markDraftSite,
    resetDraftPersistence,
    closeEditor,
    cancelRemoteLift,
    releaseOperation,
    retireDraft,
    runtimeRef
  ]);

  const insertMarkup = useCallback(async (markup: string) => {
    if (!editorRef.current) throw new Error('编辑器尚未就绪，请稍后插入');
    await editorRef.current.insertMarkup(markup);
  }, []);

  const searchTags = useCallback(
    async (query: string, signal = new AbortController().signal) => {
      const value = draftRef.current;
      if (!value || value.source !== 'linuxdo' || !value.categoryId || signal.aborted) return;
      try {
        const found = await readWithVerification(
          value,
          signal,
          ['tags', value.categoryId, value.tags, query],
          async () => {
            const access = await requestAccess(value);
            const result = await searchLinuxDoTopicTags({
              ...access,
              signal,
              categoryId: value.categoryId,
              selectedTags: value.tags,
              query
            });
            assertOwner(value, access.ticket);
            return result;
          }
        );
        if (!signal.aborted) return found;
      } catch (cause) {
        if (signal.aborted) return;
        try {
          assertOwner(value);
        } catch {
          return;
        }
        throw cause;
      }
    },
    [assertOwner, requestAccess, readWithVerification]
  );

  const editorAccess = async () => {
    const value = draftRef.current;
    if (!value || value.source !== 'linuxdo') throw new RequestCanceledError();
    return requestAccess(value);
  };
  const editorServices = {
    onLoadYaohuoEmoji:
      draft?.source === 'yaohuo'
        ? (category: string, signal?: AbortSignal) => loadYaohuoEmoji(category, runtimeRef.current.fetcher, signal)
        : undefined,
    ...linuxDoComposerServices({
      queryClient,
      getSignal: confirmationSignal,
      isCurrent: () => ownsFocus() && !!draft && isLocalOwner(draft),
      onError: (cause) => {
        if (draft && sourceErrorFromUnknown('linuxdo', cause).kind === 'verification-required')
          captureLinuxDoVerification()(draft, errorMessage(cause));
      },
      useTemplate: async (id, signal) => recordLinuxDoTemplateUse({ ...(await editorAccess()), signal, id }),
      loadTemplates: async (signal) => fetchLinuxDoTemplates({ ...(await editorAccess()), signal }),
      resolveUpload: async (shortUrl, signal) => resolveLinuxDoUpload({ ...(await editorAccess()), signal, shortUrl }),
      pollQuery: async () => {
        const { ticket, accountFetcher, userAgent } = await editorAccess();
        return linuxDoPollCapabilitiesQuery(ticket.identityKey, ticket.sessionEpoch, ({ signal }) =>
          loadLinuxDoEditorPollRules({
            ticket,
            fetcher: accountFetcher,
            userAgent,
            signal,
            isCurrent: (owner) => runtimeRef.current.isWritableSessionTicketCurrent(owner)
          })
        );
      }
    })
  };
  const replacement = remoteLift?.request;
  const replacementDocument: Pick<NonNullable<typeof replacement>, 'draft' | 'onReady'> | undefined =
    replacement &&
    draft === replacement.previous &&
    pageFocused &&
    enabled &&
    identityKey === replacement.previous.identityKey &&
    target === topicDraftTarget(replacement.previous) &&
    sessionEpoch === replacement.sessionEpoch
      ? replacement
      : undefined;
  const hasChanges = useMemo(() => Boolean(draft?.edit && hasTopicEditChanges(draft)), [draft]);
  return {
    editing: Boolean(editTopicId),
    editContext,
    hasChanges,
    source,
    draft,
    context,
    loading,
    contextLoading,
    busy,
    traveling,
    ...attachments,
    removeAttachment,
    error,
    contextError: contextFailure.kind === 'none' ? '' : contextFailure.message,
    contextAccountAction:
      contextFailure.kind === 'login' || contextFailure.kind === 'verification' ? contextFailure.kind : undefined,
    errors,
    saveStatus,
    attempt,
    receiptRecovery: pendingReceipt
      ? {
          message: pendingReceipt.result.message.replace(/[。.！!]?$/, '。') + '本机记录保存失败。',
          retry: retryLocalReceipt
        }
      : undefined,
    draftSites,
    emojiUrls,
    editorRef,
    replacementDocument,
    enabled,
    session,
    change,
    acceptSnapshot,
    flush,
    switchSource,
    leave,
    submit,
    discard,
    acknowledgeUnknown,
    searchTags,
    insertMarkup,
    editorServices,
    reloadContext,
    retryDraft,
    editPasswordPage: editPasswordPage ?? contextPasswordPage,
    dismissEditPassword: !editPasswordPage && contextPasswordPage ? dismissEditPassword : undefined,
    resumeEditRead: (context: TopicEditContext) => {
      if (editPasswordPage) return resumeVerifiedEdit(context);
      const value = draftRef.current;
      if (
        contextPasswordPage &&
        value?.source === 'yaohuo' &&
        value.identityKey === context.identityKey &&
        value.edit?.topicId === context.topicId &&
        ownsFocus() &&
        isMountedDraft(value)
      )
        installRestoredEdit(context, value.id);
    },
    recoverInitialEditRead,
    reviewLatest: async () => {
      try {
        const value = await flush();
        if (!value?.edit) return;
        const fresh = await readEditContext(value.source, value.identityKey, value.edit.topicId);
        assertOwner(value);
        reviewEditContext(fresh);
        return fresh.original;
      } catch (cause) {
        if (cause instanceof YaohuoEditPasswordRequired && cause.page.topicId === editTopicId && ownsFocus())
          reloadContext();
        setError(errorMessage(cause));
      }
    },
    rebaseEdit: async () => {
      if (!editContext || pendingReceipt || isUnresolvedSubmission(attempt)) return false;
      const run = beginOperation('rebasing');
      if (!run) return false;
      try {
        const value = await flush();
        if (!value?.edit) return false;
        if (
          !(await confirmOnCurrentRoute(
            '保留本机修改继续',
            '已核对原站最新内容。继续后，下次保存将以最新内容为基准提交你的修改。',
            '继续编辑'
          ))
        )
          return false;
        assertOwner(value);
        const current = draftRef.current;
        if (!current?.edit) return false;
        const updated = {
          ...current,
          ...editContext.original,
          ...topicEditChanges(current),
          edit: { ...current.edit, original: editContext.original },
          revision: current.revision + 1,
          updatedAt: Date.now()
        } as TopicDraft;
        installDraft(updated);
        try {
          await persist(updated);
        } catch (cause) {
          if (draftRef.current === updated) installDraft(current);
          throw cause;
        }
        assertOwner(updated);
        setError('');
        return true;
      } catch (cause) {
        setError(errorMessage(cause));
        return false;
      } finally {
        releaseOperation(run);
      }
    },
    changeCategory: async (categoryId: string) => {
      if (!context || operationSubmitting()) return;
      const request = beginCategoryChange();
      if (draftRef.current?.categoryId === categoryId) return;
      const before = draftRef.current;
      try {
        await flush();
        if (!ownsCategoryChange(request, before?.id)) return;
        change((value) => (value.edit ? { ...value, categoryId } : applyTopicCategory(value, categoryId, context)));
      } catch (cause) {
        setError(errorMessage(cause));
      }
    }
  };
}

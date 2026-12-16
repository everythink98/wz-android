import { useTopicAttachmentUploadController } from './useTopicAttachmentUploadController';
import { useUntouchedTopicEditRebase } from './useUntouchedTopicEditRebase';
import { nodeSeekTopicActions } from '@/sources/topicActionGateway';
import { loadTopicCreationRules, publishTopic, saveTopicEdit, searchLinuxDoTopicTags } from '@/sources/topicPublishing';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { AppDialog, useDialogSignal } from '@/ui/controls/appDialog';
import { focusManager, useQueryClient } from '@tanstack/react-query';
import { forumQueryKeys, linuxDoPollCapabilitiesQuery } from '@/platform/query/serverState';
import { isRecord } from '@/domain/forum/html';
import type { Topic } from '@/domain/forum/models';
import {
  applyTopicCategory,
  applyTopicEditReceipt,
  hasLinuxDoTopicMetadataConflict,
  normalizedTopicEditInput,
  sameTopicTag,
  topicSubmissionWithReceipt,
  emptyTopicDraft,
  validateTopicDraft,
  type CreateTopicResult,
  type TopicEditResult,
  type TopicCreationSource,
  type TopicDraft,
  type TopicSubmissionAttempt,
  type TopicSubmissionReceipt,
  hasTopicEditChanges,
  topicDraftTarget,
  topicEditChanges,
  validateTopicEdit,
  type TopicComposerIntent
} from '@/domain/forum/topicComposer';
import { firstNodeSeekStardustIssue, sameDraftItems, type ComposerSnapshot } from '@/domain/forum/structuredComposer';
import { ComposerNotReadyError } from '@/ui/composer/composerDocumentLifecycle';
import { siteSessionIdentityKey } from '@/domain/session/siteSessionState';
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
  beginTopicSubmissionAttempt,
  checkpointTopicEdit,
  discardTopicDraft,
  loadTopicDraft,
  readLastTopicCreationSource,
  readTopicSubmissionAttempt,
  saveLastTopicCreationSource,
  settleTopicSubmissionAttempt
} from '@/platform/persistence/topicDrafts';
import { removeTopicDraftAttachmentFile } from '@/platform/media/topicDraftAttachments';
import {
  loadYaohuoEmoji,
  fetchLinuxDoTemplates,
  recordLinuxDoTemplateUse,
  fetchLinuxDoPollCapabilities,
  resolveLinuxDoUpload
} from '@/sources/composerGateway';
import { materializePendingNodeSeekPolls } from '@/sources/pendingNodeSeekPolls';

import type { LinuxDoPollCapabilities } from '@/domain/forum/linuxDoPoll';

import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { forumResponseAccountFailure } from '@/sources/sessionFailure';
import type { StructuredReplyComposerHandle } from '@/ui/composer/StructuredReplyComposer';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import type { TopicComposerRouteRuntimeValue } from './TopicComposerRouteRuntime';
import { TopicDraftConflictError, useTopicDraftPersistence } from './useTopicDraftPersistence';
import { useTopicComposerOperation } from './useTopicComposerOperation';
import { useTopicDraftHydration } from './useTopicDraftHydration';
import { useTopicDraftContext } from './useTopicDraftContext';
import { isAcceptedCreation, isUnresolvedSubmission, savedThisRevision } from './topicDraftState';

const SOURCES: TopicCreationSource[] = ['nodeseek', 'linuxdo', 'yaohuo'];
const NO_ERRORS: Record<string, string> = {};
const PARTIAL_SAVE_MESSAGE = '部分修改已保存，请核对剩余修改后继续';
const REVIEW_SUBMISSION_MESSAGE = '请先核对上次保存结果';
function identifier() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

async function readReconciledAttempt(attempt: TopicSubmissionAttempt) {
  const stored = await readTopicSubmissionAttempt(attempt.source, attempt.identityKey, attempt.target);
  if (stored?.id === attempt.id && stored.draftId === attempt.draftId && stored.revision === attempt.revision)
    return stored;
  return topicSubmissionWithReceipt(attempt, {
    status: 'unknown',
    message: '本机提交记录已变化，请先到原站核对，勿重复提交'
  });
}

async function receiptAfterFailure(
  attempt: TopicSubmissionAttempt,
  mayHaveSent: boolean,
  cause: unknown,
  result?: TopicSubmissionReceipt
) {
  if (result)
    return topicSubmissionWithReceipt(attempt, {
      status: 'unknown',
      message: '原站已返回结果，但本机记录保存失败，请先到原站核对，勿重复提交',
      ...('confirmed' in result && result.confirmed ? { confirmed: result.confirmed } : {})
    });
  const verificationRequired =
    attempt.source === 'linuxdo' && sourceErrorFromUnknown('linuxdo', cause).kind === 'verification-required';
  const failure: TopicSubmissionReceipt = {
    status: mayHaveSent ? 'unknown' : 'rejected',
    message: mayHaveSent ? '提交结果未知，请先到原站核对，勿重复提交' : errorMessage(cause),
    ...(verificationRequired ? { verificationRequired: true } : {})
  };
  try {
    await settleTopicSubmissionAttempt(attempt, failure);
    return await readReconciledAttempt(attempt);
  } catch {
    return topicSubmissionWithReceipt(attempt, {
      status: 'unknown',
      message: '本机记录保存失败，请先到原站核对，勿重复提交'
    });
  }
}

export function useTopicComposerController({
  runtime,
  intent,
  active,
  isRouteFocused,
  onPosted,
  onAccepted,
  onEdited
}: {
  runtime: TopicComposerRouteRuntimeValue;
  intent: TopicComposerIntent;
  active: boolean;
  isRouteFocused?: () => boolean;
  onPosted: (topic: Topic) => void;
  onAccepted: () => void;
  onEdited?: (source: TopicCreationSource, topicId: string) => void;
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

  const mounted = useRef(true);
  const [error, setError] = useState('');

  const [errors, setErrors] = useState(NO_ERRORS);

  const [attempt, setAttempt] = useState<TopicSubmissionAttempt | null>(null);
  const attemptRef = useRef<TopicSubmissionAttempt | null>(null);
  const [draftSites, setDraftSites] = useState<Partial<Record<TopicCreationSource, boolean>>>({});
  const markDraftSite = useCallback((site: TopicCreationSource, saved: boolean) => {
    setDraftSites((previous) => (previous[site] === saved ? previous : { ...previous, [site]: saved }));
  }, []);

  const installAttempt = useCallback((value: TopicSubmissionAttempt | null) => {
    attemptRef.current = value;
    if (mounted.current) setAttempt(value);
  }, []);
  // A late receipt may still update a mounted draft while its route is in the background.
  const isMountedDraft = useCallback(
    (owner: TopicDraft | TopicSubmissionAttempt) => {
      const id = 'draftId' in owner ? owner.draftId : owner.id;
      return (
        mounted.current &&
        draftRef.current?.id === id &&
        siteSessionIdentityKey(runtimeRef.current.sessions[owner.source]) === owner.identityKey
      );
    },
    [runtimeRef]
  );
  const showReconciledAttempt = useCallback(
    (receipt: TopicSubmissionAttempt) => {
      if (!isMountedDraft(receipt)) return;
      const completed = receipt.status === 'saved' || isAcceptedCreation(receipt.status);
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
    hasSavedDraft,
    flush: flushDraft,
    edited: markDraftEdited,
    restored: restoreDraftPersistence,
    restorationFailed: reportDraftRestorationFailure,
    conflict: reportDraftConflict,
    retire: retireDraft,
    reset: resetDraftPersistence,
    recordSnapshot,
    snapshotIssue
  } = useTopicDraftPersistence({
    getDraft: () => draftRef.current,
    isMounted: () => mounted.current,
    completedSubmissionId: (value) =>
      completedSubmission.current?.draftId === value.id ? completedSubmission.current.id : undefined,
    onSaved: (site) => markDraftSite(site, true)
  });

  const session = source ? runtime.sessions[source] : null;
  const identityKey = session ? siteSessionIdentityKey(session) : '';
  const enabled = Boolean(source && runtime.enabledSources.includes(source));
  const sessionEpoch = source ? runtime.sessionEpochs[source] : 0;
  // Picking an attachment can pause the app without leaving its editor. A publish or discard must stay in the foreground.
  const editorVisit = useScopedVisit(
    active ? JSON.stringify([source, identityKey, target, sessionEpoch, enabled]) : null
  );
  const actionVisit = useScopedVisit(
    pageFocused && runtime.appActive ? JSON.stringify([editorVisit.scope, draft?.id]) : null
  );
  const ownsFocus = useCallback(
    () => actionVisit.isCurrent() && focusManager.isFocused() && isRouteFocused?.() !== false,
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
    if (draft?.edit && savedThisRevision(draft, attempt) && pageFocused && enabled && draft.identityKey === identityKey)
      onEdited?.(draft.source, draft.edit.topicId);
  }, [attempt, draft, pageFocused, enabled, identityKey, onEdited]);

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
        if (signal?.aborted || siteSessionIdentityKey(current.sessions[site]) !== ownerKey) return false;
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
  const change = useCallback(
    (update: (current: TopicDraft) => TopicDraft): void | false => {
      const current = draftRef.current;
      if (
        !current ||
        !canChangeDraft() ||
        siteSessionIdentityKey(runtimeRef.current.sessions[current.source]) !== current.identityKey
      )
        return false;
      const next = update(current);
      if (next === current) return;
      installDraft({ ...next, revision: current.revision + 1, updatedAt: Date.now() });
      markDraftEdited();
      setErrors(NO_ERRORS);
    },
    [canChangeDraft, installDraft, runtimeRef, markDraftEdited]
  );

  const acceptSnapshot = useCallback(
    (snapshot: ComposerSnapshot, draftId?: string) => {
      const current = draftRef.current;
      if (!current || (draftId && current.id !== draftId)) return;
      recordSnapshot(current.id, snapshot.validationIssues);
      if (snapshot.revision === 0) {
        if (current.edit || current.mode === snapshot.mode) return;
        if (!hasSavedDraft(current.id) && current.revision === 0) {
          installDraft({ ...current, mode: snapshot.mode });
          return;
        }
        installDraft({
          ...current,
          mode: snapshot.mode,
          revision: current.revision + 1,
          updatedAt: Date.now()
        });
        markDraftEdited();
        return;
      }
      const contentChanged =
        current.body !== snapshot.markdown ||
        !sameDraftItems(current.pendingNodeSeekPolls, snapshot.pendingNodeSeekPolls);
      if (!contentChanged && current.mode === snapshot.mode) return;
      const next = {
        ...current,
        body: snapshot.markdown,
        mode: snapshot.mode,
        pendingNodeSeekPolls: snapshot.pendingNodeSeekPolls,
        revision: current.revision + 1,
        updatedAt: Date.now()
      };
      const saved = completedSubmission.current;
      installDraft(
        saved && saved.draftId === current.id && saved.revision === current.revision
          ? applyTopicEditReceipt(next, saved)
          : next
      );
      markDraftEdited();
      if (contentChanged)
        setErrors((previous) => {
          if (previous === NO_ERRORS) return previous;
          const next = { ...previous };
          delete next.body;
          delete next.poll;
          return Object.keys(next).length ? next : NO_ERRORS;
        });
    },
    [hasSavedDraft, installDraft, markDraftEdited, recordSnapshot]
  );

  const flush = useCallback(
    (purpose?: 'travel' | 'discard') => {
      const draft = draftRef.current;
      const editor = editorRef.current;
      const capture = editor
        ? async () => {
            try {
              return await editor.requestSnapshot();
            } catch (cause) {
              if (!purpose || !(cause instanceof ComposerNotReadyError) || draftRef.current?.id !== draft?.id)
                throw cause;
              if (purpose === 'discard') return;
              // An embedded document can accept input before its READY reaches the native host.
              try {
                return await editor.requestCloseSnapshot(new AbortController().signal);
              } catch (closeError) {
                if (
                  draftRef.current?.id !== draft?.id ||
                  !(await confirmOnCurrentRoute(
                    '无法确认最新正文',
                    '继续将使用已确认的本机草稿，编辑器内最后的输入可能尚未保存。',
                    '使用已确认草稿继续',
                    '留在编辑器'
                  ))
                )
                  throw closeError;
              }
            }
          }
        : undefined;
      return flushDraft({ capture, accept: acceptSnapshot });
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
        const key = siteSessionIdentityKey(runtime.sessions[site]);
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
        (isRouteFocused?.() ?? true) &&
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
          !reported && (await forumResponseAccountFailure(value.source, input, response, init?.signal ?? undefined));
        if (reason && !reported && !init?.signal?.aborted) {
          try {
            assertOwner(value, ticket);
          } catch {
            return response;
          }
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
          siteSessionIdentityKey(runtimeRef.current.sessions[source]) === identityKey,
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
      Boolean(session?.canWrite) &&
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
          siteSessionIdentityKey(runtimeRef.current.sessions[current.source]) === current.identityKey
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
          !runtimeRef.current.sessions.linuxdo.canWrite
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

  const {
    hasAttachmentWork,
    pendingUpload,
    waitForUploads,
    attachmentPhase,
    attachmentProgress,
    isAttachmentUploadInProgress,
    cancelAttachmentUpload,
    uploadFiles,
    pickAttachments,
    removeAttachment
  } = useTopicAttachmentUploadController({
    active,
    owner: { source, identityKey, target, sessionEpoch, enabled },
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
    installDraft,
    persist,
    flush,
    change,
    setError,
    requestAccess,
    captureLinuxDoVerification,
    confirmOnCurrentRoute
  });

  useLayoutEffect(() => {
    if (remoteLift) validateRemoteLift(remoteLift.request);
  }, [draft, enabled, identityKey, pageFocused, remoteLift, sessionEpoch, target, validateRemoteLift]);

  const retirePublishedDraft = useCallback(
    (value: TopicDraft, leaving = false) => {
      retainBaseline(null);
      retireDraft(value.id);
      if (leaving) return;
      installDraft(emptyTopicDraft(value.source, value.identityKey));
      resetDraftPersistence('fresh');
      markDraftSite(value.source, false);
    },
    [installDraft, markDraftSite, resetDraftPersistence, retainBaseline, retireDraft]
  );

  const wasFocusedRef = useRef(pageFocused);
  const refocusReceiptRunRef = useRef(0);
  useEffect(() => {
    const regained = pageFocused && !wasFocusedRef.current;
    wasFocusedRef.current = pageFocused;
    if (!pageFocused) {
      refocusReceiptRunRef.current += 1;
      return;
    }
    if (!regained || loading || operationSubmitting()) return;
    const currentDraft = draftRef.current;
    if (
      !source ||
      !identityKey ||
      identityKey.endsWith(':anonymous') ||
      !currentDraft ||
      currentDraft.source !== source ||
      currentDraft.identityKey !== identityKey
    )
      return;
    const checkedTarget = topicDraftTarget(currentDraft);
    const checkedDraftId = currentDraft.id;
    const runId = ++refocusReceiptRunRef.current;
    void readTopicSubmissionAttempt(source, identityKey, checkedTarget)
      .then((persisted) => {
        if (
          !mounted.current ||
          refocusReceiptRunRef.current !== runId ||
          operationSubmitting() ||
          sourceRef.current !== source ||
          siteSessionIdentityKey(runtimeRef.current.sessions[source]) !== identityKey
        )
          return;
        const liveDraft = draftRef.current;
        if (!liveDraft || liveDraft.id !== checkedDraftId || topicDraftTarget(liveDraft) !== checkedTarget) return;
        const currentAttempt = attemptRef.current;
        if (isUnresolvedSubmission(persisted)) {
          if (
            currentAttempt?.id !== persisted.id ||
            currentAttempt.status !== persisted.status ||
            currentAttempt.result?.message !== persisted.result?.message
          )
            installAttempt(persisted);
          return;
        }
        if (persisted?.draftId !== liveDraft.id) {
          if (!isUnresolvedSubmission(currentAttempt)) return;
          const staleMessage = currentAttempt.result?.message;
          installAttempt(null);
          setError((previous) =>
            previous === REVIEW_SUBMISSION_MESSAGE || (staleMessage && previous === staleMessage) ? '' : previous
          );
          if (hasBaseline(liveDraft)) reloadContext();
          return;
        }
        if (currentAttempt?.id === persisted.id && currentAttempt.status === persisted.status) return;
        const savedOtherRevision = persisted.status === 'saved' && persisted.revision !== liveDraft.revision;
        if (savedOtherRevision && liveDraft.edit?.confirmedAttemptId === persisted.id) {
          if (isUnresolvedSubmission(currentAttempt)) installAttempt(null);
          return;
        }
        if (persisted.status === 'partial' || savedOtherRevision) {
          const updated = applyTopicEditReceipt(liveDraft, persisted);
          if (updated !== liveDraft) installDraft(updated);
        }
        showReconciledAttempt(persisted);
        if (isAcceptedCreation(persisted.status) && liveDraft.revision === persisted.revision)
          retirePublishedDraft(liveDraft);
      })
      .catch(() => undefined);
  }, [
    identityKey,
    hasBaseline,
    retirePublishedDraft,
    installAttempt,
    installDraft,
    loading,
    operationSubmitting,
    pageFocused,
    reloadContext,
    runtimeRef,
    showReconciledAttempt,
    source,
    sourceRef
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
    attachmentPhase === 'uploading' && actionVisit.scope !== null ? actionVisit : null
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

  const submit = useCallback(async () => {
    if (!ownsFocus() || hasAttachmentWork() || loading || currentRemoteLift.current) return;
    if (editTopicId && (!editContext || savedThisRevision(draftRef.current, attempt))) return;
    const run = beginOperation('submitting');
    if (!run) return;
    const showVerification = captureLinuxDoVerification();
    setError('');
    const dispatchState: RequestDispatchState = { mayHaveSent: false };
    let owner = editTopicId ? null : draftRef.current;
    let recorded: TopicSubmissionAttempt | undefined;
    let received: TopicSubmissionReceipt | undefined;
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
      const issue = sendsBody ? snapshotIssue(value.id) : undefined;
      if (issue) validation.body = issue;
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
      if (editing) {
        if (
          value.source === 'nodeseek' &&
          value.rank === 255 &&
          value.edit?.original.rank !== 255 &&
          !(await confirmOnCurrentRoute('改为私有帖子', '原站将收取 10 鸡腿。', '确认保存'))
        )
          return;
        if (
          value.additionalReward &&
          !(await confirmOnCurrentRoute('确认追加悬赏', `本次将追加 ${value.additionalReward} 妖晶。`, '确认保存'))
        )
          return;
        if (value.source === 'linuxdo' && value.edit) {
          assertCurrent();
          editing = await readEditContext(value.source, value.identityKey, value.edit.topicId);
        }
      } else {
        if (value.source === 'linuxdo') {
          const latestTags = await searchLinuxDoTopicTags({
            ...access,
            categoryId: value.categoryId,
            selectedTags: value.tags,
            query: ''
          });
          assertCurrent();
          if (latestTags.forbidden || latestTags.forbiddenMessage) {
            setErrors({ tags: latestTags.forbiddenMessage || `此标签不可使用：${latestTags.forbidden}` });
            return;
          }
          if (latestTags.requiredGroup) {
            setErrors({
              tags: `请从${latestTags.requiredGroup.name || '要求的标签组'}选择至少 ${latestTags.requiredGroup.minCount} 个标签`
            });
            return;
          }
        }
        if (
          value.source === 'nodeseek' &&
          value.categoryId === 'inside' &&
          !(await confirmOnCurrentRoute(
            '发布到内版',
            `本次发布将收取 ${rules.source === 'nodeseek' ? rules.insideFee : 5} 鸡腿。`,
            '确认发布'
          ))
        )
          return;
        if (value.source === 'yaohuo') {
          const amount =
            value.kind === 'gift'
              ? value.gift.total
              : value.kind === 'poll' && value.poll.giftEnabled
                ? value.poll.total
                : value.kind === 'normal'
                  ? value.reward
                  : '';
          if (
            amount &&
            !(await confirmOnCurrentRoute('确认发布金额', `本帖包含 ${amount} 妖晶的悬赏或派币设置。`, '确认发布'))
          )
            return;
        }
      }
      if (value.source === 'linuxdo' && (!editing || !hasLinuxDoTopicMetadataConflict(value, editing))) {
        const originalTags = value.edit?.original.tags ?? [];
        const newTags = value.tags.filter((tag) => !tag.id && !originalTags.some((known) => sameTopicTag(tag, known)));
        for (const tag of newTags) {
          assertCurrent();
          const latest = await searchLinuxDoTopicTags({
            ...access,
            categoryId: value.categoryId,
            query: tag.name,
            selectedTags: value.tags
          });
          assertCurrent();
          const match = latest.tags.find((known) => sameTopicTag(tag, known));
          if (latest.forbidden || latest.forbiddenMessage || match) {
            setErrors({
              tags:
                latest.forbiddenMessage ||
                (latest.forbidden || match?.disabled
                  ? match?.disabledReason || `此标签不可使用：${tag.name}`
                  : `标签「${match?.name}」已存在，请从原站结果重新选择`)
            });
            return;
          }
        }
      }
      assertCurrent();
      const submission: TopicSubmissionAttempt = {
        id: identifier(),
        source: value.source,
        identityKey: value.identityKey,
        ...(editing ? { target: topicDraftTarget(value) } : {}),
        ...(editing && value.additionalReward ? { additionalReward: value.additionalReward } : {}),
        draftId: value.id,
        revision: value.revision,
        startedAt: Date.now(),
        status: 'sending'
      };
      await beginTopicSubmissionAttempt(submission);
      recorded = submission;
      installAttempt(submission);
      let body = value.body;
      if (value.source === 'nodeseek' && (!editing || value.pendingNodeSeekPolls.length)) {
        body = await materializePendingNodeSeekPolls({
          content: body,
          polls: value.pendingNodeSeekPolls,
          identityKey: value.identityKey,
          assertCurrent,
          confirmReplacement: () =>
            editing
              ? confirmOnCurrentRoute('投票已有创建记录', '修改后的投票会创建新对象，继续？', '继续保存')
              : confirmOnCurrentRoute('投票已有创建记录', '修改后的投票会创建一个新对象，继续？', '继续发布'),
          notify: runtimeRef.current.notify,
          createPoll: async (poll, options) => {
            const response = await nodeSeekTopicActions.createPoll({ poll })({
              fetcher: withRequestBeforeSend(access.accountFetcher, assertCurrent, options.dispatchState),
              userAgent: access.userAgent
            });
            await options.persistResult(response);
            assertCurrent();
            return response;
          }
        });
      }
      assertCurrent();
      const fetcher = withRequestBeforeSend(access.fetcher, assertCurrent);
      let acknowledged: TopicSubmissionAttempt = submission;
      let result: CreateTopicResult | TopicEditResult;
      if (editing) {
        const options = { draft: { ...value, body }, fetcher, userAgent: access.userAgent };
        result = await saveTopicEdit({
          ...options,
          context: editing,
          checkpoint: (fields) => checkpointTopicEdit(submission, fields, normalizedTopicEditInput(sentDraft, fields))
        });
        if (result.status === 'saved') {
          result = { ...result, confirmed: { ...topicEditChanges(options.draft), ...result.confirmed } };
        }
        acknowledged = { ...submission, normalizedFrom: normalizedTopicEditInput(value, result.confirmed) };
      } else {
        const options = { input: { draft: value, body }, fetcher, userAgent: access.userAgent };
        result = await publishTopic(options);
      }

      received = result;
      if (result.status === 'posted') {
        const source = value.source;
        void queryClient.invalidateQueries({ queryKey: [...forumQueryKeys.source(source), 'feed'] });
        void queryClient.invalidateQueries({
          queryKey: [...forumQueryKeys.source('all'), 'feed'],
          predicate: ({ queryKey }) => {
            const filters = queryKey[3];
            return (
              !isRecord(filters) ||
              typeof filters.enabledSources !== 'string' ||
              filters.enabledSources.split(',').includes(source)
            );
          }
        });
      }
      const receipt = topicSubmissionWithReceipt(acknowledged, result);
      const published = isAcceptedCreation(result.status);
      const completed = published || result.status === 'saved';
      if (completed) completedSubmission.current = receipt;
      if (!(await settleTopicSubmissionAttempt(acknowledged, result))) {
        showReconciledAttempt(await readReconciledAttempt(acknowledged));
        return;
      }
      if (completed) {
        const current = draftRef.current;
        if (current?.id === value.id ? current.revision === value.revision : published)
          await Promise.allSettled(value.attachments.map((file) => removeTopicDraftAttachmentFile(sentDraft, file)));
        if (draftRef.current?.id === value.id && draftRef.current.revision > value.revision) {
          if (editing) await applyConfirmedEdit(value, receipt);
          await flushDraft({ accept: acceptSnapshot });
        }
      } else if (editing) await applyConfirmedEdit(value, receipt);
      if (!isMountedDraft(value)) return;
      installAttempt(receipt);
      if (result.status === 'saved') runtimeRef.current.notify(result.message);
      else if (published) {
        const canNavigate = ownsFocus() && runtimeRef.current.enabledSources.includes(value.source);
        if (draftRef.current?.revision === value.revision) retirePublishedDraft(value, canNavigate);
        if (!canNavigate) return;
        runtimeRef.current.notify(result.message);
        if (result.status === 'posted' && result.topic) onPosted(result.topic);
        else onAccepted();
      } else {
        setError(result.message);
        if ('verificationRequired' in result && result.verificationRequired) showVerification(value, result.message);
      }
    } catch (cause) {
      if (recorded) {
        showReconciledAttempt(await receiptAfterFailure(recorded, dispatchState.mayHaveSent, cause, received));
      } else if (owner && ownsFocus() && isMountedDraft(owner)) setError(errorMessage(cause));
      if (
        owner?.source === 'linuxdo' &&
        !received &&
        sourceErrorFromUnknown('linuxdo', cause).kind === 'verification-required'
      )
        showVerification(owner, errorMessage(cause));
    } finally {
      releaseOperation(run);
    }
  }, [
    loading,
    hasAttachmentWork,
    currentRemoteLift,
    retirePublishedDraft,
    editTopicId,
    editContext,
    attempt,
    beginOperation,
    captureLinuxDoVerification,
    flush,
    applyConfirmedEdit,
    confirmOnCurrentRoute,
    context,
    snapshotIssue,
    requestAccess,
    assertOwner,
    readEditContext,
    runtimeRef,
    showReconciledAttempt,
    flushDraft,
    acceptSnapshot,
    ownsFocus,
    isMountedDraft,
    installAttempt,
    onPosted,
    onAccepted,
    queryClient,
    releaseOperation
  ]);

  const acknowledgeUnknown = useCallback(async () => {
    if (
      !ownsFocus() ||
      operationSubmitting() ||
      !attempt ||
      !(await confirmOnCurrentRoute(
        editTopicId ? '确认未保存的部分' : '确认没有发布成功',
        editTopicId
          ? '请在原站核对剩余修改和追加悬赏，确认未生效后才解除再次保存限制。已确认保存的字段不会重发。'
          : '请先在原站核对。确认未发布后，才解除本稿的再次发布限制。',
        editTopicId ? '已核对，未保存' : '已核对，未发布'
      ))
    )
      return;
    if (!ownsFocus()) return;
    const run = beginOperation('travel');
    if (!run) return;
    const ownsAccount = () =>
      draftRef.current?.source === attempt.source &&
      siteSessionIdentityKey(runtimeRef.current.sessions[attempt.source]) === attempt.identityKey;
    try {
      if (!ownsAccount()) throw new Error('站点或账号已变化，请重新核对当前草稿');
      if (editTopicId) {
        // Keep the durable checkpoint until its confirmed baseline is safely in the draft.
        const recorded = await readTopicSubmissionAttempt(attempt.source, attempt.identityKey, target);
        if (!ownsFocus()) return;
        if (recorded?.id !== attempt.id) throw new Error('保存记录已变化，请重新进入后核对');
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
  }, [
    attempt,
    ownsFocus,
    confirmOnCurrentRoute,
    hasBaseline,
    runtimeRef,
    editTopicId,
    target,
    flush,
    applyConfirmedEdit,
    operationSubmitting,
    beginOperation,
    installAttempt,
    showReconciledAttempt,
    reloadContext,
    releaseOperation
  ]);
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
        siteSessionIdentityKey(runtimeRef.current.sessions[owner.source]) !== owner.identityKey
      )
        throw new Error('站点或账号已变化，请重新确认后重试');
      const value = await flush('discard');
      if (!value || !ownsFocus()) return;
      if (
        hasSavedDraft(value.id) &&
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
          onAccepted();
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
    hasSavedDraft,
    hasAttachmentWork,
    retainBaseline,
    installDraft,
    markDraftSite,
    resetDraftPersistence,
    onAccepted,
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

  const runLinuxDoEditorService = async <T>(
    run: (access: Awaited<ReturnType<typeof requestAccess>>, draft: TopicDraft) => Promise<T>,
    unavailable = '当前站点不支持模板'
  ) => {
    const value = draftRef.current;
    if (!value || value.source !== 'linuxdo') throw new Error(unavailable);
    const showVerification = captureLinuxDoVerification();
    const access = await requestAccess(value);
    try {
      return await run(access, value);
    } catch (cause) {
      if (sourceErrorFromUnknown('linuxdo', cause).kind === 'verification-required')
        showVerification(value, errorMessage(cause), access.ticket);
      throw cause;
    }
  };
  const editorServices = {
    loadYaohuoEmoji: (category: string, signal?: AbortSignal) =>
      loadYaohuoEmoji(category, runtimeRef.current.fetcher, signal),
    useTemplate: (id: string) => runLinuxDoEditorService((access) => recordLinuxDoTemplateUse({ ...access, id })),
    loadTemplates: () => runLinuxDoEditorService(fetchLinuxDoTemplates),
    loadPollCapabilities: () =>
      runLinuxDoEditorService(async (access, value) => {
        const { identityKey, sessionEpoch } = access.ticket;
        const rules = await queryClient.fetchQuery(
          linuxDoPollCapabilitiesQuery(identityKey, sessionEpoch, ({ signal }) =>
            fetchLinuxDoPollCapabilities({ ...access, signal, expectedIdentityKey: identityKey })
          )
        );
        assertOwner(value, access.ticket);
        return rules;
      }, '当前站点不支持 LinuxDo 投票配置'),
    resolveUpload: (shortUrl: string) =>
      runLinuxDoEditorService((access) => resolveLinuxDoUpload({ ...access, shortUrl }), '当前站点不支持该附件')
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
    attachmentPhase,
    attachmentProgress,
    isAttachmentUploadInProgress,
    cancelAttachmentUpload,
    error,
    contextError: contextFailure.kind === 'none' ? '' : contextFailure.message,
    contextAccountAction:
      contextFailure.kind === 'login' || contextFailure.kind === 'verification' ? contextFailure.kind : undefined,
    errors,
    saveStatus,
    attempt,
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
    pickAttachments,
    uploadFiles,
    removeAttachment,
    insertMarkup,
    editorServices,
    reloadContext,
    retryDraft,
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
        setError(errorMessage(cause));
      }
    },
    rebaseEdit: async () => {
      if (!editContext || isUnresolvedSubmission(attempt)) return false;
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

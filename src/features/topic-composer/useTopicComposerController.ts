import { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Topic } from '@/domain/forum/models';
import { isTopicCreationSource } from '@/domain/forum/sourceCatalog';
import { accountSessionIdentityKey, confirmedAccountIdentityKey } from '@/domain/session/siteSessionState';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import type { ComposerSnapshot } from '@/domain/forum/structuredComposer';
import {
  applyTopicCategory,
  hasTopicEditChanges,
  topicEditChanges,
  topicEditConflict,
  topicDraftTarget,
  type TopicComposerIntent,
  type TopicDraft,
  type TopicDraftAttachment,
  type TopicEditContext,
  type TopicCreationContext,
  type TopicCreationSource,
  type TopicSubmissionAttempt,
  type TopicTagSearchResult
} from '@/domain/forum/topicComposer';
import {
  sameTopicSubmission,
  isUnresolvedSubmission,
  isCompletedSubmission,
  restoredSubmission,
  manualSubmissionOutcome
} from '@/domain/forum/topicDraftState';
import { YaohuoEditPasswordRequired } from '@/domain/forum/yaohuoTopicManagement';
import { errorMessage } from '@/platform/network/errors';
import { withRequestBeforeSend, RequestCanceledError, type Fetcher } from '@/platform/network/request';
import { classifyForumSessionResponse, reportForumSessionFailure } from '@/sources/sessionFailure';
import {
  readCreationDraftTime,
  saveLastTopicCreationSource,
  readLastTopicCreationSource,
  acknowledgeTopicSubmissionAttempt,
  readTopicSubmissionAttempt
} from '@/platform/persistence/topicDrafts';
import { removeTopicDraftAttachmentFile } from '@/platform/media/topicDraftAttachments';
import { forumQueryKeys } from '@/platform/query/serverState';
import { invalidateTopicLists } from '@/forum/topicViews';
import { linuxDoPollCapabilitiesQuery, readLinuxDoPollCapabilities } from '@/forum/linuxDoPollCapabilities';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';

import {
  loadYaohuoEmoji,
  fetchLinuxDoTemplates,
  recordLinuxDoTemplateUse,
  loadLinuxDoEditorPollRules,
  resolveLinuxDoUpload
} from '@/sources/composerGateway';
import { loadTopicCreationRules, searchLinuxDoTopicTags } from '@/sources/topicPublishing';
import { AppDialog } from '@/ui/controls/appDialog';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useScopedVisit, useOwnerSignal, subscribeBackground } from '@/ui/hooks/useScopedVisit';
import { linuxDoComposerServices } from '@/ui/composer/linuxDoComposerServices';
import { ComposerNotReadyError } from '@/ui/composer/composerDocumentLifecycle';
import type { StructuredReplyComposerHandle } from '@/ui/composer/StructuredReplyComposer';
import { useTopicComposerOperation } from './useTopicComposerOperation';
import { refreshEditedTopic } from './refreshEditedTopic';
import { readEmojiCatalogOnce } from '@/forum/emojiCatalog';
import { useTopicAttachmentUploadController, type UploadReceipt } from './useTopicAttachmentUploadController';
import { useTopicDraftContext } from './useTopicDraftContext';
import { useTopicDraftHydration } from './useTopicDraftHydration';
import { useUntouchedTopicEditRebase } from './useUntouchedTopicEditRebase';
import {
  type TopicDelivery,
  useTopicDraftAutosave,
  useTopicDraftPersistence,
  TopicDraftConflictError
} from './useTopicDraftPersistence';
import {
  type TopicBodyIssue,
  type TopicSubmissionOutcome,
  submitTopicDraft,
  submissionReviewPrompt,
  topicSubmissionConfirmations,
  validateTopicSubmission,
  linuxDoSubmissionTagIssue
} from './topicSubmission';
import type { TopicComposerRouteRuntimeValue } from './TopicComposerRouteRuntime';

type Site = TopicCreationSource;
type Ticket = WritableSessionTicket;
type Input = {
  runtime: TopicComposerRouteRuntimeValue;
  intent: TopicComposerIntent;
  active: boolean;
  subscribeRouteLeave?: (end: () => void) => () => void;
  isRouteFocused: () => boolean;
  onPosted: (topic: Topic) => void;
  closeEditor: () => void;
};
const changed = '站点或账号已变化，请重新确认后重试';
const unsupported = '编辑器不可用，请稍后重试';

function useDraftSite(runtime: TopicComposerRouteRuntimeValue, intent: TopicComposerIntent) {
  const [chosen, setSource] = useState<Site | null>(() =>
    intent.kind === 'create' ? (intent.initialSource ?? null) : null
  );
  const source = intent.kind === 'edit' ? intent.source : chosen;
  const session = source && runtime.sessions[source];
  const identityKey = session ? accountSessionIdentityKey(session) : '';
  const editTopicId = intent.kind === 'edit' ? intent.topicId : undefined;
  const target = editTopicId ? 'edit:' + editTopicId : 'create';
  const { sessions, enabledSources } = runtime;
  const [savedOwners, setSavedOwners] = useState<Partial<Record<Site, string>>>({});
  const mark = useCallback(({ source, identityKey }: Pick<TopicDraft, 'source' | 'identityKey'>, saved: boolean) => {
    setSavedOwners((prior) => {
      const next = saved ? identityKey : undefined;
      if (prior[source] === next || (!saved && prior[source] !== identityKey)) return prior;
      return { ...prior, [source]: next };
    });
  }, []);
  const candidates = enabledSources.filter(isTopicCreationSource).map((site) => ({
    site,
    owner: confirmedAccountIdentityKey(sessions[site])
  }));
  const draftSites = Object.fromEntries(
    candidates.map(({ site, owner }) => [site, !!owner && savedOwners[site] === owner])
  );
  const owners = JSON.stringify(candidates);
  useEffect(() => {
    if (editTopicId) return;
    let current = true;
    const sites: typeof candidates = JSON.parse(owners);
    const last = readLastTopicCreationSource().catch(() => null);
    const times = sites.map(({ site, owner }) => (owner ? readCreationDraftTime(site, owner).catch(() => null) : null));
    void Promise.all([last, Promise.all(times)]).then(([preferred, edits]) => {
      if (!current) return;
      let latest = 0;
      let recent: Site | undefined;
      sites.forEach(({ site, owner }, index) => {
        if (!owner) return;
        const time = edits[index];
        mark({ source: site, identityKey: owner }, time != null);
        if (time && (time > latest || (time === latest && site === preferred))) {
          latest = time;
          recent = site;
        }
      });
      const fallback = sites.find(({ site }) => site === preferred) ?? sites[0];
      setSource((selected) => selected ?? recent ?? fallback?.site ?? null);
    });
    return () => {
      current = false;
    };
  }, [editTopicId, owners, mark]);
  return { source, session, identityKey, target, editTopicId, mark, draftSites, setSource };
}

export function useTopicComposerController(input: Input) {
  const { intent, runtime, active, subscribeRouteLeave } = input;
  const site = useDraftSite(runtime, intent);
  const { source, session, identityKey, target, editTopicId } = site;
  const editing = intent.kind === 'edit';
  const enabled = !!source && runtime.enabledSources.includes(source);
  const sessionEpoch = source ? runtime.sessionEpochs[source] : 0;
  const editorScope = JSON.stringify([source, identityKey, target, sessionEpoch]);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const runtimeRef = useCommittedRef(runtime);
  const latest = useCommittedRef(input);
  const subscribe = useCallback(
    (end: () => void) => {
      const detach = subscribeRouteLeave?.(end),
        blur = subscribeBackground(end);
      return () => {
        detach?.();
        blur();
      };
    },
    [subscribeRouteLeave]
  );
  const foreground = active && runtime.appActive;
  const visit = useScopedVisit(foreground ? editorScope : null, subscribe);
  const signal = useOwnerSignal(visit.scope ? visit : null);
  const ownsFocus = useCallback(
    () => mounted.current && visit.isCurrent() && latest.current.isRouteFocused(),
    [visit, latest]
  );
  const editorRef = useRef<StructuredReplyComposerHandle | null>(null);
  const client = useQueryClient();
  const operation = useTopicComposerOperation(mounted);
  const [error, setError] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const issue = useRef<TopicBodyIssue | null>(null);
  const store = useTopicDraftPersistence(mounted, site.mark);
  const { draft, draftRef, attempt, retry: outstanding, getAttempt, installAttempt } = store;
  const getDraft = useCallback(() => draftRef.current, [draftRef]);
  // 本机草稿归属与会话凭证分开核对。离场后仍可结算有效会话，页面动作额外要求本次访问有效。
  const ownsSession = useCallback(
    (ticket?: Ticket) => {
      const r = runtimeRef.current;
      return (
        !!source &&
        accountSessionIdentityKey(r.sessions[source]) === identityKey &&
        r.sessionEpochs[source] === sessionEpoch &&
        (!ticket ||
          (ticket.identityKey === identityKey &&
            ticket.source === source &&
            ticket.sessionEpoch === sessionEpoch &&
            r.isWritableSessionTicketCurrent(ticket)))
      );
    },
    [runtimeRef, source, identityKey, sessionEpoch]
  );
  const isLocalOwner = useCallback(
    (value: TopicDraft, ticket?: Ticket) =>
      mounted.current &&
      source === value.source &&
      target === topicDraftTarget(value) &&
      identityKey === value.identityKey &&
      runtimeRef.current.enabledSources.includes(source) &&
      ownsSession(ticket),
    [runtimeRef, source, identityKey, target, ownsSession]
  );
  const ownsVisibleDraft = useCallback(
    (value: TopicDraft, ticket?: Ticket) => getDraft()?.id === value.id && isLocalOwner(value, ticket),
    [getDraft, isLocalOwner]
  );
  // 同账号重新登录后仍可同步本稿的回执。仅原访问和原凭证可触发跳转。
  const currentDraftOwner = useCommittedRef(ownsVisibleDraft);
  function acceptsReceipt(value: TopicDraft, receipt: TopicSubmissionAttempt) {
    const current = getAttempt();
    return currentDraftOwner.current(value) && (!current || sameTopicSubmission(current, receipt));
  }
  function assertOwner(value: TopicDraft, ticket?: Ticket) {
    if (!ownsVisibleDraft(value, ticket)) throw new Error(changed);
  }
  const canRead = foreground && enabled && !!session && !!confirmedAccountIdentityKey(session);

  function display(record: TopicSubmissionAttempt | null) {
    installAttempt(record);
    setError(record && !isCompletedSubmission(record.status) ? (record.result?.message ?? '请先核对上次提交结果') : '');
  }
  async function readEditContext(
    site: Site,
    owner: string,
    topicId: string,
    signal: AbortSignal,
    verifiedEpoch?: number
  ) {
    const r = runtimeRef.current;
    const value = await r.getTopicEditContext({
      source: site,
      identityKey: owner,
      topicId,
      userAgent: r.getUserAgent(site),
      signal
    });
    if (
      value.source !== site ||
      value.topicId !== topicId ||
      value.identityKey !== owner ||
      signal.aborted ||
      r.sessionEpochs[site] !== (verifiedEpoch ?? sessionEpoch)
    )
      throw new Error(changed);
    return value;
  }
  const rules = useTopicDraftContext({
    source,
    identityKey,
    target,
    draft,
    sessionEpoch,
    canRead,
    getDraft,
    async readRules(value, signal) {
      const r = runtimeRef.current;
      if (value.edit) {
        const editing = await readEditContext(value.source, value.identityKey, value.edit.topicId, signal);
        await lift.reconcileRules(value, editing, signal);
        return { context: editing.rules, editing };
      }
      const context = await loadTopicCreationRules(
        value.source,
        { fetcher: r.fetcher, userAgent: r.getUserAgent(value.source), signal },
        () => r.getLinuxDoTopicCreationContext({ source: 'linuxdo', signal })
      );
      return { context, editing: null };
    },
    async readEmojis(signal) {
      return readEmojiCatalogOnce(client, runtimeRef.current.getEmojiUrls, signal);
    },
    rulesReady(value, context) {
      if (
        !value.edit &&
        ownsFocus() &&
        ownsVisibleDraft(value) &&
        context.source === value.source &&
        (context.source !== 'linuxdo' || context.canCreateTopic !== false) &&
        context.categories.some((category) => category.canCreate !== false)
      ) {
        void saveLastTopicCreationSource(value.source).catch(() => {
          if (ownsFocus() && ownsVisibleDraft(value)) setError('未能保存上次发帖站点');
        });
      }
      const id = context.defaultCategoryId;
      if (id && getDraft()?.id === value.id) void selectCategory(id, context, 'default');
    }
  });
  const { context, editContext } = rules;
  const lift = useUntouchedTopicEditRebase({
    isMounted: () => mounted.current,
    ownsFocus,
    epoch: (site) => runtimeRef.current.sessionEpochs[site],
    ownsDraft: ownsVisibleDraft,
    getDraft,
    installAttempt,
    installRebasedDraft: (value, stored) => store.restored(value, stored, 'remote'),
    showReconciledAttempt: display,
    onStorageConflict: store.conflict,
    onRestoredEdit: rules.installRestoredEdit,
    onRestorationFailure: store.restorationFailed,
    setError
  });
  function acceptSnapshot(snapshot: ComposerSnapshot, draftId?: string) {
    const next = store.acceptSnapshot(snapshot, draftId);
    if (!next) return;
    const value = next.draft;
    const problem = snapshot.validationIssues[0];
    issue.current = problem
      ? { message: problem.message, body: value.body, polls: value.pendingNodeSeekPolls, draftId: value.id }
      : null;
    if (next.changedBody)
      setErrors((old) => {
        const copy = { ...old };
        delete copy.body;
        delete copy.poll;
        return copy;
      });
  }
  async function sync(purpose: 'draft' | 'replace' | 'travel' = 'draft') {
    const editor = editorRef.current;
    if (!editor) return;
    if (editor.hasPendingImageInsert?.()) throw new Error('图片正在插入，请稍候');
    await editor.requestSnapshot().catch(async (cause) => {
      const close = signal();
      if (!close || purpose === 'draft' || !(cause instanceof ComposerNotReadyError)) throw cause;
      try {
        return await editor.requestCloseSnapshot(close);
      } catch (reason) {
        if (
          purpose !== 'travel' ||
          !ownsFocus() ||
          !(await AppDialog.ask(
            '无法确认最新正文',
            '继续将使用已确认的本机草稿，最新输入可能丢失。',
            { text: '使用已确认草稿继续', style: 'destructive' },
            { signal: close, cancelLabel: '留在编辑器' }
          ))
        )
          throw reason;
      }
    });
  }
  const flush = async (purpose?: 'travel' | 'discard') => {
    if (purpose !== 'travel') return store.flush(sync);
    // A covered route can be removed along with the screen above it. It must still
    // collect and save the document, but cannot present a foreground-only prompt.
    if (!active && runtime.appActive) return store.flush(sync);
    if (!signal()) throw new RequestCanceledError();
    return store.flush(() => sync('travel'));
  };
  function change(update: (draft: TopicDraft) => TopicDraft, origin: 'user' | 'default' = 'user'): void | false {
    const current = getDraft();
    if (
      !current ||
      current.id !== draft?.id ||
      !ownsVisibleDraft(current) ||
      !operation.canChangeDraft() ||
      lift.currentRemoteLift.current
    )
      return false;
    const next = update(current);
    if (next === current) return;
    store.revise(next, origin === 'user');
    setErrors((prior) =>
      Object.fromEntries(Object.entries(prior).filter(([key]) => Reflect.get(next, key) === Reflect.get(current, key)))
    );
  }
  async function selectCategory(id: string, available: TopicCreationContext, origin: 'default' | 'user') {
    const value = getDraft();
    if (!value || value.categoryId === id || value.source !== available.source) return;
    if (
      origin === 'default' &&
      (value.edit || value.categoryId || (available.source === 'linuxdo' && available.canCreateTopic === false))
    )
      return;
    const category = available.categories.find((item) => item.id === id);
    if (!category || category.canCreate === false) return;
    const run = rules.beginCategory();
    try {
      await sync(origin === 'default' ? 'draft' : 'replace');
      const current = getDraft();
      if (!current || !ownsFocus() || !rules.ownsCategory(run, current.id) || current.categoryId !== value.categoryId)
        return;
      const next = applyTopicCategory(current, id, available);
      // A preset alone is not a user draft. Once edited, the category belongs
      // to a new durable revision just like any other change.
      if (origin === 'default' && !current.revision) store.installDraft(next);
      else change(() => next, origin);
    } catch (cause) {
      if (origin === 'default' && cause instanceof ComposerNotReadyError) return;
      if (ownsFocus() && ownsVisibleDraft(value) && rules.ownsCategory(run, value.id)) setError(errorMessage(cause));
    }
  }
  async function changeCategory(id: string) {
    if (context) await selectCategory(id, context, 'user');
  }
  async function insertMarkup(markup: string) {
    if (!editorRef.current) throw new Error(unsupported);
    await editorRef.current.insertMarkup(markup);
  }
  async function requestAccess(value: TopicDraft) {
    assertOwner(value);
    const r = runtimeRef.current;
    const ticket = await r.ensureWritableSession(value.source);
    assertOwner(value, ticket);
    await r.ensureNetworkProxyReady();
    assertOwner(value, ticket);
    const userAgent = r.getUserAgent(value.source);
    const observed: Fetcher = async (url, init) => {
      const response = await r.fetcher(url, init);
      const reason = await classifyForumSessionResponse(value.source, url, response, init?.signal ?? undefined);
      if (reason && ownsSession(ticket)) reportForumSessionFailure(reason, ticket, r);
      return response;
    };
    const fetcher = withRequestBeforeSend(observed, () => assertOwner(value, ticket));
    return { ticket, userAgent, fetcher };
  }
  const focusRef = useCommittedRef(ownsFocus);
  function offerWebsiteVerification(value: TopicDraft, message: string, ticket?: Ticket, hasFocus = ownsFocus) {
    const isCurrent = () => hasFocus() && ownsVisibleDraft(value, ticket);
    if (isCurrent()) void runtimeRef.current.openAccount(value.source, message, { kind: 'website', isCurrent });
  }
  async function saveAttachments(owner: TopicDraft, receipt?: UploadReceipt) {
    let value = getDraft();
    if (!value || value.id !== owner.id) throw new Error(changed);
    const before = value;
    if (receipt) {
      const { file, patch } = receipt;
      value = store.revise(
        {
          ...value,
          attachments: value.attachments.map((item) => (item.uri === file.uri ? { ...item, ...patch } : item))
        },
        false
      );
    }
    try {
      await store.persist(value);
    } catch (cause) {
      if (receipt?.patch.status === 'uploading' && getDraft() === value) store.installDraft(before);
      throw cause;
    }
  }
  const files = useTopicAttachmentUploadController({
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
    operationIdle: operation.isIdle,
    saveAttachments,
    flushBeforePick(insertionOwner) {
      if (insertionOwner === 'panel') return flush();
      // The toolbar owns the current placeholder. Snapshot the text before picking,
      // while keeping travel and other actions blocked until insertion settles.
      return store.flush(async () => {
        await editorRef.current?.requestSnapshot();
      });
    },
    addAttachment: (file) => change((value) => ({ ...value, attachments: [...value.attachments, file] })),
    setError,
    requestAccess,
    captureLinuxDoVerification: () => (value, message, ticket) =>
      offerWebsiteVerification(value, message, ticket, () => focusRef.current())
  });
  // An already open local draft survives a temporary account recheck. Never hydrate another
  // account's creation draft from an unverified identity.
  const draftOwner =
    editing || draft?.identityKey === identityKey
      ? identityKey
      : (session && confirmedAccountIdentityKey(session)) || '';
  const hydration = useTopicDraftHydration({
    scope: {
      source,
      identityKey: draftOwner,
      target,
      editTopicId
    },
    sessionEpoch,
    getDraft,
    waitForPendingUpload: files.pendingUpload,
    flush: () => (ownsFocus() ? flush('travel') : store.flush()),
    persist: store.persist,
    readEditContext,
    captureEditVerification(owner) {
      return {
        isCurrent: () =>
          mounted.current &&
          accountSessionIdentityKey(runtimeRef.current.sessions[owner.source]) === owner.identityKey &&
          runtimeRef.current.sessionEpochs[owner.source] === owner.sessionEpoch,
        open: (message, recovery) => runtimeRef.current.openAccount(owner.source, message, recovery)
      };
    },
    reportVerificationError: (cause) => setError(errorMessage(cause)),
    started() {
      setError('');
      setErrors({});
      issue.current = null;
      rules.reset();
      lift.cancelRemoteLift();
    },
    restored(snapshot) {
      if (!snapshot) {
        store.restored(null, null, 'fresh');
        installAttempt(null);
        return;
      }
      const { draft: value, stored, bodySource, editing, untouchedEditBaseline } = snapshot;
      display(snapshot.attempt);
      lift.retainBaseline(untouchedEditBaseline);
      if (stored && editing && bodySource === 'remote' && stored.body !== value.body && editorRef.current) {
        store.restored(stored, stored, 'local');
        void lift.stageRemoteLift({ previous: stored, stored, draft: value, origin: { kind: 'hydration', editing } });
        return;
      }
      store.restored(value, stored, bodySource);
      if (editing) rules.installRestoredEdit(editing, value);
    },
    failed(cause) {
      setError(errorMessage(cause));
    }
  });
  const replacement = lift.remoteLift?.request;
  useLayoutEffect(() => {
    if (replacement && !lift.validateRemoteLift(replacement)) lift.cancelRemoteLift();
  }, [replacement, lift, draft, foreground]);
  const loading = hydration.loading;
  useTopicDraftAutosave(draftRef, draft, loading, store.persist);
  useEffect(() => {
    if (context?.source === 'linuxdo')
      client.setQueryData(forumQueryKeys.linuxDoPollCapabilities(identityKey, sessionEpoch), context.pollCapabilities);
  }, [context, client, identityKey, sessionEpoch]);

  async function ask([title, message, text]: [string, string, string]) {
    const token = signal();
    return (
      !!token &&
      ownsFocus() &&
      (await AppDialog.ask(title, message, { text, style: 'destructive' }, { signal: token })) &&
      ownsFocus()
    );
  }
  async function removeAttachment(file: TopicDraftAttachment) {
    const value = getDraft();
    if (!value || !ownsFocus() || files.hasAttachmentWork() || !operation.isIdle()) return;
    if (file.status === 'unknown' && !(await ask(['移除附件', '请先核对原站是否已收到文件。', '已核对，移除记录'])))
      return;
    try {
      assertOwner(value);
      if (change((d) => ({ ...d, attachments: d.attachments.filter((item) => item.uri !== file.uri) })) === false)
        return;
      await store.persist(getDraft()!);
      await removeTopicDraftAttachmentFile(value, file);
    } catch (cause) {
      if (ownsVisibleDraft(value)) setError(errorMessage(cause));
    }
  }
  async function travel(next?: Site) {
    const wait = files.hasAttachmentWork() ? () => files.waitForUploads(signal()) : undefined;
    try {
      return (
        (await operation.run(
          'travel',
          async () => {
            await flush('travel');
            if (next && ownsFocus()) {
              store.installDraft(null);
              site.setSource(next);
            }
            return true;
          },
          wait
        )) ?? false
      );
    } catch (cause) {
      if (cause instanceof TopicDraftConflictError && !next)
        return ask(['草稿发生冲突', cause.message, '放弃本页修改并返回']);
      setError(errorMessage(cause));
      return false;
    }
  }
  async function discard() {
    const value = getDraft();
    if (!value || files.hasAttachmentWork() || !operation.isIdle()) return;
    const warning = value.attachments.some((file) => file.status === 'unknown')
      ? '上次上传结果未知，请先核对原站。'
      : '';
    if (!(await ask(['丢弃当前草稿', warning + '删除本机草稿及其附件？', '丢弃']))) return;
    if (files.hasAttachmentWork()) return;
    return operation.run('discarding', async () => {
      try {
        assertOwner(value);
        const latest = getDraft();
        if (latest && ownsFocus() && (await store.discard(latest))) {
          setErrors({});
          display(isUnresolvedSubmission(getAttempt()) ? getAttempt() : null);
          for (const file of latest.attachments) await removeTopicDraftAttachmentFile(latest, file);
          if (editing) input.closeEditor();
        }
      } catch (cause) {
        setError(errorMessage(cause));
      }
    });
  }
  const linuxAccess = async (signal: AbortSignal) => {
    const value = getDraft();
    if (!value || value.source !== 'linuxdo' || signal.aborted || !ownsFocus()) throw new RequestCanceledError();
    return { ...(await requestAccess(value)), signal };
  };
  const editorServices = {
    ...linuxDoComposerServices({
      getSignal: signal,
      isCurrent: ownsFocus,
      async loadPollCapabilities(signal) {
        const access = await linuxAccess(signal);
        const options = linuxDoPollCapabilitiesQuery(identityKey, sessionEpoch, ({ signal }) =>
          loadLinuxDoEditorPollRules({
            ...access,
            signal,
            isCurrent: runtimeRef.current.isWritableSessionTicketCurrent
          })
        );
        return readLinuxDoPollCapabilities(client, options, signal);
      },
      resolveUpload: async (shortUrl, signal) => resolveLinuxDoUpload({ ...(await linuxAccess(signal)), shortUrl }),
      loadTemplates: async (signal) => fetchLinuxDoTemplates(await linuxAccess(signal)),
      useTemplate: async (id, signal) => recordLinuxDoTemplateUse({ ...(await linuxAccess(signal)), id }),
      onError(error) {
        if (ownsFocus()) setError(errorMessage(error));
      }
    }),
    onLoadYaohuoEmoji:
      source === 'yaohuo'
        ? (category: string, signal?: AbortSignal) => loadYaohuoEmoji(category, runtime.fetcher, signal)
        : undefined
  };
  async function searchTags(query: string, abort?: AbortSignal): Promise<TopicTagSearchResult | undefined> {
    const value = getDraft();
    if (value?.source !== 'linuxdo' || abort?.aborted || !ownsFocus()) return;
    const current = () => !abort?.aborted && ownsVisibleDraft(value) && getDraft()?.categoryId === value.categoryId;
    const lookup = async (signal?: AbortSignal) =>
      searchLinuxDoTopicTags({
        ...(await requestAccess(value)),
        categoryId: value.categoryId,
        selectedTags: value.tags,
        expectedIdentityKey: value.identityKey,
        query,
        signal
      });
    try {
      return await lookup(abort);
    } catch (cause) {
      if (!current()) return;
      if (!isLinuxDoCloudflareError(cause)) throw cause;
      return new Promise((resolve, reject) => {
        let done = false;
        const isCurrent = () => !done && current();
        const finish = (result?: TopicTagSearchResult) => {
          done = true;
          resolve(result);
        };
        abort?.addEventListener('abort', () => finish(), { once: true });
        void runtimeRef.current.openAccount('linuxdo', errorMessage(cause), {
          queryKey: ['topic-tags', editorScope],
          isCurrent,
          cancel() {
            done = true;
            reject(new Error('验证已取消'));
          },
          async resume(signal) {
            if (!isCurrent()) {
              finish();
              return 'stale';
            }
            try {
              const tags = await lookup(signal);
              finish(tags);
              return 'completed';
            } catch (e) {
              if (isLinuxDoCloudflareError(e)) return 'verification-required';
              done = true;
              reject(e);
              return 'failed';
            }
          }
        });
      });
    }
  }
  const { failure, reload: reloadContext, ownsRules } = rules;
  const contextError = failure.kind === 'none' ? '' : failure.message;
  const contextAccountAction = failure.kind === 'login' || failure.kind === 'verification' ? failure.kind : undefined;
  useEffect(() => {
    if (!source || failure.kind !== 'verification' || !canRead) return;
    const isCurrent = () => mounted.current && ownsRules();
    void runtimeRef.current.openAccount(source, failure.message, {
      queryKey: ['topic-rules', editorScope],
      isCurrent,
      async resume() {
        if (!isCurrent()) return 'stale';
        reloadContext();
        return 'completed';
      }
    });
  }, [failure, source, canRead, runtimeRef, ownsRules, editorScope, reloadContext]);

  function handleAccessFailure(cause: unknown, ticket?: Ticket) {
    if (!ownsFocus()) return;
    const message = errorMessage(cause);
    setError(message);
    if (!draft || !ownsVisibleDraft(draft, ticket)) return;
    if (cause instanceof YaohuoEditPasswordRequired) rules.requestEditPassword(cause.page);
    else if (sourceErrorFromUnknown(draft.source, cause).kind === 'verification-required')
      offerWebsiteVerification(draft, message, ticket);
  }
  async function latestEdit(value: TopicDraft) {
    const token = signal();
    if (!value.edit || !token || !ownsFocus()) throw new RequestCanceledError();
    const latest = await readEditContext(value.source, value.identityKey, value.edit.topicId, token);
    assertOwner(value);
    if (!ownsFocus()) throw new RequestCanceledError();
    rules.installRestoredEdit(latest, getDraft()!);
    return latest;
  }
  async function reviewLatest() {
    try {
      const value = await flush();
      if (value && value.edit && ownsFocus()) return (await latestEdit(value)).original;
    } catch (cause) {
      handleAccessFailure(cause);
    }
  }
  async function rebaseEdit() {
    if (isUnresolvedSubmission(getAttempt())) return false;
    return (
      (await operation.run('rebasing', async () => {
        try {
          const initial = await flush();
          if (!initial?.edit) return false;
          const latest = await latestEdit(initial);
          if (!(await ask(['使用原站最新内容', '将保留本机已修改的字段，并使用最新原文作为比较依据。', '继续编辑'])))
            return false;
          const value = getDraft();
          if (!value || value.id !== initial.id) return false;
          const changes = topicEditChanges(value);
          const next = store.revise({
            ...value,
            ...latest.original,
            ...changes,
            edit: { ...value.edit!, original: latest.original }
          });
          await store.persist(next);
          setError('');
          return true;
        } catch (cause) {
          handleAccessFailure(cause);
          return false;
        }
      })) ?? false
    );
  }
  function publishReceipt(
    submitted: TopicDraft,
    receipt: TopicSubmissionAttempt,
    ticket: Ticket,
    outcome?: TopicSubmissionOutcome
  ) {
    const { status } = receipt;
    if (ownsSession(ticket)) {
      if (status === 'posted') invalidateTopicLists(client, ticket, status);
      else if (submitted.edit && (status === 'saved' || status === 'partial'))
        refreshEditedTopic(client, () => runtimeRef.current, ticket, submitted.edit.topicId, status);
    }
    if (!acceptsReceipt(submitted, receipt)) return;
    const canLeave = ownsFocus() && ownsSession(ticket);
    const disposition = store.completeSubmission(receipt, canLeave);
    if (disposition === 'other-draft') {
      display(restoredSubmission(submitted, receipt));
      return;
    }
    if (disposition === 'unsettled') {
      setError(receipt.result?.message ?? '请先核对上次提交结果');
      if (outcome?.editPassword && ownsFocus() && ownsVisibleDraft(submitted, ticket))
        rules.requestEditPassword(outcome.editPassword);
      else if (receipt.result && 'verificationRequired' in receipt.result && receipt.result.verificationRequired)
        offerWebsiteVerification(submitted, receipt.result.message, ticket);
      return;
    }
    setError('');
    const result = outcome?.result;
    if (disposition === 'continue' && (!result || (result.status === 'posted' && !result.topic))) return;
    if (!canLeave) return;
    if (receipt.result) runtimeRef.current.notify(receipt.result.message);
    if (status === 'saved' && disposition !== 'consume') return;
    if (result?.status === 'posted' && result.topic) input.onPosted(result.topic);
    else input.closeEditor();
  }
  async function record(outcome: TopicDelivery) {
    const { submitted, ticket } = outcome;
    let receipt: TopicSubmissionAttempt;
    try {
      receipt = await store.settleSubmission(outcome);
    } catch (cause) {
      if (currentDraftOwner.current(submitted) && store.snapshot().retry?.sent === outcome.sent)
        setError(errorMessage(cause));
      return;
    }
    publishReceipt(submitted, receipt, ticket, outcome);
  }
  const receiptRecovery = outstanding
    ? {
        message:
          outstanding.result.message +
          (outstanding.recorded ? '。最新草稿保存失败，请重试保存到本机。' : '。本机记录保存失败，请重试保存。'),
        async retry() {
          // Local recovery belongs to the currently visible draft. Only server
          // refresh and navigation require the ticket used to send it.
          const ownsRecovery = () =>
            ownsFocus() && ownsVisibleDraft(outstanding.submitted) && store.snapshot().retry === outstanding;
          const current = getDraft();
          if (!current || !ownsRecovery()) return;
          return operation.run('submitting', async () => {
            try {
              // Capture unsynced input first. A failed save of the newer draft
              // must not prevent recording the already confirmed site result.
              await sync();
              if (ownsRecovery()) await record(outstanding);
            } catch (cause) {
              handleAccessFailure(cause);
            }
          });
        }
      }
    : undefined;
  async function submit() {
    if (
      !context ||
      !draft ||
      !ownsFocus() ||
      !ownsVisibleDraft(draft) ||
      store.snapshot().retry ||
      files.hasAttachmentWork() ||
      lift.currentRemoteLift.current
    )
      return;
    if (editing && !editContext) return;
    return operation.run('submitting', async () => {
      let ticket: Ticket | undefined;
      try {
        setError('');
        setErrors({});
        let value = await flush();
        if (!value || !ownsFocus()) return;
        const previous = await readTopicSubmissionAttempt(value.source, value.identityKey, target);
        if (!ownsFocus()) return;
        if (isUnresolvedSubmission(previous) || isUnresolvedSubmission(getAttempt())) {
          if (previous) installAttempt(previous);
          setError(editing ? '请先核对上次保存结果' : '请先核对上次发布结果');
          return;
        }
        if (previous && editing) value = await store.mergeReceipt(value, previous);
        if (editing && !hasTopicEditChanges(value)) {
          runtimeRef.current.notify('没有需要保存的修改');
          return;
        }
        const submitted = value;
        const assertCurrent = () => {
          assertOwner(submitted, ticket);
          if (!ownsFocus() || getDraft() !== submitted) throw new Error('草稿已变化，请重新提交');
        };
        const failures = validateTopicSubmission(value, context, editContext, issue.current, session?.currentUser?.id);
        if (Object.keys(failures).length) {
          setErrors(failures);
          return;
        }
        for (const prompt of topicSubmissionConfirmations(value, context)) if (!(await ask(prompt))) return;
        assertCurrent();
        const access = await requestAccess(value);
        ticket = access.ticket;
        assertCurrent();
        if (value.source === 'linuxdo') {
          const badTag = await linuxDoSubmissionTagIssue(value, editContext, access, assertCurrent);
          assertCurrent();
          if (badTag) {
            setErrors({ tags: badTag });
            return;
          }
        }
        const checked = editContext && value.source === 'linuxdo' ? await latestEdit(value) : editContext;
        const submittedResult = await submitTopicDraft({
          draft: value,
          editing: checked,
          access,
          assertCurrent,
          confirmReplacement: () => ask(['重新创建投票', '投票内容已变化，确定重新创建？', '重新创建']),
          notify: runtimeRef.current.notify,
          onSending(sent) {
            if (currentDraftOwner.current(submitted)) installAttempt(sent);
          }
        });
        await record({ submitted, ticket, ...submittedResult });
      } catch (cause) {
        handleAccessFailure(cause, ticket);
      }
    });
  }
  async function acknowledgeUnknown(decision: 'posted' | 'saved' | 'not-posted' = 'not-posted') {
    if (
      !attempt ||
      !manualSubmissionOutcome(attempt) ||
      getAttempt() !== attempt ||
      !ownsFocus() ||
      store.snapshot().retry
    )
      return;
    return operation.run('submitting', async () => {
      try {
        if (!(await ask(submissionReviewPrompt(decision, editing)))) return;
        const value = await flush();
        if (!value || !ownsVisibleDraft(value) || !ownsFocus()) return;
        const ticket = await runtimeRef.current.ensureWritableSession(value.source);
        assertOwner(value, ticket);
        const current = await readTopicSubmissionAttempt(value.source, value.identityKey, target);
        if (!current || !sameTopicSubmission(current, attempt) || !ownsFocus() || !ownsVisibleDraft(value, ticket))
          return;
        const allowed = manualSubmissionOutcome(current);
        if (!allowed || (decision !== 'not-posted' && allowed !== decision)) return;
        if (decision === 'not-posted') {
          if (await acknowledgeTopicSubmissionAttempt(value.source, value.identityKey, attempt.id, target))
            display(null);
          return;
        }
        // Read back the body against the actual first-step receipt, including
        // any normalized title or server-assigned tag IDs.
        const expected = current.submitted && { ...current.submitted, ...current.confirmed };
        if (decision === 'saved') {
          const remote = await latestEdit(value);
          if (!ownsVisibleDraft(value, ticket)) return;
          if (!expected || topicEditConflict(expected, remote.original)) {
            setError('原站内容与提交版本不一致');
            return;
          }
        }
        const result =
          decision === 'posted'
            ? ({ status: 'posted', message: '已核对原站发布结果' } as const)
            : ({ status: 'saved', confirmed: expected, message: '已核对原站保存结果' } as const);
        await record({ submitted: value, sent: current, ticket, result });
      } catch (cause) {
        handleAccessFailure(cause);
      }
    });
  }
  // 只有重新进入这一页才需要重新读取回执，输入和自动保存不会启动额外查询。
  const reconcileOnEntry = useCommittedRef(() => {
    const prior = getAttempt();
    if (!isUnresolvedSubmission(prior) || outstanding || !operation.isIdle()) return;
    const value = getDraft();
    if (!value || !ownsVisibleDraft(value)) return;
    let valid = true;
    const ownsRead = () => valid && getAttempt() === prior && operation.isIdle() && ownsVisibleDraft(value);
    void readTopicSubmissionAttempt(prior.source, prior.identityKey, prior.target)
      .then(async (record) => {
        if (!ownsRead()) return;
        if (!record || (record.draftId !== value.id && !isUnresolvedSubmission(record))) {
          display(null);
          rules.reload();
          return;
        }
        const same = sameTopicSubmission(prior, record);
        if (record.draftId === value.id && (record.confirmed || isCompletedSubmission(record.status))) {
          await sync('replace');
          if (!ownsRead()) return;
          if (!same && isCompletedSubmission(record.status)) {
            const keptInput = store.adoptOtherSubmission(record);
            display(null);
            if (keptInput) setError('另一页已保存，已保留本页输入，请核对后再保存。');
            return;
          }
          if (same) {
            await store.mergeReceipt(getDraft()!, record);
            if (!ownsRead()) return;
          }
        }
        if (!same || isUnresolvedSubmission(record)) {
          display(restoredSubmission(getDraft()!, record));
          return;
        }
        publishReceipt(value, record, { source: value.source, identityKey: value.identityKey, sessionEpoch });
      })
      .catch((cause) => {
        if (ownsRead()) setError(errorMessage(cause));
      });
    return () => {
      valid = false;
    };
  });
  useEffect(() => {
    if (visit.isCurrent()) return reconcileOnEntry.current();
  }, [visit, reconcileOnEntry]);

  return {
    source,
    session,
    enabled,
    editing,
    draft,
    context,
    editContext,
    loading,
    contextLoading: rules.contextLoading,
    contextError,
    contextAccountAction,
    busy: operation.busy,
    traveling: operation.traveling || !!lift.remoteLift,
    errors,
    error,
    editorRef,
    editorServices,
    emojiUrls: rules.emojiUrls,
    attempt,
    receiptRecovery,
    saveStatus: store.saveStatus,
    canRetrySave: store.canRetrySave,
    draftSites: site.draftSites,
    replacementDocument: lift.remoteLift?.request,
    hasChanges: !!draft && (!editing || hasTopicEditChanges(draft)),
    reloadContext: rules.reload,
    retryDraft: hydration.retry,
    editPasswordPage: hydration.editPasswordPage ?? rules.editPasswordPage,
    dismissEditPassword: rules.editPasswordPage ? rules.dismissEditPassword : undefined,
    resumeEditRead(context: TopicEditContext) {
      if (!ownsFocus()) return;
      if (!rules.editPasswordPage) return hydration.resumeVerifiedEdit(context);
      if (draft && ownsVisibleDraft(draft) && rules.resumeVerifiedEdit(context)) setError('');
    },
    recoverInitialEditRead: hydration.recoverInitialEditRead,
    submit,
    discard,
    acknowledgeUnknown,
    reviewLatest,
    rebaseEdit,
    change,
    changeCategory,
    acceptSnapshot,
    onDocumentReady() {
      if (context?.defaultCategoryId && draft?.id === getDraft()?.id)
        void selectCategory(context.defaultCategoryId, context, 'default');
    },
    flush,
    searchTags,
    insertMarkup,
    removeAttachment,
    async switchSource(next: Site) {
      if (!editing && next !== source) await travel(next);
    },
    leave: () => travel(),
    attachmentPhase: files.attachmentPhase,
    attachmentProgress: files.attachmentProgress,
    isAttachmentUploadInProgress: files.isAttachmentUploadInProgress,
    cancelAttachmentUpload: files.cancelAttachmentUpload,
    pickAttachments: files.pickAttachments,
    uploadFiles: files.uploadFiles
  };
}

import { useCallback, useEffect, useMemo, useRef } from 'react';
import type {
  TopicCreationContext,
  TopicCreationSource,
  TopicDraft,
  TopicEditContext
} from '@/domain/forum/topicComposer';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { retryEmojiCatalog } from '@/sources/emojiCatalog';
import { errorMessage } from '@/platform/network/errors';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useImmediateState } from '@/ui/hooks/useImmediateState';
import { YaohuoEditPasswordRequired, type YaohuoTopicPage } from '@/domain/forum/yaohuoTopicManagement';

type Failure = { kind: 'none' } | { kind: 'error' | 'login' | 'verification'; message: string };
type ReadRun = { key: string; request: object; controller: AbortController };
type Rules =
  | { phase: 'idle' }
  | { phase: 'loading'; run: ReadRun }
  | {
      phase: 'ready';
      key: string;
      request: object;
      context: TopicCreationContext;
      editing: TopicEditContext | null;
      editPassword?: YaohuoTopicPage;
    }
  | {
      phase: 'failed';
      key: string;
      request: object;
      failure: Exclude<Failure, { kind: 'none' }>;
      editPassword?: YaohuoTopicPage;
    };
type Emojis = { urls: Record<string, string> } & (
  { phase: 'idle' } | { phase: 'loading'; run: ReadRun } | { phase: 'ready'; key: string; request: object }
);
type State = { request: object; rules: Rules; emojis: Emojis };

function initialState(): State {
  return {
    request: {},
    rules: { phase: 'idle' },
    emojis: { phase: 'idle', urls: {} }
  };
}

export function useTopicDraftContext(input: {
  source: TopicCreationSource | null;
  identityKey: string;
  target: string;
  draft: TopicDraft | null;
  sessionEpoch: number;
  canRead: boolean;
  getDraft(): TopicDraft | null;
  readRules(
    value: TopicDraft,
    signal: AbortSignal
  ): Promise<{
    context: TopicCreationContext;
    editing: TopicEditContext | null;
  }>;
  readEmojis(signal: AbortSignal): Promise<Record<string, string>>;
  rulesReady(value: TopicDraft, context: TopicCreationContext): void;
}) {
  const inputRef = useCommittedRef(input);
  const { source, identityKey, target, draft, sessionEpoch } = input;
  const keyForDraft = useCallback(
    (id?: string) => JSON.stringify([source, identityKey, target, id, sessionEpoch]),
    [source, identityKey, target, sessionEpoch]
  );
  const key = useMemo(() => keyForDraft(draft?.id), [keyForDraft, draft?.id]);
  const keyRef = useCommittedRef(key);
  const [snapshot, current, publish] = useImmediateState<State>(initialState);
  const category = useRef<object | null>(null);
  const reset = useCallback(() => {
    const state = current.current;
    if (state.rules.phase === 'loading') state.rules.run.controller.abort();
    if (state.emojis.phase === 'loading') state.emojis.run.controller.abort();
    category.current = null;
    publish(initialState());
  }, [current, publish]);
  const request = snapshot.request;
  const reload = useCallback(() => {
    const state = current.current;
    if (
      keyRef.current !== key ||
      state.request !== request ||
      (state.rules.phase !== 'ready' && state.rules.phase !== 'failed') ||
      state.rules.request !== request
    )
      return;
    publish({ ...state, request: {} });
  }, [current, key, keyRef, publish, request]);
  const installRestoredEdit = useCallback(
    (editing: TopicEditContext, restored: TopicDraft) => {
      // A staged remote replacement can lose to a newer local draft while the editor is opening.
      if (
        inputRef.current.getDraft() !== restored ||
        restored.source !== editing.source ||
        restored.identityKey !== editing.identityKey ||
        restored.edit?.topicId !== editing.topicId
      )
        return false;
      const state = current.current;
      publish({
        ...state,
        rules: {
          phase: 'ready',
          key: keyForDraft(restored.id),
          request: state.request,
          context: editing.rules,
          editing
        }
      });
      return true;
    },
    [current, inputRef, keyForDraft, publish]
  );
  const beginCategory = useCallback(() => {
    const run = { key: keyRef.current, request: current.current.request };
    category.current = run;
    return run;
  }, [current, keyRef]);
  const ownsCategory = useCallback(
    (run: { key: string; request: object }, draftId: string | undefined) =>
      category.current === run &&
      run.key === keyRef.current &&
      run.request === current.current.request &&
      inputRef.current.getDraft()?.id === draftId,
    [current, inputRef, keyRef]
  );
  const eligible = input.canRead && draft?.source === source && draft?.identityKey === identityKey;
  useEffect(() => {
    if (!eligible) return;
    const state = current.current;
    if (state.rules.phase === 'ready' && state.rules.key === key && state.rules.request === request) return;
    const value = inputRef.current.getDraft();
    if (!value) return;
    const run: ReadRun = { key, request, controller: new AbortController() };
    publish({ ...state, rules: { phase: 'loading', run } });
    const loadingRules = () => {
      const latest = current.current;
      return latest.rules.phase === 'loading' && latest.rules.run === run ? latest : undefined;
    };
    const owns = () =>
      !!loadingRules() && !run.controller.signal.aborted && inputRef.current.canRead && keyRef.current === run.key;
    const fail = (cause: unknown) => {
      if (!owns()) return;
      const kind = sourceErrorFromUnknown(value.source, cause).kind;
      publish({
        ...current.current,
        rules: {
          phase: 'failed',
          key,
          request,
          editPassword:
            value.source === 'yaohuo' &&
            cause instanceof YaohuoEditPasswordRequired &&
            cause.page.topicId === value.edit?.topicId
              ? cause.page
              : undefined,
          failure: {
            kind:
              kind === 'verification-required'
                ? 'verification'
                : kind === 'login-required' || kind === 'login-expired'
                  ? 'login'
                  : 'error',
            message: errorMessage(cause)
          }
        }
      });
    };
    void inputRef.current
      .readRules(value, run.controller.signal)
      .then((result) => {
        if (!owns()) return;
        publish({
          ...current.current,
          rules: { phase: 'ready', key, request, ...result }
        });
        if (keyRef.current === run.key) inputRef.current.rulesReady(value, result.context);
      })
      .catch(fail);
    return () => {
      run.controller.abort();
      const latest = loadingRules();
      if (latest) publish({ ...latest, rules: { phase: 'idle' } });
    };
  }, [current, eligible, inputRef, key, keyRef, publish, request]);
  const rules = snapshot.rules;
  const activeRules =
    (rules.phase === 'ready' || rules.phase === 'failed') && rules.key === key && rules.request === request
      ? rules
      : undefined;
  const ready = activeRules?.phase === 'ready' ? activeRules : undefined;
  const context = ready?.context ?? null;
  const readyKey = ready?.key;
  const readyRequest = ready?.request;
  useEffect(() => {
    if (!eligible || context?.source !== 'linuxdo' || !readyKey || !readyRequest) return;
    const state = current.current;
    if (state.emojis.phase === 'ready' && state.emojis.key === readyKey && state.emojis.request === readyRequest)
      return;
    const run: ReadRun = { key: readyKey, request: readyRequest, controller: new AbortController() };
    publish({ ...state, emojis: { phase: 'loading', run, urls: state.emojis.urls } });
    const owns = () =>
      current.current.emojis.phase === 'loading' &&
      current.current.emojis.run === run &&
      current.current.request === run.request &&
      current.current.rules.phase === 'ready' &&
      current.current.rules.request === run.request &&
      !run.controller.signal.aborted &&
      keyRef.current === run.key;
    void retryEmojiCatalog(() => inputRef.current.readEmojis(run.controller.signal), run.controller.signal).then(
      (urls) => {
        if (owns())
          publish({ ...current.current, emojis: { phase: 'ready', key: readyKey, request: readyRequest, urls } });
      },
      () => {
        if (owns()) publish({ ...current.current, emojis: { phase: 'idle', urls: {} } });
      }
    );
    return () => run.controller.abort();
  }, [current, context, eligible, inputRef, keyRef, publish, readyKey, readyRequest]);
  const failure: Failure = activeRules?.phase === 'failed' ? activeRules.failure : { kind: 'none' };
  const ownsRules = useCallback(
    () =>
      !!activeRules &&
      current.current.rules === activeRules &&
      current.current.request === request &&
      keyRef.current === key &&
      inputRef.current.getDraft()?.id === draft?.id,
    [activeRules, current, request, keyRef, key, inputRef, draft?.id]
  );
  function setEditPassword(page?: YaohuoTopicPage) {
    if (!eligible || !activeRules || !ownsRules()) return;
    if (
      page &&
      (source !== 'yaohuo' || page.mode !== 'edit' || inputRef.current.getDraft()?.edit?.topicId !== page.topicId)
    )
      return;
    publish({ ...current.current, rules: { ...activeRules, editPassword: page } });
  }
  function resumeVerifiedEdit(context: TopicEditContext) {
    const value = inputRef.current.getDraft();
    if (!eligible || !activeRules?.editPassword || !value || !ownsRules()) return false;
    return installRestoredEdit(context, value);
  }
  const requested =
    eligible && (rules.phase === 'ready' || rules.phase === 'failed') && rules.request !== snapshot.request;
  return {
    context,
    editContext: ready?.editing ?? null,
    contextLoading: rules.phase === 'loading' || requested,
    editPasswordPage: eligible ? activeRules?.editPassword : undefined,
    requestEditPassword: setEditPassword,
    dismissEditPassword: () => setEditPassword(),
    resumeVerifiedEdit,
    failure,
    emojiUrls: snapshot.emojis.urls,
    reload,
    reset,
    installRestoredEdit,
    ownsRules,
    beginCategory,
    ownsCategory
  };
}

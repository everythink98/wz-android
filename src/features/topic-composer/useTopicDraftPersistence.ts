import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import type { TopicSubmissionOutcome } from './topicSubmission';
import { useEffect, useState, useSyncExternalStore, type RefObject } from 'react';
import { AppState } from 'react-native';
import {
  applyTopicEditReceipt,
  draftFromTopicEdit,
  editableTopicFields,
  topicEditChanges,
  emptyTopicDraft,
  topicDraftTarget,
  type TopicDraft,
  type TopicSubmissionAttempt,
  topicSubmissionWithReceipt
} from '@/domain/forum/topicComposer';
import {
  applyTopicDraftSnapshot,
  draftDisposition,
  isCompletedSubmission,
  sameTopicSubmission
} from '@/domain/forum/topicDraftState';
import type { ComposerSnapshot } from '@/domain/forum/structuredComposer';
import { errorMessage } from '@/platform/network/errors';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';
import { removeSubmittedTopicDraftAttachments } from '@/platform/media/topicDraftAttachments';
import { saveTopicDraft, discardTopicDraft, settleTopicSubmissionAttempt } from '@/platform/persistence/topicDrafts';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

const labels = { fresh: '自动保存到本机', local: '已恢复本机草稿', remote: '已载入原站最新内容' };
export type TopicDraftBodySource = keyof typeof labels;
export class TopicDraftConflictError extends Error {
  constructor() {
    super('草稿已由其他页面更新，请核对后再保存');
  }
}

type SaveResult = TopicDraftBodySource | 'saved' | { error: string };
type SiteMarker = (draft: TopicDraft, saved: boolean) => void;

export type TopicDelivery = TopicSubmissionOutcome & {
  submitted: TopicDraft;
  ticket: WritableSessionTicket;
  recorded?: TopicSubmissionAttempt;
};
type DraftState = {
  draft: TopicDraft | null;
  result: SaveResult;
  attempt: TopicSubmissionAttempt | null;
  retry?: TopicDelivery;
};

function openDraft(mark: SiteMarker) {
  const queue = createKeyedSerialRunner<string>();
  const changes = new Set<() => void>();
  let state: DraftState = { draft: null, result: 'fresh', attempt: null };
  function update(next: DraftState) {
    state = next;
    changes.forEach((notify) => notify());
  }
  function installAttempt(attempt: TopicSubmissionAttempt | null) {
    update({ ...state, attempt, retry: undefined });
  }
  const getAttempt = () => state.attempt;
  // Two editors can independently reach the same revision. Compare changes
  // against the last document accepted by SQLite on this page.
  let base: TopicDraft | null = null;
  let continuation: string | undefined;
  const current = () => state.draft;
  function owns(draft: TopicDraft) {
    const open = current();
    return (
      open?.id === draft.id &&
      open.source === draft.source &&
      open.identityKey === draft.identityKey &&
      topicDraftTarget(open) === topicDraftTarget(draft)
    );
  }
  function show(draft: TopicDraft | null, result: SaveResult) {
    update({ ...state, draft, result });
  }
  function restored(draft: TopicDraft | null, stored: TopicDraft | null, source: TopicDraftBodySource) {
    base = stored;
    continuation = undefined;
    show(draft, source);
  }
  function failed(error: unknown) {
    show(current(), { error: errorMessage(error) });
  }
  function installDraft(draft: TopicDraft | null) {
    if (draft && owns(draft)) show(draft, draft.revision > (base?.revision ?? 0) ? 'fresh' : state.result);
    else restored(draft, null, 'fresh');
  }
  function revise(draft: TopicDraft, edited = true) {
    const value = { ...draft, updatedAt: edited ? Date.now() : draft.updatedAt, revision: draft.revision + 1 };
    installDraft(value);
    return value;
  }

  async function write(draft: TopicDraft) {
    if (!owns(draft) || draft.revision <= (base?.revision ?? 0)) return;
    if (!(await saveTopicDraft(draft, base?.revision ?? null, continuation))) throw new TopicDraftConflictError();
    if (!owns(draft)) return;
    base = draft;
    continuation = undefined;
    if (!draft.edit) mark(draft, true);
    if (current() === draft) show(draft, 'saved');
  }
  const persist = (value: TopicDraft) =>
    !owns(value) || value.revision <= (base?.revision ?? 0)
      ? Promise.resolve()
      : queue.run(value.id, async () => {
          try {
            await write(value);
          } catch (error) {
            if (owns(value)) failed(error);
            throw error;
          }
        });
  async function flush(sync?: () => Promise<void>) {
    const draft = current();
    if (!draft) return null;
    try {
      await sync?.();
    } catch (error) {
      if (owns(draft)) failed(error);
      throw error;
    }
    while (owns(draft)) {
      const value = current()!;
      await persist(value);
      if (value !== current()) continue;
      if (base !== null && state.result !== 'remote' && state.result !== 'saved') show(value, 'saved');
      return value;
    }
    return null;
  }

  function retire(value: TopicDraft, retained?: TopicSubmissionAttempt) {
    if (value !== current()) return false;
    if (!value.edit) {
      mark(value, false);
      restored(emptyTopicDraft(value.source, value.identityKey), null, 'fresh');
    } else if (retained) {
      // A background save consumes the stored revision but not the retained
      // editor. Further input starts a clean edit of the confirmed document.
      const original = { ...value.edit.original, ...retained.confirmed };
      restored(draftFromTopicEdit({ ...value, ...value.edit, original }), null, 'remote');
    } else restored(null, null, 'fresh');
    return true;
  }
  function discard(value: TopicDraft) {
    return queue.run(value.id, async () => {
      if (!owns(value)) return false;
      if (
        base !== null &&
        !(await discardTopicDraft(value.source, value.identityKey, value.id, base.revision, topicDraftTarget(value)))
      )
        throw new TopicDraftConflictError();
      // A final WebView snapshot still belongs to the discarded document. Keep it
      // if deletion failed, but never let a closed id carry over to the next draft.
      return owns(value) && retire(current()!);
    });
  }

  async function applyReceipt(value: TopicDraft, receipt: TopicSubmissionAttempt) {
    const disposition = draftDisposition(value, receipt);
    if (disposition === 'other-draft') return value;
    if (current() !== value) throw new TopicDraftConflictError();
    // Only this exact submission can resume a consumed revision after later input.
    if (isCompletedSubmission(receipt.status) && base?.revision === receipt.revision) continuation = receipt.id;
    if (disposition === 'consume') return value;
    const next = value.edit && receipt.confirmed ? applyTopicEditReceipt(value, receipt) : value;
    if (next !== value) installDraft(next);
    await write(next);
    return next;
  }
  // A recorded receipt and the editor's latest revision may need separate commits.
  // Retrying either one is local and never repeats a site request.
  async function settleSubmission(outcome: TopicDelivery) {
    const { submitted, sent, result } = outcome;
    let receipt = outcome.recorded;
    try {
      const committed = await queue.run(submitted.id, async () => {
        receipt ??=
          (await settleTopicSubmissionAttempt(sent, result)) ??
          topicSubmissionWithReceipt(sent, { status: 'unknown', message: '提交记录已变化，请到原站核对' });
        const settled = receipt;
        // A replacement draft can reconcile a prior attempt on this target.
        // It owns neither the saved revision nor a continuation of that draft.
        if (submitted.id !== settled.draftId) return settled;
        const consumed = () => draftDisposition(current(), settled) === 'consume';
        if (consumed()) await removeSubmittedTopicDraftAttachments(submitted, consumed);
        if (owns(submitted)) await applyReceipt(current()!, settled);
        return settled;
      });
      // Flush outside the keyed queue so a later edit arriving during the commit is also saved.
      if (submitted.id === sent.draftId && owns(submitted)) await flush();
      return committed;
    } catch (cause) {
      if (owns(submitted) && state.attempt && sameTopicSubmission(state.attempt, sent)) {
        update({
          ...state,
          attempt: receipt ?? topicSubmissionWithReceipt(sent, result),
          retry: { ...outcome, recorded: receipt }
        });
      }
      throw cause;
    }
  }

  // Re-read the live revision after the last await. A late editor snapshot belongs
  // to the new draft even when SQLite already consumed the submitted revision.
  function completeSubmission(receipt: TopicSubmissionAttempt, leaving: boolean) {
    const draft = current();
    const disposition = draftDisposition(draft, receipt);
    if (disposition === 'other-draft') return disposition;
    installAttempt(receipt);
    if (draft && disposition === 'consume') retire(draft, leaving ? undefined : receipt);
    return disposition;
  }
  function adoptOtherSubmission(receipt: TopicSubmissionAttempt) {
    const draft = current();
    if (
      !draft ||
      !base ||
      base.revision > receipt.revision ||
      !isCompletedSubmission(receipt.status) ||
      draftDisposition(draft, receipt) === 'other-draft'
    )
      return false;
    if (draft.revision === base.revision && !draft.attachments.length) {
      retire(draft, receipt);
      return false;
    }
    if (!draft.edit || draft.attachments.length || !receipt.confirmed) throw new TopicDraftConflictError();
    // The other submission closed its draft id. Overlay only this page's
    // changes on a new edit of the document it confirmed.
    const original = { ...draft.edit.original, ...receipt.confirmed };
    const remote = draftFromTopicEdit({ ...draft, ...draft.edit, original });
    const changes = topicEditChanges(draft, editableTopicFields(base));
    restored({ ...draft, ...original, ...changes, id: remote.id, edit: remote.edit, revision: 1 }, null, 'fresh');
    return true;
  }
  return {
    adoptOtherSubmission,
    snapshot: () => state,
    subscribe(listener: () => void) {
      changes.add(listener);
      return () => {
        changes.delete(listener);
      };
    },
    draftRef: {
      get current() {
        return current();
      }
    },
    restored,
    installDraft,
    revise,
    flush,
    getAttempt,
    installAttempt,
    completeSubmission,
    discard,
    persist,
    settleSubmission,
    mergeReceipt: (value: TopicDraft, receipt: TopicSubmissionAttempt) =>
      queue.run(value.id, () => applyReceipt(value, receipt)),
    acceptSnapshot(snapshot: ComposerSnapshot, draftId?: string) {
      const draft = current();
      if (!draft || (draftId && draftId !== draft.id)) return;
      const update = applyTopicDraftSnapshot(draft, snapshot, base !== null, getAttempt());
      if (update && draft !== update.draft) installDraft(update.draft);
      return update ?? { draft, changedBody: false };
    },
    restorationFailed: failed,
    conflict(id: string) {
      if (id === current()?.id) failed(new TopicDraftConflictError());
    }
  };
}
export function useTopicDraftPersistence(mounted: RefObject<boolean>, markDraftSite: SiteMarker) {
  const marker = useCommittedRef(markDraftSite);
  const [store] = useState(() =>
    openDraft((draft, saved) => {
      if (mounted.current) marker.current(draft, saved);
    })
  );
  const { draft, result, attempt, retry } = useSyncExternalStore(store.subscribe, store.snapshot);
  const saveStatus =
    typeof result === 'object' ? '保存失败，' + result.error : result === 'saved' ? '已保存到本机' : labels[result];
  return { ...store, draft, attempt, retry, saveStatus, canRetrySave: !retry && typeof result === 'object' };
}
export function useTopicDraftAutosave(
  draftRef: RefObject<TopicDraft | null>,
  draft: TopicDraft | null,
  loading: boolean,
  persist: (value: TopicDraft) => Promise<void>
) {
  useEffect(() => {
    if (loading || !draft?.revision) return;
    const save = () => {
      if (draftRef.current === draft) void persist(draft).catch(() => {});
    };
    const timer = setTimeout(save, 400);
    const subscription = AppState.addEventListener('change', (next) => {
      if (next !== 'active') save();
    });
    return () => {
      clearTimeout(timer);
      subscription.remove();
    };
  }, [draft, draftRef, loading, persist]);
}

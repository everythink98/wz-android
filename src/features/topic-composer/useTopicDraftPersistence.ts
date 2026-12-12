import { useCallback, useRef, useState } from 'react';
import type { TopicCreationSource, TopicDraft } from '@/domain/forum/topicComposer';
import type { ComposerSnapshot } from '@/domain/forum/structuredComposer';
import { saveTopicDraft } from '@/platform/persistence/topicDrafts';
import { errorMessage } from '@/platform/network/errors';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

export type TopicDraftBodySource = 'local' | 'remote' | 'fresh';
type Durability =
  { kind: 'unknown' } | { kind: 'saved'; draftId: string; revision: number } | { kind: 'retired'; draftId: string };
const messages = {
  saving: '正在保存…',
  saved: '已保存到本机',
  local: '已恢复本机草稿',
  remote: '已载入原站最新内容',
  fresh: '自动保存到本机',
  discarded: '草稿已丢弃'
};

export class TopicDraftConflictError extends Error {
  constructor() {
    super('草稿已在其他页面更新。请先复制需要保留的本页修改，再返回。');
  }
}

export function useTopicDraftPersistence(input: {
  getDraft(): TopicDraft | null;
  isMounted(): boolean;
  onSaved(source: TopicCreationSource): void;
  completedSubmissionId(draft: TopicDraft): string | undefined;
}) {
  const inputRef = useCommittedRef(input);
  const durability = useRef<Durability>({ kind: 'unknown' });
  // The editor can show the remote original while the saved local revision is still our write baseline.
  const remoteDraftId = useRef<string | null>(null);
  const tail = useRef<Promise<unknown>>(Promise.resolve());
  const issue = useRef<{ draftId: string; message: string } | null>(null);
  const [saveStatus, setSaveStatus] = useState('');
  const report = useCallback(
    (message: string) => {
      if (inputRef.current.isMounted()) setSaveStatus(message);
    },
    [inputRef]
  );
  const saveFailed = useCallback(
    (draftId: string, cause: unknown) => {
      if (inputRef.current.getDraft()?.id === draftId) report(`保存失败：${errorMessage(cause)}`);
    },
    [inputRef, report]
  );
  const alreadyDurable = useCallback((value: TopicDraft) => {
    const current = durability.current;
    return (
      current.kind !== 'unknown' &&
      current.draftId === value.id &&
      (current.kind === 'retired' || current.revision >= value.revision)
    );
  }, []);
  const hasSavedDraft = useCallback((draftId: string) => {
    const current = durability.current;
    return current.kind === 'saved' && current.draftId === draftId;
  }, []);
  const persist = useCallback(
    async (value: TopicDraft) => {
      if (value.revision === 0 || alreadyDurable(value)) return;
      const operation = tail.current
        .catch(() => undefined)
        .then(async () => {
          if (alreadyDurable(value)) return;
          const baseline = durability.current;
          const expectedRevision =
            baseline.kind === 'saved' && baseline.draftId === value.id ? baseline.revision : null;
          if (!(await saveTopicDraft(value, expectedRevision, inputRef.current.completedSubmissionId(value))))
            throw new TopicDraftConflictError();
          const current = inputRef.current.getDraft();
          if (current?.id !== value.id) return;
          durability.current = { kind: 'saved', draftId: value.id, revision: value.revision };
          remoteDraftId.current = null;
          if (current.revision === value.revision && inputRef.current.isMounted()) {
            report(messages.saved);
            inputRef.current.onSaved(value.source);
          }
        });
      tail.current = operation;
      try {
        await operation;
      } catch (cause) {
        saveFailed(value.id, cause);
        throw cause;
      }
    },
    [alreadyDurable, inputRef, report, saveFailed]
  );
  const flush = useCallback(
    async ({
      capture,
      accept
    }: {
      capture?: () => Promise<ComposerSnapshot | void>;
      accept(snapshot: ComposerSnapshot, draftId: string): void;
    }) => {
      const before = inputRef.current.getDraft();
      if (!before) return null;
      report(messages.saving);
      try {
        if (capture) {
          const snapshot = await capture();
          if (inputRef.current.getDraft()?.id !== before.id) throw new Error('草稿已切换，请重试');
          if (snapshot) accept(snapshot, before.id);
        }
        let latest = inputRef.current.getDraft();
        while (latest) {
          await persist(latest);
          const current = inputRef.current.getDraft();
          if (current?.id !== before.id) throw new Error('草稿已切换，请重试');
          if (current.revision === latest.revision) {
            const remote = remoteDraftId.current === latest.id && latest.revision === 0;
            report(remote ? messages.remote : hasSavedDraft(latest.id) ? messages.saved : messages.fresh);
            return latest;
          }
          latest = current;
        }
        return null;
      } catch (cause) {
        saveFailed(before.id, cause);
        throw cause;
      }
    },
    [hasSavedDraft, inputRef, persist, report, saveFailed]
  );
  const edited = useCallback(() => report(messages.saving), [report]);
  const restored = useCallback(
    (draft: TopicDraft, stored: TopicDraft | null, source: TopicDraftBodySource = stored ? 'local' : 'fresh') => {
      durability.current = stored
        ? { kind: 'saved', draftId: stored.id, revision: stored.revision }
        : { kind: 'unknown' };
      remoteDraftId.current = source === 'remote' ? draft.id : null;
      report(messages[source]);
    },
    [report]
  );
  const restorationFailed = useCallback((cause: unknown) => report(`保存或恢复失败：${errorMessage(cause)}`), [report]);
  const conflict = useCallback((draftId: string) => saveFailed(draftId, new TopicDraftConflictError()), [saveFailed]);
  const retire = useCallback((draftId: string) => {
    durability.current = { kind: 'retired', draftId };
    if (remoteDraftId.current === draftId) remoteDraftId.current = null;
  }, []);
  const reset = useCallback(
    (reason: 'fresh' | 'discarded') => {
      remoteDraftId.current = null;
      report(messages[reason]);
    },
    [report]
  );
  const recordSnapshot = useCallback((draftId: string, issues: ComposerSnapshot['validationIssues']) => {
    issue.current = issues[0] ? { draftId, message: issues[0].message } : null;
  }, []);
  const snapshotIssue = useCallback(
    (draftId: string) => (issue.current?.draftId === draftId ? issue.current.message : undefined),
    []
  );
  return {
    saveStatus,
    persist,
    hasSavedDraft,
    flush,
    edited,
    restored,
    restorationFailed,
    conflict,
    retire,
    reset,
    recordSnapshot,
    snapshotIssue
  };
}

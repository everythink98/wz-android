import { useCallback, useRef, useState } from 'react';
import type { TopicCreationSource, TopicDraft } from '@/domain/forum/topicComposer';
import { saveTopicDraft } from '@/platform/persistence/topicDrafts';
import { errorMessage } from '@/platform/network/errors';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

export type TopicDraftBodySource = 'local' | 'remote' | 'fresh';
type Durability =
  | { kind: 'active'; draftId: string; savedRevision: number | null; source: TopicDraftBodySource }
  | { kind: 'retired'; draftId: string };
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
  // The visible original and the optimistic write baseline can come from different places.
  const durability = useRef<Durability | null>(null);
  const tail = useRef<Promise<unknown>>(Promise.resolve());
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
      current?.draftId === value.id &&
      (current.kind === 'retired' || (current.savedRevision !== null && current.savedRevision >= value.revision))
    );
  }, []);
  const savedRevision = useCallback((draftId: string) => {
    const current = durability.current;
    return current?.kind === 'active' && current.draftId === draftId ? current.savedRevision : null;
  }, []);
  const persist = useCallback(
    async (value: TopicDraft) => {
      if (value.revision === 0 || alreadyDurable(value)) return;
      const operation = tail.current
        .catch(() => undefined)
        .then(async () => {
          if (alreadyDurable(value)) return;
          if (!(await saveTopicDraft(value, savedRevision(value.id), inputRef.current.completedSubmissionId(value))))
            throw new TopicDraftConflictError();
          const current = inputRef.current.getDraft();
          if (current?.id !== value.id) return;
          durability.current = { kind: 'active', draftId: value.id, savedRevision: value.revision, source: 'local' };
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
    [alreadyDurable, inputRef, report, saveFailed, savedRevision]
  );
  const flush = useCallback(
    async (synchronize?: (draft: TopicDraft) => Promise<void>) => {
      const before = inputRef.current.getDraft();
      if (!before) return null;
      report(messages.saving);
      try {
        const currentDraft = () => {
          const current = inputRef.current.getDraft();
          if (current?.id !== before.id) throw new Error('草稿已切换，请重试');
          return current;
        };
        if (synchronize) await synchronize(before);
        let latest = currentDraft();
        for (;;) {
          await persist(latest);
          const current = currentDraft();
          if (current.revision === latest.revision) {
            const baseline = durability.current;
            const remote =
              baseline?.kind === 'active' && baseline.draftId === latest.id && baseline.source === 'remote';
            report(remote ? messages.remote : savedRevision(latest.id) !== null ? messages.saved : messages.fresh);
            return latest;
          }
          latest = current;
        }
      } catch (cause) {
        saveFailed(before.id, cause);
        throw cause;
      }
    },
    [inputRef, persist, report, saveFailed, savedRevision]
  );
  const edited = useCallback(() => report(messages.saving), [report]);
  const restored = useCallback(
    (draft: TopicDraft, stored: TopicDraft | null, source: TopicDraftBodySource = stored ? 'local' : 'fresh') => {
      durability.current = { kind: 'active', draftId: draft.id, savedRevision: stored?.revision ?? null, source };
      report(messages[source]);
    },
    [report]
  );
  const restorationFailed = useCallback((cause: unknown) => report(`保存或恢复失败：${errorMessage(cause)}`), [report]);
  const conflict = useCallback((draftId: string) => saveFailed(draftId, new TopicDraftConflictError()), [saveFailed]);
  const retire = useCallback((draftId: string) => {
    durability.current = { kind: 'retired', draftId };
  }, []);
  const reset = useCallback(
    (reason: 'fresh' | 'discarded') => {
      report(messages[reason]);
    },
    [report]
  );
  return {
    saveStatus,
    persist,
    savedRevision,
    flush,
    edited,
    restored,
    restorationFailed,
    conflict,
    retire,
    reset
  };
}

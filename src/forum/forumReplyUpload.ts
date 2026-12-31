import { useSyncExternalStore } from 'react';
import { RequestCanceledError, type RequestDispatchState } from '@/platform/network/request';
import { uploadOutcomeIsUnknown } from '@/platform/network/uploadOutcome';
import type { ForumWrites } from './forumWrites';

const noSubscription = () => () => {};

export function useUploadReceiptLock(session: ForumWrites | undefined, targetKey?: string) {
  return useSyncExternalStore(session?.subscribe ?? noSubscription, () =>
    Boolean(targetKey && session?.uploads.has(targetKey))
  );
}

export function createUploadReceiptAttempt(session: ForumWrites, targetKey: string) {
  const pending = () => session.uploads.get(targetKey) ?? [];
  const reviewed = new Set(pending());
  const uploadId = Symbol('upload');
  const dispatch = { mayHaveSent: false };
  let phase: 'ready' | 'sending' | 'received' | 'uncertain' | 'confirmed' = 'ready';
  const publish = (remaining: readonly symbol[]) => {
    if (!session.active) return;
    if (remaining.length) session.uploads.set(targetKey, remaining);
    else session.uploads.delete(targetKey);
    session.notify();
  };
  return {
    needsReview: reviewed.size > 0,
    failureReceipt(error: unknown) {
      if (phase === 'received' || phase === 'confirmed') return 'confirmed';
      if (!dispatch.mayHaveSent) return 'not-sent';
      return uploadOutcomeIsUnknown(dispatch, error) ? 'uncertain' : 'rejected';
    },
    async transfer<T>(
      signal: AbortSignal,
      canStart: () => boolean,
      task: (dispatch: RequestDispatchState, received: () => void) => Promise<T>
    ): Promise<T> {
      if (phase !== 'ready' || signal.aborted || !session.active || !canStart()) throw new RequestCanceledError();
      phase = 'sending';
      const interrupted = (error?: unknown) => {
        // A handoff can pause new writes without ending the session that owns this upload.
        if (phase !== 'sending' || !uploadOutcomeIsUnknown(dispatch, error)) return;
        phase = 'uncertain';
        // A retry replaces only the warnings the user already reviewed.
        publish([...pending().filter((id) => !reviewed.has(id)), uploadId]);
      };
      const abort = () => interrupted();
      signal.addEventListener('abort', abort, { once: true });
      try {
        return await task(dispatch, () => {
          if (phase === 'sending') phase = 'received';
        });
      } catch (error) {
        if (!signal.aborted) interrupted(error);
        throw error;
      } finally {
        signal.removeEventListener('abort', abort);
      }
    },
    confirm() {
      if (phase === 'confirmed') return;
      phase = 'confirmed';
      const before = pending();
      const concurrent = before.filter((id) => id !== uploadId && !reviewed.has(id));
      if (concurrent.length !== before.length) publish(concurrent);
    }
  };
}

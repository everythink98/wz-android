import type { FeedCursor, SourceErrorInfo } from '@/domain/forum/models';
import type { PagePosition } from '@/domain/forum/pagination';

export type FeedVerificationReceipt = {
  scope: string;
  at: number;
  error?: SourceErrorInfo;
  nextParam?: PagePosition<FeedCursor>;
  promptAt?: number;
};

type PromptGroup = { phase: 'eligible' | 'prompted'; blockedAt: number };
const newGroup = (): PromptGroup => ({ phase: 'eligible', blockedAt: 0 });

export function createFeedVerification(onReceipt: (next: FeedVerificationReceipt | undefined) => void) {
  let receipt: FeedVerificationReceipt | undefined;
  let group = newGroup();
  let lastPromptAt = 0;
  let round = new Set<{ scope: string }>();
  const publish = (next: FeedVerificationReceipt | undefined) => {
    receipt = next;
    onReceipt(next);
  };
  return {
    selectRead(scope: string) {
      if (receipt && receipt.scope !== scope) publish(undefined);
    },
    resetGroup() {
      group = newGroup();
    },
    clearGroupAfter(successAt: number) {
      if (group.blockedAt && successAt > group.blockedAt) group = newGroup();
    },
    refresh() {
      lastPromptAt = Math.max(lastPromptAt, receipt?.promptAt ?? 0);
      round = new Set();
      group = newGroup();
    },
    receiptFor(scope: string) {
      return receipt?.scope === scope ? receipt : undefined;
    },
    nextReceiptAt(prior?: FeedVerificationReceipt) {
      return Math.max(Date.now(), (prior?.at ?? 0) + 1, group.blockedAt + 1, lastPromptAt + 1);
    },
    recordBlocked(next: FeedVerificationReceipt) {
      const resuming = [...round].some((request) => request.scope === next.scope);
      publish({ ...next, promptAt: resuming ? undefined : next.at });
    },
    recordVerified(scope: string, at: number) {
      group = newGroup();
      publish({ scope, at });
    },
    retainBlocked(prior: FeedVerificationReceipt, firstPageReplaced: boolean) {
      publish({ ...prior, nextParam: firstPageReplaced ? undefined : prior.nextParam, promptAt: undefined });
    },
    claimAutomaticPrompt(at: number) {
      if (at <= lastPromptAt) return false;
      lastPromptAt = at;
      return group.phase === 'eligible';
    },
    openPrompt(scope: string, at: number) {
      group.phase = 'prompted';
      group.blockedAt = Math.max(group.blockedAt, at);
      const openedIn = round;
      return {
        dismissalGroup: group,
        isCurrentRound: () => round === openedIn,
        async resume<T>(read: () => Promise<T>): Promise<T> {
          const request = { scope };
          openedIn.add(request);
          try {
            return await read();
          } finally {
            openedIn.delete(request);
          }
        }
      };
    }
  };
}

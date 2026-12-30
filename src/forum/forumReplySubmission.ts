import type { ReplyWriteReceipt } from '@/domain/forum/replyReceipt';
import { sha256Hex } from '@/domain/network/sha256';
import type { RequestDispatchState } from '@/platform/network/request';
import { writeFailureOutcome, type WriteFailureReceipt } from '@/platform/network/writeOutcome';
import type { ForumWrites, ReplyAttempt } from './forumWrites';

type PendingReply = {
  dispatchState: RequestDispatchState;
  status?: number;
  settle: (outcome: WriteFailureReceipt) => void;
};

export function linuxDoPrivateConversationTarget(conversationId: string) {
  return 'linuxdo-pm:' + conversationId;
}

type PayloadField = string | boolean | number | undefined | readonly PayloadField[];
export function prepareForumReplySubmission(
  session: ForumWrites,
  targetKey: string,
  content: string,
  options: readonly PayloadField[] = []
) {
  return reserve(session, session.replies, sha256Hex(JSON.stringify([targetKey, content.trim(), options])));
}

export function prepareReplyChange(session: ForumWrites, actionKey: string) {
  return reserve(session, session.replyChanges, actionKey);
}

function reserve(session: ForumWrites, entries: Map<string, ReplyAttempt>, key: string) {
  const observed = entries.get(key);
  const phase: ReplyAttempt['phase'] | 'ready' = observed?.phase ?? 'ready';
  let consumed = false;
  return {
    phase,
    begin(approval?: 'retry-confirmed'): PendingReply | undefined {
      if (
        !session.active ||
        consumed ||
        observed !== entries.get(key) ||
        phase === 'sending' ||
        (observed && !approval)
      )
        return;
      consumed = true;
      const active: ReplyAttempt = { phase: 'sending' };
      entries.set(key, active);
      return {
        dispatchState: { mayHaveSent: false },
        settle(outcome) {
          if (entries.get(key) !== active) return;
          // 拒绝或取消本次重发并不能排除前次已成功。每次核对都须重新授权。
          if (outcome === 'uncertain' || (observed && outcome !== 'confirmed'))
            entries.set(key, { phase: 'uncertain' });
          else entries.delete(key);
        }
      };
    }
  };
}

type Evidence = Parameters<typeof writeFailureOutcome>[2];

export function settleReplyFailure(attempt: PendingReply, error: unknown, evidence?: Evidence) {
  const outcome = writeFailureOutcome(attempt, error, evidence);
  attempt.settle(outcome);
  return outcome;
}

export async function deliverForumReply(
  attempt: PendingReply,
  send: () => Promise<ReplyWriteReceipt>,
  failureEvidence: (error: unknown) => Evidence
) {
  let receipt: ReplyWriteReceipt;
  try {
    receipt = await send();
  } catch (error) {
    return { accepted: false, outcome: settleReplyFailure(attempt, error, failureEvidence(error)), error } as const;
  }
  switch (receipt.kind) {
    case 'rejected':
    case 'unconfirmed': {
      const outcome = receipt.kind === 'rejected' ? 'rejected' : 'uncertain';
      attempt.settle(outcome);
      return { accepted: false, outcome, message: receipt.message } as const;
    }
    case 'confirmed':
    case 'enqueued':
      attempt.settle('confirmed');
      return { accepted: true, receipt } as const;
  }
}

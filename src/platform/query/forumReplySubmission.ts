import type { ReplyWriteReceipt } from '@/domain/forum/replyReceipt';
import { sha256Hex } from '@/domain/network/sha256';
import type { RequestDispatchState } from '@/platform/network/request';
import { writeFailureOutcome, type WriteFailureReceipt } from '@/platform/network/writeOutcome';
import type { ForumWrites, ReplyAttempt } from './forumWrites';

export type PendingReply = {
  dispatchState: RequestDispatchState;
  status?: number;
  settle: (outcome: WriteFailureReceipt) => void;
};
// Settle the shared attempt before either screen checks whether it still owns the draft.
export async function deliverForumReply(
  attempt: PendingReply,
  send: () => Promise<ReplyWriteReceipt>,
  failureEvidence: (error: unknown) => 'confirmed' | 'verification-required' | undefined
) {
  let receipt: ReplyWriteReceipt;
  try {
    receipt = await send();
  } catch (error) {
    const status =
      error && typeof error === 'object' && 'status' in error && typeof error.status === 'number'
        ? error.status
        : undefined;
    const outcome = settleReplyFailure({ ...attempt, status: attempt.status ?? status }, error, failureEvidence(error));
    return { accepted: false, outcome, error } as const;
  }
  switch (receipt.kind) {
    case 'confirmed':
    case 'enqueued':
      // A queued post is accepted, but there is no published reply to refresh yet.
      attempt.settle('confirmed');
      return { accepted: true, receipt } as const;
    case 'rejected':
      attempt.settle('rejected');
      return { accepted: false, outcome: 'rejected', message: receipt.message } as const;
    case 'unconfirmed':
      attempt.settle('uncertain');
      return { accepted: false, outcome: 'uncertain', message: receipt.message } as const;
  }
}

export function settleReplyFailure(
  attempt: PendingReply,
  error: unknown,
  evidence?: 'confirmed' | 'verification-required'
) {
  const outcome = writeFailureOutcome(attempt, error, evidence);
  attempt.settle(outcome);
  return outcome;
}

type PayloadField = string | number | boolean | undefined | readonly PayloadField[];

export function linuxDoPrivateConversationTarget(conversationId: string) {
  return `linuxdo-pm:${conversationId}`;
}

export function prepareForumReplySubmission(
  session: ForumWrites,
  targetKey: string,
  content: string,
  options?: readonly PayloadField[]
) {
  // Neither the message nor its options belong in the session.
  const fingerprint = sha256Hex(JSON.stringify([targetKey, content.trim(), options]));
  return prepareAttempt(session, session.replies, fingerprint);
}

export function prepareReplyChange(session: ForumWrites, actionKey: string) {
  return prepareAttempt(session, session.replyChanges, actionKey);
}

function prepareAttempt(session: ForumWrites, attempts: Map<string, ReplyAttempt>, key: string) {
  const previous = attempts.get(key);
  let used = false;
  return {
    phase: previous?.phase ?? ('ready' as const),
    begin(approval?: 'retry-confirmed'): PendingReply | undefined {
      if (previous?.phase === 'uncertain' && approval !== 'retry-confirmed') return;
      // A dialog can authorize one retry, and only for the attempt it displayed.
      if (used || !session.active || previous?.phase === 'sending' || attempts.get(key)?.token !== previous?.token)
        return;
      used = true;
      const token = Symbol('reply');
      attempts.set(key, { phase: 'sending', token });
      const dispatchState = { mayHaveSent: false };
      return {
        dispatchState,
        settle(outcome) {
          const current = attempts.get(key);
          if (current?.phase !== 'sending' || current.token !== token) return;
          if (outcome === 'uncertain' || (outcome !== 'confirmed' && previous?.phase === 'uncertain')) {
            attempts.set(key, { phase: 'uncertain', token });
          } else {
            attempts.delete(key);
          }
        }
      };
    }
  };
}

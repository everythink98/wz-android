import type { ReplyWriteReceipt } from '@/domain/forum/replyReceipt';
import { normalizeDiagnosticReason, type DiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { errorMessage, isCanceledRequest } from '@/platform/network/errors';
import { withRequestBeforeSend, type Fetcher, type RequestDispatchState } from '@/platform/network/request';
import { explicitWriteRejection, writeFailureOutcome, type WriteFailureReceipt } from '@/platform/network/writeOutcome';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { forumSessionFailure } from '@/sources/sessionFailure';

export type TopicWriteDelivery = { dispatchState: RequestDispatchState; status?: number };
export class TopicWriteFailure extends Error {
  constructor(
    readonly receipt: WriteFailureReceipt,
    readonly original: unknown
  ) {
    super(errorMessage(original));
  }
}
export class HandledMutationError extends Error {
  constructor(
    message: string,
    readonly outcome: 'blocked' | 'canceled' | 'failure' | 'stale',
    readonly reason: DiagnosticReason,
    readonly serverConfirmed = false,
    readonly serverRejected?: boolean
  ) {
    super(message);
  }
}

export function canceledRequest(error: unknown) {
  return isCanceledRequest(error) || (error instanceof Error && error.name === 'AbortError');
}
export function mutationFailure(error: unknown, outcome: HandledMutationError['outcome'] = 'failure') {
  if (error instanceof HandledMutationError) return error;
  const canceled = canceledRequest(error);
  return new HandledMutationError(
    errorMessage(error),
    canceled ? 'canceled' : outcome,
    canceled ? 'canceled' : normalizeDiagnosticReason(error),
    false,
    explicitWriteRejection(error)
  );
}
export function writeFetcher(
  fetcher: Fetcher,
  beforeSend: () => void,
  delivery?: TopicWriteDelivery | RequestDispatchState
): Fetcher {
  if (!delivery || !('dispatchState' in delivery)) return withRequestBeforeSend(fetcher, beforeSend, delivery);
  return withRequestBeforeSend(
    async (input, init) => {
      const response = await fetcher(input, init);
      delivery.status = response.status;
      return response;
    },
    beforeSend,
    delivery.dispatchState
  );
}

export function writeFailureEvidence(error: unknown) {
  if (error instanceof HandledMutationError && error.serverConfirmed) return 'confirmed' as const;
  if (isLinuxDoCloudflareError(error)) return 'verification-required' as const;
}
export function writeDeliveryOutcome(delivery: TopicWriteDelivery, error: unknown) {
  return error instanceof TopicWriteFailure
    ? error.receipt
    : writeFailureOutcome(delivery, error, writeFailureEvidence(error));
}
export function unconfirmedWriteFailure(error: unknown, message: string) {
  if (forumSessionFailure(error)) return error;
  return new HandledMutationError(message, 'failure', 'unconfirmed');
}
export function assertReplyChangeReceipt(receipt: ReplyWriteReceipt) {
  if (receipt.kind === 'confirmed') return;
  throw new HandledMutationError(
    receipt.message,
    'failure',
    receipt.kind === 'rejected' ? 'permission_denied' : 'unconfirmed',
    false,
    receipt.kind === 'rejected'
  );
}
export function isLoginRequiredError(error: unknown) {
  return !!error && typeof error === 'object' && 'loginRequired' in error && error.loginRequired === true;
}

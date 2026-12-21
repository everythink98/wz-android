import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { errorMessage, isCanceledRequest } from '@/platform/network/errors';
import type { Fetcher, RequestDispatchState } from '@/platform/network/request';
import {
  explicitWriteRejection,
  isRawUnauthorized,
  writeFailureOutcome,
  type WriteFailureReceipt
} from '@/platform/network/writeOutcome';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { errorRequiresAccountRecheck } from '@/sources/sourceErrors';
import type { ReplyWriteReceipt } from '@/domain/forum/replyReceipt';

export type TopicWriteDelivery = { dispatchState: RequestDispatchState; status?: number };

// Keep the receipt even when the UI must handle a cancellation, an expired account or a challenge.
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
    readonly reason: ReturnType<typeof normalizeDiagnosticReason>,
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
  if (canceledRequest(error)) return new HandledMutationError(errorMessage(error), 'canceled', 'canceled');
  return new HandledMutationError(errorMessage(error), outcome, normalizeDiagnosticReason(error));
}

export function siteActionFailure(error: unknown) {
  return new HandledMutationError(
    errorMessage(error),
    'failure',
    normalizeDiagnosticReason(error),
    false,
    explicitWriteRejection(error)
  );
}

export function observeWriteDelivery(fetcher: Fetcher, delivery?: TopicWriteDelivery, method?: string): Fetcher {
  if (!delivery) return fetcher;
  return async (input, init) => {
    const response = await fetcher(input, init);
    if (init?.method && (method ? init.method === method : init.method !== 'GET')) delivery.status = response.status;
    return response;
  };
}

export function writeFailureEvidence(error: unknown) {
  if (error instanceof HandledMutationError && error.serverConfirmed) return 'confirmed';
  if (isLinuxDoCloudflareError(error)) return 'verification-required';
}

export function writeDeliveryOutcome(delivery: TopicWriteDelivery, error: unknown) {
  return writeFailureOutcome(delivery, error, writeFailureEvidence(error));
}

export function unconfirmedWriteFailure(error: unknown, message: string) {
  // The outer mutation owns account expiry and verification, even if the write needs reconciliation.
  if (isRawUnauthorized(error) || errorRequiresAccountRecheck(error) || isLinuxDoCloudflareError(error)) return error;
  return new HandledMutationError(message, 'failure', 'unconfirmed');
}

export function assertReplyChangeReceipt(receipt: ReplyWriteReceipt) {
  if (receipt.kind === 'rejected')
    throw new HandledMutationError(receipt.message, 'failure', 'invalid_response', false, true);
  if (receipt.kind !== 'confirmed') throw new HandledMutationError(receipt.message, 'failure', 'unconfirmed');
}

export function isLoginRequiredError(error: unknown) {
  return Boolean(error && typeof error === 'object' && (error as { loginRequired?: unknown }).loginRequired);
}

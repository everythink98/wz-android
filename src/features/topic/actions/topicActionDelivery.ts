import type { ReplyWriteReceipt } from '@/sources/replyReceipt';
import { type Fetcher, isDefinitiveHttpRejection } from '@/platform/network/request';
import { isCanceledRequest, errorMessage } from '@/platform/network/errors';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import type { ReplyDelivery } from './topicActionRuntime';

export class HandledMutationError extends Error {
  constructor(
    message: string,
    readonly outcome: 'blocked' | 'canceled' | 'failure' | 'stale',
    readonly reason: ReturnType<typeof normalizeDiagnosticReason>,
    readonly serverConfirmed = false,
    readonly serverRejected = false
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

export function observeReplyDelivery(fetcher: Fetcher, delivery?: ReplyDelivery, method?: string): Fetcher {
  if (!delivery) return fetcher;
  return async (input, init) => {
    const response = await fetcher(input, init);
    if (init?.method && (method ? init.method === method : init.method !== 'GET')) delivery.status = response.status;
    return response;
  };
}

export function replyDeliveryIsUnconfirmed(delivery: ReplyDelivery, error: unknown) {
  if (!delivery.dispatchState.mayHaveSent || isRawUnauthorized(error)) return false;
  if (error instanceof HandledMutationError && (error.serverConfirmed || error.serverRejected)) return false;
  return !isDefinitiveHttpRejection(delivery.status);
}

export function assertReplyChangeReceipt(receipt: ReplyWriteReceipt) {
  if (receipt.kind === 'rejected')
    throw new HandledMutationError(receipt.message, 'failure', 'invalid_response', false, true);
  if (receipt.kind !== 'confirmed') throw new HandledMutationError(receipt.message, 'failure', 'unconfirmed');
}

export function isRawUnauthorized(error: unknown) {
  return Boolean(error && typeof error === 'object' && (error as { reason?: unknown }).reason === 'http-401');
}

export function isLoginRequiredError(error: unknown) {
  return Boolean(error && typeof error === 'object' && (error as { loginRequired?: unknown }).loginRequired);
}

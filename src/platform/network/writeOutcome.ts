import { isDefinitiveHttpRejection } from './request';

export function isRawUnauthorized(error: unknown) {
  return !!error && typeof error === 'object' && 'reason' in error && error.reason === 'http-401';
}

export function explicitWriteRejection(error: unknown) {
  if (error && typeof error === 'object' && 'serverRejected' in error && typeof error.serverRejected === 'boolean')
    return error.serverRejected;
}

// An expired session still needs attention when the response also contains evidence of a completed write.
export function isWriteRejected(error: unknown, writeStatus?: unknown) {
  return explicitWriteRejection(error) ?? (isRawUnauthorized(error) || isDefinitiveHttpRejection(writeStatus));
}

// A local failure can still follow a confirmed write. Only transport evidence separates
// a request that never left the client from a rejection or a missing receipt.
export type WriteFailureReceipt = 'not-sent' | 'rejected' | 'uncertain' | 'confirmed';

export function writeFailureOutcome(
  delivery: { dispatchState: { mayHaveSent: boolean }; status?: unknown },
  error: unknown,
  evidence?: 'confirmed' | 'verification-required'
): WriteFailureReceipt {
  if (evidence === 'confirmed') return 'confirmed';
  if (!delivery.dispatchState.mayHaveSent) return 'not-sent';
  // A verification page cannot tell us whether the original operation took effect.
  return evidence !== 'verification-required' && isWriteRejected(error, delivery.status) ? 'rejected' : 'uncertain';
}

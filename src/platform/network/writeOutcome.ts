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

import type { NotificationPage } from './models';

export const NOTIFICATION_DELIVERY_ROW_LIMIT = 60;
// Never scan a larger batch of active IDs than the ledger can remember on replay.
export const NOTIFICATION_RECEIPT_LIMIT = 200;

export function notificationPageQuality(
  candidateCount: number,
  validCount: number,
  incomplete = false
): NotificationPage['quality'] {
  if (candidateCount > 0 && validCount === 0) return 'invalid';
  return validCount < candidateCount || incomplete ? 'partial' : 'complete';
}

export function notificationPageError(quality: NotificationPage['quality']) {
  if (quality === 'complete') return undefined;
  return Object.assign(new Error(quality === 'invalid' ? '消息内容无法解析，请重试' : '部分消息内容无法解析，请重试'), {
    reason: quality === 'invalid' ? 'parse_empty' : 'invalid_response',
    retryable: true
  });
}

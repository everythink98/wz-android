import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import type { NotificationPage } from './models';

export const NOTIFICATION_DELIVERY_ROW_LIMIT = 60;
// Per inbox or chat history. Both must retain their own current observations on replay.
export const NOTIFICATION_RECEIPT_LIMIT = 200;

export function createInboxWindow(source: NotificationSource) {
  let scanned = 0;
  const seen = new Set<string>();
  return {
    get scanned() {
      return scanned;
    },
    get remaining() {
      return Math.max(0, NOTIFICATION_RECEIPT_LIMIT - scanned);
    },
    firstOccurrence(id: string) {
      // Paged inboxes count positions before filtering read, system or duplicate rows.
      // NodeSeek supplies a complete snapshot, so its limit applies to eligible IDs.
      scanned++;
      if ((source !== 'nodeseek' && scanned > NOTIFICATION_RECEIPT_LIMIT) || seen.has(id)) return false;
      seen.add(id);
      return true;
    }
  };
}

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

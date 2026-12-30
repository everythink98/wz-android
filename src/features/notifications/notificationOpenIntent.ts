import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';

export type NotificationOpenRequest = Readonly<{
  receipt: string;
  source: NotificationSource;
  trace: DiagnosticTrace;
}>;

type Opening = { phase: 'waiting' | 'dispatched'; request: NotificationOpenRequest };

export function createNotificationOpenIntent() {
  let current: Opening | undefined;
  // Native listeners may echo a tap after a different notification has
  // already been dispatched. Keep only recent receipt keys, never payloads.
  const recent: string[] = [];
  let coldKey: string | undefined;

  function cancel(request = current?.request) {
    if (!request || current?.request !== request) return;
    current = undefined;
    return request;
  }

  function matches(receipt: string, source?: NotificationSource) {
    return (
      current?.phase === 'dispatched' &&
      current.request.receipt === receipt &&
      (source === undefined || current.request.source === source)
    );
  }

  return {
    observedSnapshot(key: string) {
      coldKey = key;
    },
    // A cold tap precedes delivery of earlier native events. A cleared slot cannot certify a newer tap.
    acceptsEvent(key: string, latest: (fallback: string) => string | null) {
      return coldKey === undefined || (key !== coldKey && latest(key) === key);
    },
    receive(key: string, request: NotificationOpenRequest) {
      if (recent.includes(key)) return { kind: 'duplicate' } as const;
      const previous = current?.request;
      recent.push(key);
      if (recent.length > 32) recent.shift();
      current = { phase: 'dispatched', request };
      return { kind: 'accepted', previous } as const;
    },
    waiting(request: NotificationOpenRequest) {
      if (current?.request !== request) return false;
      current.phase = 'waiting';
      return true;
    },
    dispatchPending() {
      if (current?.phase !== 'waiting') return;
      current.phase = 'dispatched';
      return current.request;
    },
    isCurrent: matches,
    consume(receipt: string, source?: NotificationSource) {
      return matches(receipt, source) ? cancel() : undefined;
    },
    cancel,
    cancelUnavailable(available: (source: NotificationSource) => boolean) {
      if (current && !available(current.request.source)) return cancel();
    }
  };
}

import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';

export type NotificationOpenRequest = Readonly<{ source: NotificationSource; trace: DiagnosticTrace }>;
type Opening = { kind: 'none' } | { kind: 'dispatching' | 'waiting'; request: NotificationOpenRequest };

export function createNotificationOpenIntent() {
  let state: Opening = { kind: 'none' };
  let lastResponse = '';
  let coldResponse: { key: string; awaitingEvents: boolean } | undefined;
  const owns = (request: NotificationOpenRequest) => state.kind !== 'none' && state.request === request;
  return {
    observedSnapshot(key: string) {
      coldResponse = { key, awaitingEvents: true };
    },
    acceptsEvent(key: string, latestNativeKey: (fallback: string) => string | null) {
      if (!coldResponse) return true;
      if (coldResponse.key === key) {
        coldResponse.awaitingEvents = false;
        return false;
      }
      // The synchronous snapshot can overtake events already queued on the native-to-JS bridge.
      if (coldResponse.awaitingEvents && latestNativeKey(key) !== key) return false;
      coldResponse.awaitingEvents = false;
      return true;
    },
    receive(key: string, request: NotificationOpenRequest) {
      if (key === lastResponse) return { kind: 'duplicate' as const };
      lastResponse = key;
      const previous = state.kind === 'none' ? undefined : state.request;
      state = { kind: 'dispatching', request };
      return { kind: 'accepted' as const, previous };
    },
    dispatchPending() {
      if (state.kind !== 'waiting') return undefined;
      const request = state.request;
      state = { kind: 'dispatching', request };
      return request;
    },
    waiting(request: NotificationOpenRequest) {
      if (!owns(request)) return false;
      state = { kind: 'waiting', request };
      return true;
    },
    opened(request: NotificationOpenRequest) {
      if (!owns(request)) return false;
      state = { kind: 'none' };
      return true;
    },
    cancel(request?: NotificationOpenRequest) {
      if (state.kind === 'none' || (request && state.request !== request)) return undefined;
      const previous = state.request;
      state = { kind: 'none' };
      return previous;
    },
    removedSources(sources: readonly NotificationSource[]) {
      if (state.kind === 'none' || !sources.includes(state.request.source)) return undefined;
      const previous = state.request;
      state = { kind: 'none' };
      return previous;
    }
  };
}

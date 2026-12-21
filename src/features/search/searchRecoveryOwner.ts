import type { FeedSource, Source } from '@/domain/forum/models';
import type { RemoteSearchSourceResult } from '@/platform/query/searchPages';

type Ticket = Readonly<{ scope: string }>;

export function createSearchRecoveryOwner() {
  let current: Ticket | null = null;
  const seen = new WeakSet<RemoteSearchSourceResult>();
  // A new result after a background refresh is not an invitation to reopen a dismissed login.
  let yaohuoLogin: 'available' | 'shown' = 'available';
  return {
    observe(scope: string | null) {
      if (scope !== (current?.scope ?? null)) current = scope === null ? null : { scope };
    },
    newIntent(intent: 'submit' | 'retry' | 'switch-source' | 'filter', source: FeedSource) {
      if (current) current = { scope: current.scope };
      if (source === 'yaohuo' && (intent === 'submit' || intent === 'retry')) yaohuoLogin = 'available';
    },
    capture(): Ticket | null {
      return current;
    },
    current(ticket: Ticket | null) {
      return ticket !== null && ticket === current;
    },
    takeAction(source: Source, result: RemoteSearchSourceResult | undefined) {
      if (result?.kind === 'success' && source === 'yaohuo') yaohuoLogin = 'available';
      if (result?.kind !== 'action-required' || result.action.source !== source || seen.has(result)) return null;
      seen.add(result);
      if (result.action.type === 'login') {
        if (yaohuoLogin === 'shown') return null;
        yaohuoLogin = 'shown';
      }
      return result.action;
    },
    remember(result: RemoteSearchSourceResult) {
      seen.add(result);
    }
  };
}

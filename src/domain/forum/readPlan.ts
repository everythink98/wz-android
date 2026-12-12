import type { SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import { isSessionSource, sourceValues, type Source } from './sourceCatalog';

export type ForumReadOperation =
  | 'categories'
  | 'feed'
  | 'search'
  | 'topic'
  | 'replies'
  | 'reply'
  | 'emoji'
  | 'interaction-config'
  | 'topic-creation-context'
  | 'topic-edit-context'
  | 'user-profile'
  | 'user-resolution'
  | 'search-tags'
  | 'search-users'
  | 'semantic-search'
  | 'account-data'
  | 'level';

type ReadDecision =
  | {
      state: 'ready';
      lane: 'local' | 'public' | 'authenticated';
      transport: 'none' | 'native-no-cookie' | 'native-clearance-only' | 'managed-session';
      cacheScope: string;
    }
  | {
      state: 'blocked';
      reason:
        'source-disabled' | 'identity-pending' | 'identity-unavailable' | 'login-required' | 'capability-unavailable';
      cacheScope: string;
    };

export type ForumReadPlan = ReadDecision & { source: Source; operation: ForumReadOperation };

export type ForumReadSession = SessionRuntimeSnapshot & { foregroundReadDuringHandoff?: true };

export type AggregateForumReadPlan = {
  source: 'all';
  operation: ForumReadOperation;
  sites: readonly ForumReadPlan[];
  cacheScope: string;
};

export function forumReadSites(plan: ForumReadPlan | AggregateForumReadPlan): readonly ForumReadPlan[] {
  return plan.source === 'all' ? plan.sites : [plan];
}

export function aggregateForumReadPlan(
  operation: ForumReadOperation,
  sites: readonly ForumReadPlan[]
): AggregateForumReadPlan {
  const scopes = new Map<Source, string>();
  for (const site of sites) scopes.set(site.source, `${site.source}:${site.cacheScope}`);
  return {
    source: 'all',
    operation,
    sites,
    cacheScope: sourceValues
      .map((source) => scopes.get(source))
      .filter(Boolean)
      .join(',')
  };
}

const commonPublicOperations: ReadonlySet<ForumReadOperation> = new Set([
  'categories',
  'feed',
  'search',
  'topic',
  'replies',
  'reply',
  'user-profile'
]);

const publicOperations: Record<Source, ReadonlySet<ForumReadOperation>> = {
  v2ex: commonPublicOperations,
  nodeseek: commonPublicOperations,
  linuxdo: new Set([...commonPublicOperations, 'emoji', 'interaction-config']),
  yaohuo: new Set()
};

export function forumReadOperationIsPublic(source: Source, operation: ForumReadOperation) {
  return publicOperations[source].has(operation);
}

function blocked(reason: Extract<ReadDecision, { state: 'blocked' }>['reason']): ReadDecision {
  return { state: 'blocked', reason, cacheScope: `blocked:${reason}` };
}

function publicRead(source: Source, operation: ForumReadOperation): ReadDecision {
  const clearance = source === 'linuxdo' || source === 'nodeseek';
  const transport = clearance ? (operation === 'search' ? 'none' : 'native-clearance-only') : 'native-no-cookie';
  return { state: 'ready', lane: 'public', transport, cacheScope: 'public:omit' };
}

export function resolveForumReadPlan(
  source: Source,
  operation: ForumReadOperation,
  enabled: boolean,
  session?: ForumReadSession
): ForumReadPlan {
  return { source, operation, ...readDecision(source, operation, enabled, session) };
}

function readDecision(
  source: Source,
  operation: ForumReadOperation,
  enabled: boolean,
  session?: ForumReadSession
): ReadDecision {
  if (!enabled || session?.sourceEnabled === false) return blocked('source-disabled');
  if (session && session.source !== source) return blocked('capability-unavailable');
  if (!isSessionSource(source)) {
    return forumReadOperationIsPublic(source, operation)
      ? publicRead(source, operation)
      : blocked('capability-unavailable');
  }
  const handoffBlocksRead = session?.authSurfaceOpen && !session.foregroundReadDuringHandoff;
  if (session?.authenticated && session.identityTrust === 'confirmed' && !handoffBlocksRead) {
    return {
      state: 'ready',
      lane: 'authenticated',
      transport: 'managed-session',
      cacheScope: `authenticated:${session.sessionEpoch}`
    };
  }
  if (source === 'yaohuo' && operation === 'categories') {
    return { state: 'ready', lane: 'local', transport: 'none', cacheScope: 'local' };
  }
  if (!session) return blocked('identity-pending');
  if (forumReadOperationIsPublic(source, operation)) return publicRead(source, operation);
  if (handoffBlocksRead) return blocked('identity-pending');
  if (session.identityTrust === 'unknown') return blocked('identity-unavailable');
  return blocked('login-required');
}

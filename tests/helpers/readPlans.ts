import {
  aggregateForumReadPlan,
  forumReadPlans,
  resolveForumReadPlan,
  type ForumReadOperation,
  type ForumReadPlan
} from '@/domain/forum/readPlan';
import { isSessionSource, sourceValues, type Source } from '@/domain/forum/sourceCatalog';
import type { ReadGateway } from '@/sources/readGateway';
import { createSessionRuntimeSnapshot } from './accountSessions';

// Fixtures may label an access scope to distinguish otherwise identical readers.
export function queryPlan(source: Source, operation: ForumReadOperation, cacheScope = '', epoch = 0): ForumReadPlan {
  const authenticated = !cacheScope.startsWith('public:') && !cacheScope.startsWith('blocked:');
  const session = isSessionSource(source)
    ? createSessionRuntimeSnapshot(source, {
        authenticated,
        identityTrust: authenticated ? 'confirmed' : 'none',
        sessionEpoch: epoch
      })
    : undefined;
  return { ...resolveForumReadPlan(source, operation, true, session), cacheScope };
}

export function aggregateQueryPlan(
  operation: 'feed' | 'categories',
  sources: readonly Source[] = sourceValues,
  cacheScope?: string
) {
  const plan = aggregateForumReadPlan(
    operation,
    sources.map((source) => queryPlan(source, operation))
  );
  return cacheScope === undefined ? plan : { ...plan, cacheScope };
}

export function plansFor(getReadPlan: ReadGateway['getReadPlan']): ReadGateway['getReadPlans'] {
  return (source, ...operations) => forumReadPlans(operations, (op) => getReadPlan(source, op));
}

export function testReadAccess(getReadPlan: ReadGateway['getReadPlan']) {
  return { getReadPlan, getReadPlans: plansFor(getReadPlan) };
}

export function candidatePlans(cacheScope: string, epoch = 0) {
  return {
    tags: queryPlan('linuxdo', 'search-tags', cacheScope, epoch),
    users: queryPlan('linuxdo', 'search-users', cacheScope, epoch)
  };
}

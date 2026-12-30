import type { SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import {
  isSessionSource,
  sourceSupportsTopicAction,
  supportsRemoteReply,
  sourceValues,
  type SessionSource,
  type Source
} from './sourceCatalog';

export type SourceReadAction =
  { type: 'verify'; source: SessionSource; message: string } | { type: 'login'; source: 'yaohuo'; message: string };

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
      lane: 'local' | 'public';
      transport: 'none' | 'native-no-cookie' | 'native-clearance-only';
      cacheScope: string;
    }
  | {
      state: 'ready';
      lane: 'authenticated' | 'restoring';
      transport: 'managed-session';
      cacheScope: string;
    }
  | {
      state: 'blocked';
      reason:
        'source-disabled' | 'identity-pending' | 'identity-unavailable' | 'login-required' | 'capability-unavailable';
      cacheScope: string;
    };

// A public read is still owned by the session in which it began. V2EX has no session.
export type ForumReadPlan = Readonly<
  ReadDecision & { source: Source; operation: ForumReadOperation; sessionEpoch: number }
>;

export type ForumReadPlans<Operation extends ForumReadOperation> = Readonly<Record<Operation, ForumReadPlan>>;

export function forumReadPlans<Operation extends ForumReadOperation>(
  operations: readonly Operation[],
  resolve: (operation: Operation) => ForumReadPlan
): ForumReadPlans<Operation> {
  return Object.fromEntries(operations.map((op) => [op, resolve(op)])) as ForumReadPlans<Operation>;
}

export type ForumReadSession = SessionRuntimeSnapshot & {
  foregroundReadDuringHandoff?: true;
  identityBlock?: 'identity-pending' | 'identity-unavailable' | 'login-required';
};

export type AggregateForumReadPlan = {
  source: 'all';
  operation: ForumReadOperation;
  sites: readonly ForumReadPlan[];
  cacheScope: string;
};

export function forumReadSites(plan: ForumReadPlan | AggregateForumReadPlan): readonly ForumReadPlan[] {
  return plan.source === 'all' ? plan.sites : [plan];
}

// A blocked site contributes neither rows nor positions to the aggregate Feed.
// Its reason still belongs to the individual plan for the account recovery UI.
function excludedFromAggregateFeed(site: ForumReadPlan) {
  return site.operation === 'feed' && site.state === 'blocked';
}

export function aggregateForumReadPlan(
  operation: ForumReadOperation,
  sites: readonly ForumReadPlan[]
): AggregateForumReadPlan {
  const scopes = new Map<Source, string>();
  for (const site of sites) {
    if (site.operation !== operation || scopes.has(site.source)) throw new Error('聚合读取的来源或操作不匹配');
    const scope = excludedFromAggregateFeed(site) ? `blocked:${site.sessionEpoch}` : site.cacheScope;
    scopes.set(site.source, `${site.source}:${scope}`);
  }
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

function operationAccess(source: Source, operation: ForumReadOperation): 'public' | 'account' | 'unavailable' {
  switch (operation) {
    case 'categories':
    case 'feed':
    case 'search':
    case 'topic':
    case 'replies':
    case 'reply':
    case 'user-profile':
      return source === 'yaohuo' ? 'account' : 'public';
    case 'emoji':
    case 'interaction-config':
      return source === 'linuxdo' ? 'public' : 'unavailable';
    case 'user-resolution':
      return source === 'nodeseek' ? 'account' : 'unavailable';
    case 'topic-edit-context':
      return sourceSupportsTopicAction(source, 'edit-topic') ? 'account' : 'unavailable';
    case 'account-data':
      return isSessionSource(source) ? 'account' : 'unavailable';
    case 'topic-creation-context':
    case 'search-tags':
    case 'search-users':
    case 'semantic-search':
    case 'level':
      return source === 'linuxdo' ? 'account' : 'unavailable';
  }
}

export function forumReadOperationIsPublic(source: Source, operation: ForumReadOperation) {
  return operationAccess(source, operation) === 'public';
}

export function authenticatedReadScope(sessionEpoch: number) {
  return `authenticated:${sessionEpoch}`;
}

// Images follow the topic access lane even when another screen requests them.
export function topicMediaLanes(planFor: (source: SessionSource, operation: 'topic') => ForumReadPlan) {
  const lane = (source: SessionSource) => {
    const plan = planFor(source, 'topic');
    return plan.state === 'ready' && plan.lane === 'authenticated' ? ('authenticated' as const) : ('public' as const);
  };
  return { linuxdo: lane('linuxdo'), nodeseek: lane('nodeseek'), yaohuo: lane('yaohuo') };
}

export function authenticatedReadAt(plan: ForumReadPlan, sessionEpoch: number) {
  return plan.state === 'ready' && plan.lane === 'authenticated' && plan.sessionEpoch === sessionEpoch;
}

export function sameReadAccess(
  expected: ForumReadPlan,
  current?: ForumReadPlan,
  owner: Source | 'all' = expected.source
) {
  if (
    !current ||
    expected.source !== current.source ||
    expected.operation !== current.operation ||
    expected.sessionEpoch !== current.sessionEpoch
  )
    return false;
  if (owner === 'all' && excludedFromAggregateFeed(expected)) return excludedFromAggregateFeed(current);
  if (expected.cacheScope !== current.cacheScope) return false;
  if (expected.state === 'blocked') return current.state === 'blocked' && expected.reason === current.reason;
  return current.state === 'ready' && expected.lane === current.lane && expected.transport === current.transport;
}

// An already parsed guest list never acquired account rights. Expiry can
// invalidate the surrounding query without changing this transport.
export function sameHomeAccess(prior: ForumReadPlan, current?: ForumReadPlan) {
  return (
    sameReadAccess(prior, current) ||
    (prior.state === 'ready' &&
      prior.lane === 'public' &&
      current?.state === 'ready' &&
      current.lane === 'public' &&
      prior.source === current.source &&
      prior.operation === 'feed' &&
      current.operation === 'feed' &&
      prior.transport === current.transport &&
      prior.cacheScope === current.cacheScope)
  );
}

/** Each step touching this site must have been admitted for an anonymous network read. */
export function canResumePublicRead(source: Source, plans: readonly ForumReadPlan[] | undefined) {
  const steps = plans?.filter((plan) => plan.source === source);
  return Boolean(
    steps?.length &&
    steps.every(
      (plan) =>
        plan.state === 'ready' &&
        plan.lane === 'public' &&
        plan.transport !== 'none' &&
        forumReadOperationIsPublic(source, plan.operation)
    )
  );
}

export function blockedReadError(plan: Extract<ForumReadPlan, { state: 'blocked' }>) {
  const message =
    plan.reason === 'source-disabled'
      ? '内容源已停用'
      : plan.reason === 'identity-pending'
        ? '登录状态暂时无法确认'
        : plan.reason === 'identity-unavailable'
          ? '登录状态核对失败，请重试'
          : plan.reason === 'login-required'
            ? '请先登录该内容源'
            : '该内容源不支持此读取';
  return Object.assign(new Error(message), {
    kind: plan.reason === 'login-required' ? ('login-required' as const) : ('ordinary' as const),
    ...(plan.reason === 'login-required' ? { loginRequired: true } : {}),
    reason: plan.reason,
    retryable: plan.reason === 'identity-pending' || plan.reason === 'identity-unavailable',
    source: plan.source
  });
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
  const sessionEpoch = isSessionSource(source) && session?.source === source ? session.sessionEpoch : 0;
  const access = readDecision(source, operation, enabled, session);
  // Local quotes retain the parent read's account and cache scope, without a network transport.
  if (operation === 'reply' && access.state === 'ready' && !supportsRemoteReply(source))
    return { source, operation, sessionEpoch, ...access, lane: 'local', transport: 'none' };
  return { source, operation, sessionEpoch, ...access };
}

// Only for a first-page transport owned by a live restore check. This plan
// must never be used to key a query or to authorize subscriptions or writes.
export function restoringFeedPlan(
  session: ForumReadSession,
  owner: Pick<ForumReadSession, 'identityKey' | 'sessionEpoch'>
): ForumReadPlan | undefined {
  if (
    !session.sourceEnabled ||
    !session.authenticated ||
    session.sessionTransitionPending ||
    session.identityTrust === 'none' ||
    !session.identityKey ||
    session.identityKey !== owner.identityKey ||
    session.sessionEpoch !== owner.sessionEpoch
  )
    return;
  return {
    source: session.source,
    operation: 'feed',
    sessionEpoch: session.sessionEpoch,
    state: 'ready',
    lane: 'restoring',
    transport: 'managed-session',
    cacheScope: authenticatedReadScope(session.sessionEpoch)
  };
}

function readDecision(
  source: Source,
  operation: ForumReadOperation,
  enabled: boolean,
  session?: ForumReadSession
): ReadDecision {
  if (!enabled || (session && session.sourceEnabled !== true)) return blocked('source-disabled');
  if (session && session.source !== source) return blocked('capability-unavailable');
  const access = operationAccess(source, operation);
  if (access === 'unavailable') return blocked('capability-unavailable');
  if (!isSessionSource(source)) return publicRead(source, operation);
  const handoffBlocksRead = session?.sessionTransitionPending && !session.foregroundReadDuringHandoff;
  if (session?.authenticated && session.identityTrust === 'confirmed' && !handoffBlocksRead) {
    return {
      state: 'ready',
      lane: 'authenticated',
      transport: 'managed-session',
      cacheScope: authenticatedReadScope(session.sessionEpoch)
    };
  }
  if (source === 'yaohuo' && operation === 'categories') {
    return { state: 'ready', lane: 'local', transport: 'none', cacheScope: 'local' };
  }
  if (!session) return blocked('identity-pending');
  if (access === 'public') return publicRead(source, operation);
  if (session.identityBlock) return blocked(session.identityBlock);
  if (handoffBlocksRead) return blocked('identity-pending');
  if (session.identityTrust === 'unknown') return blocked('identity-unavailable');
  return blocked('login-required');
}

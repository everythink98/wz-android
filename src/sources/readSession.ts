import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import type { Source } from '@/domain/forum/models';
import {
  authenticatedReadAt,
  sameReadAccess,
  type ForumReadOperation,
  type ForumReadPlan,
  type ForumReadSession
} from '@/domain/forum/readPlan';
import { isSessionSource, type SessionSource } from '@/domain/forum/sourceCatalog';
import type { RequestAccountRecheck } from '@/domain/session/sessionContracts';
import { FORUM_READ_COOKIE_POLICY_HEADER } from '@/platform/network/browserFetchIntent';
import {
  rejectUnauthorizedResponse,
  requireForumAuthorization,
  RequestCanceledError,
  withAbortableTimeout,
  type Fetcher,
  type RequestOptions
} from '@/platform/network/request';
import { classifyForumSessionResponse, linuxDoRecheck } from './sessionFailure';
import type { LinuxDoReadAuth } from '@/sources/linuxdo/reader';

// Screens specify the target, cancellation and timeout. Only a captured
// session supplies the transport and the site's authentication context.
export type ReadGatewayReadContext = {
  plan?: ForumReadPlan;
  trace?: DiagnosticTrace;
  getSelectedFeedTopicIds?: () => ReadonlySet<string>;
  deferReadingObservation?: boolean;
};

export type ReadRequest = Pick<RequestOptions, 'signal' | 'timeoutMs'>;
export type ReadOwner = 'request' | 'provider';
export type SiteReadAccess = {
  fetcher?: Fetcher;
  nodeSeekAuthenticated?: boolean;
  nodeSeekUserAgent?: string;
  discourseAuth?: LinuxDoReadAuth;
};

export type ReadSessionDependencies = {
  anonymousFetcher: Fetcher;
  fetcher: Fetcher;
  onSessionExpired: (source: SessionSource, requestSessionEpoch: number) => void;
  requestAccountRecheck: RequestAccountRecheck;
  pendingLinuxDoReadRecheck: (epoch: number, identityKey: string | undefined) => Promise<void> | undefined;
};

type Reason = 'http-401' | 'account-recheck-required';
type AccountFailure = { phase: 'pending' | 'reported'; reason: Reason };
const local: Fetcher = async () => {
  throw new Error('本地读取不得发起网络请求');
};

export function captureReadSession(
  dependencies: ReadSessionDependencies & {
    getReadRouteSignal?: () => Promise<AbortSignal>;
    getVisibleContentSources: () => readonly Source[];
  },
  source: Source,
  readOperation: ForumReadOperation,
  expected: ForumReadPlan | undefined,
  traceId: string,
  signal: () => AbortSignal | undefined,
  captureSite: (site: Source, enabled: readonly Source[]) => { plan: ForumReadPlan; session?: ForumReadSession },
  owner: ReadOwner = 'request'
) {
  if (expected && (expected.source !== source || expected.operation !== readOperation)) return;
  const { plan, session } = captureSite(source, dependencies.getVisibleContentSources());
  if (expected && !sameReadAccess(expected, plan)) return;
  const authenticated =
    session?.authenticated && session.identityTrust === 'confirmed' && authenticatedReadAt(plan, session.sessionEpoch)
      ? session
      : undefined;
  const identityScoped = readOperation === 'account-data' || readOperation === 'level' || readOperation === 'emoji';

  // One route owns the whole read, including account checks between HTTP requests.
  // Buffered pages and local catalogs must not wait for the network.
  const getRoute = dependencies.getReadRouteSignal;
  let route: AbortSignal | undefined;
  let admission: Promise<void> | undefined;
  const bindRoute = () => {
    if (!getRoute) return;
    admission ??= getRoute().then((routeSignal) => {
      route = routeSignal;
    });
    return admission;
  };
  const readIsCurrent = () => {
    if (route?.aborted) return false;
    const enabled = dependencies.getVisibleContentSources();
    if (!enabled.includes(source)) return false;
    const current = captureSite(source, enabled);
    return (
      sameReadAccess(plan, current.plan) &&
      (!identityScoped || (current.session !== undefined && current.session.identityKey === session?.identityKey))
    );
  };
  const eligible = () => !signal()?.aborted && readIsCurrent();

  let failure: AccountFailure | undefined;
  const record = (reason: Reason) => {
    if (failure?.reason !== 'http-401') failure = { phase: failure?.phase ?? 'pending', reason };
  };
  function report(fallback: unknown, responseSignal?: AbortSignal) {
    if (!isSessionSource(source)) return;
    const reason = failure?.reason ?? fallback;
    if (responseSignal?.aborted && (reason === 'http-401' || reason === 'account-recheck-required'))
      throw new RequestCanceledError();
    if (reason !== 'http-401' && !(source === 'linuxdo' && reason === 'account-recheck-required')) return;
    if (failure?.phase === 'reported' || !eligible() || !authenticated) return;
    failure = { phase: 'reported', reason };
    if (source === 'linuxdo') dependencies.requestAccountRecheck(source, authenticated.sessionEpoch, traceId);
    else dependencies.onSessionExpired(source, authenticated.sessionEpoch);
  }

  function selectFetcher(): Fetcher {
    if (plan.state === 'blocked' || plan.transport === 'none') return local;
    const anonymous: Fetcher = (input, init) => dependencies.anonymousFetcher(input, { ...init, credentials: 'omit' });
    if (plan.transport === 'native-no-cookie') return anonymous;
    if (plan.transport === 'native-clearance-only')
      return (input, init) => {
        const headers = new Headers(init?.headers);
        headers.delete('Cookie');
        headers.set(FORUM_READ_COOKIE_POLICY_HEADER, 'clearance-only');
        return anonymous(input, { ...init, headers });
      };
    const linuxDo = source === 'linuxdo' && authenticated;
    const recheck =
      owner === 'request' &&
      linuxDo &&
      linuxDoRecheck(() => dependencies.requestAccountRecheck('linuxdo', linuxDo.sessionEpoch, traceId));
    return async (input, init) => {
      const requestSignal = init?.signal ?? signal();
      const requestIsCurrent = () => !requestSignal?.aborted && eligible();
      const pending = linuxDo && dependencies.pendingLinuxDoReadRecheck(linuxDo.sessionEpoch, linuxDo.identityKey);
      if (pending) {
        await withAbortableTimeout(pending, { signal: requestSignal, scopeSignal: route });
        if (!requestIsCurrent()) throw new RequestCanceledError();
      }
      const response = await dependencies.fetcher(input, init);
      const reason = await classifyForumSessionResponse(source, input, response, requestSignal);
      if (!reason || requestSignal?.aborted) return response;
      if (reason !== 'verification-required') record(reason);
      if (reason === 'account-recheck-required') return response;
      if (reason === 'http-401' && recheck && /^(GET|HEAD)$/i.test(init?.method ?? 'GET') && requestIsCurrent()) {
        failure = { phase: 'reported', reason };
        const confirmed = await recheck.canResume(init?.method, requestSignal, route);
        // This read may resume once. Its second response cannot trigger a second recheck.
        if (confirmed && requestIsCurrent())
          return rejectUnauthorizedResponse(source, dependencies.fetcher)(input, init);
      }
      return requireForumAuthorization(source, response, init?.method, reason);
    };
  }
  return { plan, session, authenticated, bindRoute, readIsCurrent, eligible, fetcher: selectFetcher(), record, report };
}

import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import {
  authenticatedReadAt,
  sameReadAccess,
  type ForumReadPlan,
  type ForumReadSession
} from '@/domain/forum/readPlan';
import { isSessionSource, type SessionSource } from '@/domain/forum/sourceCatalog';
import type { RequestAccountRecheck } from '@/domain/session/sessionContracts';
import { FORUM_READ_COOKIE_POLICY_HEADER } from '@/platform/network/browserFetchIntent';
import {
  RequestCanceledError,
  withAbortableTimeout,
  withRequestBeforeSend,
  type Fetcher,
  type RequestDispatchState,
  type RequestOptions
} from '@/platform/network/request';
import { rejectUnauthorizedResponse, requireForumAuthorization } from './forumAuthorization';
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
  getReadRouteSignal?: () => Promise<AbortSignal>;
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

export function isReadRequest(init?: RequestInit) {
  return /^(GET|HEAD)$/i.test(init?.method ?? 'GET');
}

// Bind once at the first network request. Local results need no route, and
// a recheck between requests must never move the read to a replacement route.
export function captureReadRoute(getRoute: ReadSessionDependencies['getReadRouteSignal'], checkAccess?: () => void) {
  let signal: AbortSignal | undefined;
  let admission: Promise<void> | undefined;
  function bindRoute() {
    if (!getRoute) return;
    return (admission ??= getRoute().then((route) => {
      signal = route;
    }));
  }
  function assertCurrent() {
    if (signal?.aborted) throw new RequestCanceledError();
    checkAccess?.();
  }
  return {
    get signal() {
      return signal;
    },
    bindRoute,
    assertCurrent,
    // A private write can start with several reads. Retire them and any unsent
    // request on a route change, but keep the receipt of an already sent write.
    messageFetcher(
      fetcher: Fetcher,
      cancel?: AbortSignal,
      write?: { dispatch?: RequestDispatchState; onResponse(method: RequestInit['method']): void }
    ): Fetcher {
      const read = withRequestBeforeSend(fetcher, assertCurrent);
      const send = write?.dispatch ? withRequestBeforeSend(fetcher, assertCurrent, write.dispatch) : read;
      return async (input, init) => {
        const reading = isReadRequest(init);
        if (!reading && write?.dispatch && cancel?.aborted) assertCurrent();
        const ready = bindRoute();
        if (ready) await withAbortableTimeout(ready, { signal: init?.signal ?? cancel });
        const response = await (reading ? read : send)(input, init);
        if (reading) assertCurrent();
        else write?.onResponse(init?.method);
        return response;
      };
    }
  };
}

export function captureReadSession(
  dependencies: ReadSessionDependencies,
  capture: () => { plan: ForumReadPlan; session?: ForumReadSession },
  expected: ForumReadPlan | undefined,
  traceId: string,
  signal: () => AbortSignal | undefined,
  owner: ReadOwner = 'request'
) {
  const { plan, session } = capture();
  const { source, operation: readOperation } = plan;
  if (expected && !sameReadAccess(expected, plan)) return;
  const authenticated =
    session?.authenticated && session.identityTrust === 'confirmed' && authenticatedReadAt(plan, session.sessionEpoch)
      ? session
      : undefined;
  const identityScoped = readOperation === 'account-data' || readOperation === 'level' || readOperation === 'emoji';

  const route = captureReadRoute(dependencies.getReadRouteSignal);
  const { bindRoute } = route;
  const readIsCurrent = () => {
    if (route.signal?.aborted) return false;
    const current = capture();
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
        await withAbortableTimeout(pending, { signal: requestSignal, scopeSignal: route.signal });
        if (!requestIsCurrent()) throw new RequestCanceledError();
      }
      const response = await dependencies.fetcher(input, init);
      const reason = await classifyForumSessionResponse(source, input, response, requestSignal);
      if (!reason || requestSignal?.aborted) return response;
      if (reason !== 'verification-required') record(reason);
      if (reason === 'account-recheck-required') return response;
      if (reason === 'http-401' && recheck && /^(GET|HEAD)$/i.test(init?.method ?? 'GET') && requestIsCurrent()) {
        failure = { phase: 'reported', reason };
        const confirmed = await recheck.canResume(init?.method, requestSignal, route.signal);
        // This read may resume once. Its second response cannot trigger a second recheck.
        if (confirmed && requestIsCurrent())
          return rejectUnauthorizedResponse(source, dependencies.fetcher)(input, init);
      }
      return requireForumAuthorization(source, response, init?.method, reason);
    };
  }
  return { plan, session, authenticated, bindRoute, readIsCurrent, eligible, fetcher: selectFetcher(), record, report };
}

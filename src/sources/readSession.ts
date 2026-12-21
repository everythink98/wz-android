import type { FeedSource, Source } from '@/domain/forum/models';
import { authenticatedReadAt, type ForumReadPlan, type ForumReadSession } from '@/domain/forum/readPlan';
import { isSessionSource, type SessionSource } from '@/domain/forum/sourceCatalog';
import type { RequestAccountRecheck } from '@/domain/session/sessionContracts';
import { FORUM_READ_COOKIE_POLICY_HEADER } from '@/platform/network/browserFetchIntent';
import {
  rejectUnauthorizedResponse,
  requireForumAuthorization,
  RequestCanceledError,
  withAbortableTimeout,
  type Fetcher
} from '@/platform/network/request';
import { classifyForumSessionResponse } from './sessionFailure';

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

// One request may read several sites. Reporting a failure on one site can itself
// change the session, so each sibling must be checked against its own snapshot.
export function createReadSession(
  dependencies: ReadSessionDependencies,
  source: FeedSource,
  sites: ReadonlyMap<Source, { plan: ForumReadPlan; session?: ForumReadSession }>,
  traceId: string,
  signal: () => AbortSignal | undefined,
  isCurrent: (site?: Source) => boolean
) {
  const failures = new Map<Source, AccountFailure>();
  const record = (site: Source, reason: Reason) => {
    const previous = failures.get(site);
    if (previous?.reason !== 'http-401') failures.set(site, { phase: previous?.phase ?? 'pending', reason });
  };
  const authenticated = (site: Source) => {
    const entry = sites.get(site);
    const session = entry?.session;
    return entry &&
      session?.authenticated &&
      session.identityTrust === 'confirmed' &&
      authenticatedReadAt(entry.plan, session.sessionEpoch)
      ? session
      : undefined;
  };
  function report(fallback: (site: Source) => unknown, response?: { signal?: AbortSignal; beforeChange?: () => void }) {
    let beforeChange = response?.beforeChange;
    for (const site of sites.keys()) {
      if (!isSessionSource(site)) continue;
      const failure = failures.get(site);
      const reason = failure?.reason ?? fallback(site);
      if (response?.signal?.aborted && (reason === 'http-401' || reason === 'account-recheck-required'))
        throw new RequestCanceledError();
      if (reason !== 'http-401' && !(site === 'linuxdo' && reason === 'account-recheck-required')) continue;
      if (failure?.phase === 'reported' || signal()?.aborted || !isCurrent(site)) continue;
      const session = authenticated(site);
      if (!session) continue;
      failures.set(site, { phase: 'reported', reason });
      beforeChange?.();
      beforeChange = undefined;
      if (site === 'linuxdo') dependencies.requestAccountRecheck(site, session.sessionEpoch, traceId);
      else dependencies.onSessionExpired(site, session.sessionEpoch);
    }
  }

  let recheck: Promise<boolean | void> | undefined;
  const anonymous: Fetcher = (input, init) => dependencies.anonymousFetcher(input, { ...init, credentials: 'omit' });
  function forSource(site: FeedSource): Fetcher {
    if (site === 'all') return local;
    const plan = sites.get(site)?.plan;
    if (!plan || plan.state === 'blocked' || plan.transport === 'none') return local;
    if (plan.transport === 'native-no-cookie') return anonymous;
    if (plan.transport === 'native-clearance-only')
      return (input, init) => {
        const headers = new Headers(init?.headers);
        headers.delete('Cookie');
        headers.set(FORUM_READ_COOKIE_POLICY_HEADER, 'clearance-only');
        return anonymous(input, { ...init, headers });
      };
    const linuxDo = site === 'linuxdo' ? authenticated(site) : undefined;
    return async (input, init) => {
      const requestSignal = init?.signal ?? signal();
      const eligible = () => !requestSignal?.aborted && !signal()?.aborted && isCurrent();
      const pending = linuxDo && dependencies.pendingLinuxDoReadRecheck(linuxDo.sessionEpoch, linuxDo.identityKey);
      if (pending) {
        await withAbortableTimeout(pending, { signal: requestSignal });
        if (!eligible()) throw new RequestCanceledError();
      }
      const response = await dependencies.fetcher(input, init);
      const failure = await classifyForumSessionResponse(site, input, response, requestSignal);
      if (!failure || requestSignal?.aborted) return response;
      if (failure !== 'verification-required') record(site, failure);
      if (failure === 'account-recheck-required') return response;
      if (
        failure === 'http-401' &&
        source === 'linuxdo' &&
        linuxDo &&
        /^(GET|HEAD)$/i.test(init?.method ?? 'GET') &&
        eligible()
      ) {
        failures.set(site, { phase: 'reported', reason: failure });
        recheck ??= Promise.resolve(dependencies.requestAccountRecheck('linuxdo', linuxDo.sessionEpoch, traceId));
        const confirmed = await withAbortableTimeout(recheck, { signal: requestSignal });
        // This read may resume once. Its second response cannot trigger a second recheck.
        if (confirmed && eligible()) return rejectUnauthorizedResponse(site, dependencies.fetcher)(input, init);
      }
      return requireForumAuthorization(site, response, init?.method, failure);
    };
  }
  return { forSource, record, report, authenticated };
}

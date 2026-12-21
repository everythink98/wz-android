import { accountStatusUrl } from '@/domain/forum/sourceUrls';
import { accountOverviewFromUser } from './accountData';
import { getCurrentUserIdentity } from '@/sources/sourceRead';
import { summarizeCookieHeader } from '@/platform/network/cookieHeaderNames';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { isCanceledRequest } from '@/platform/network/errors';
import { RequestCanceledError, type Fetcher } from '@/platform/network/request';
import { managedCookieHeaderOrThrow, type ManagedCookieReadResult } from '@/platform/network/managedCookies';
import { checkedSiteSession, type AccountStatusObservation } from '@/domain/session/siteSessionState';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  markDiagnosticStage,
  withDiagnosticFetcher
} from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';

export async function readNodeSeekAccountStatus({
  fetcher,
  readManagedCookieHeader,
  signal,
  foreground,
  userAgent
}: {
  fetcher: Fetcher;
  readManagedCookieHeader: (exactUrl: string) => Promise<ManagedCookieReadResult>;
  signal: AbortSignal;
  userAgent: string;
  foreground?: boolean;
}): Promise<AccountStatusObservation> {
  const trace = beginDiagnosticTrace('session', 'refresh', { source: 'nodeseek' });
  let cookieSummary: string[] = [];
  try {
    const cookieHeader = managedCookieHeaderOrThrow(await readManagedCookieHeader(accountStatusUrl.nodeseek));
    if (signal.aborted) throw new RequestCanceledError();
    const summary = summarizeCookieHeader(cookieHeader);
    cookieSummary = summary.names;
    markDiagnosticStage(trace, 'credential', { source: 'nodeseek', hasCredential: summary.count > 0 });
    let homepage: AccountStatusObservation['nodeSeekHomepage'];
    const currentUser = await getCurrentUserIdentity({
      onHomepageUser: (id, user) => {
        if ([user.coin, user.stardust].every((value) => typeof value !== 'number' || Number.isFinite(value)))
          homepage = accountOverviewFromUser(id, user);
      },
      source: 'nodeseek',
      nodeSeekAuthenticated: true,
      browserFetchIntent: { owner: 'account', priority: foreground ? 'foreground' : 'background' },
      fetcher: withDiagnosticFetcher(trace, fetcher),
      nodeSeekUserAgent: userAgent,
      signal
    });
    if (signal.aborted) throw new RequestCanceledError();
    finishDiagnosticTrace(trace, 'success', { source: 'nodeseek' });
    return {
      ...(homepage && homepage.userId === currentUser.id ? { nodeSeekHomepage: homepage } : {}),
      session: checkedSiteSession('nodeseek', { cookieSummary, hasVerification: summary.count > 0, currentUser })
    };
  } catch (error) {
    const canceled = signal.aborted || isCanceledRequest(error);
    const sourceError = canceled ? undefined : sourceErrorFromUnknown('nodeseek', error);
    if (sourceError?.kind === 'login-expired') {
      finishDiagnosticTrace(trace, 'success', { source: 'nodeseek', state: 'expired', reason: 'login_required' });
      return {
        session: checkedSiteSession('nodeseek', {
          cookieSummary,
          hasVerification:
            cookieSummary.length > 0 &&
            error instanceof Error &&
            'confirmedGuestPage' in error &&
            error.confirmedGuestPage === true,
          currentUser: null
        })
      };
    }
    finishDiagnosticTrace(trace, canceled ? 'canceled' : 'failure', {
      source: 'nodeseek',
      reason: canceled ? 'canceled' : normalizeDiagnosticReason(error)
    });
    throw error;
  }
}

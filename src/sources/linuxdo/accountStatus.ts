import { accountStatusUrl } from '@/domain/forum/sourceUrls';
import { getCurrentUserIdentity } from '@/sources/sourceRead';
import type { UserIdentity } from '@/domain/forum/models';
import { LinuxDoLoggedOutError } from './account';
import { summarizeLinuxDoCookieHeader } from './session';
import { isCanceledRequest } from '@/platform/network/errors';
import { REQUEST_CANCELED_MESSAGE, type Fetcher } from '@/platform/network/request';
import { managedCookieHeaderOrThrow, type ManagedCookieReadResult } from '@/platform/network/managedCookies';
import { siteSessionStateFromEvents, type AccountStatusObservation } from '@/domain/session/siteSessionState';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  markDiagnosticStage,
  withDiagnosticFetcher
} from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';

const INITIALIZATION_INCOMPLETE = '网站登录初始化尚未完成，请重新打开登录页后检测登录。';

function loginCookies(header: string) {
  return header
    .split(';')
    .map((part) => part.trim())
    .filter((part) => /^_t=.+/.test(part))
    .join(';');
}

export async function readLinuxDoAccountStatus({
  fetcher,
  readManagedCookieHeader,
  signal,
  foreground,
  requireInitialization,
  userAgent
}: {
  fetcher: Fetcher;
  readManagedCookieHeader: (exactUrl: string) => Promise<ManagedCookieReadResult>;
  signal: AbortSignal;
  userAgent: string;
  foreground?: boolean;
  requireInitialization?: boolean;
}): Promise<AccountStatusObservation> {
  const trace = beginDiagnosticTrace('session', 'refresh', { source: 'linuxdo' });
  const readHeader = async () => {
    const header = managedCookieHeaderOrThrow(await readManagedCookieHeader(accountStatusUrl.linuxdo));
    if (signal.aborted) throw new Error(REQUEST_CANCELED_MESSAGE);
    return header;
  };
  try {
    let header = await readHeader();
    markDiagnosticStage(trace, 'credential', {
      source: 'linuxdo',
      hasCredential: Boolean(header),
      hasLoginCookie: Boolean(loginCookies(header)),
      hasVerificationCookie: summarizeLinuxDoCookieHeader(header).hasClearance
    });
    let currentUser: UserIdentity | null = null;
    for (let attempt = 0; ; attempt++) {
      // No login cookie can mean the website has already signed out. Let the identity read decide.
      const names = requireInitialization ? summarizeLinuxDoCookieHeader(header).names : undefined;
      if (names?.includes('_t') && !names.includes('_rt')) throw new Error(INITIALIZATION_INCOMPLETE);
      try {
        currentUser = await getCurrentUserIdentity({
          source: 'linuxdo',
          browserFetchIntent: { owner: 'account', priority: foreground ? 'foreground' : 'background' },
          fetcher: withDiagnosticFetcher(trace, fetcher),
          discourseAuth: { userAgent },
          signal
        });
        if (signal.aborted) throw new Error(REQUEST_CANCELED_MESSAGE);
        if (currentUser && names && !names.includes('_t')) throw new Error(INITIALIZATION_INCOMPLETE);
        finishDiagnosticTrace(trace, 'success', {
          source: 'linuxdo',
          state: 'confirmed',
          accountEvidence: 'current-user'
        });
      } catch (error) {
        if (signal.aborted || !(error instanceof LinuxDoLoggedOutError)) throw error;
        const previousLogin = loginCookies(header);
        header = await readHeader();
        const latestLogin = loginCookies(header);
        if (latestLogin && latestLogin !== previousLogin) {
          if (attempt > 0) throw new Error('linux.do 登录凭据已更新，请重新核对账号');
          continue;
        }
        finishDiagnosticTrace(trace, 'success', {
          source: 'linuxdo',
          state: 'expired',
          reason: 'login_required',
          accountEvidence: error.accountEvidence
        });
      }
      break;
    }
    const cookieSummary = summarizeLinuxDoCookieHeader(header);
    return {
      session: siteSessionStateFromEvents('linuxdo', [
        {
          type: 'cookie-loaded',
          cookieSummary: cookieSummary.names,
          hasVerification: cookieSummary.hasClearance,
          loggedIn: currentUser !== null,
          currentUser,
          at: new Date().toISOString()
        }
      ])
    };
  } catch (error) {
    const canceled = signal.aborted || isCanceledRequest(error);
    finishDiagnosticTrace(trace, canceled ? 'canceled' : 'failure', {
      source: 'linuxdo',
      reason: canceled ? 'canceled' : normalizeDiagnosticReason(error)
    });
    throw error;
  }
}

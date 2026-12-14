import { accountStatusUrl } from '@/domain/forum/sourceUrls';
import { summarizeCookieHeader } from '@/platform/network/cookieHeaderNames';
import { errorMessage, isCanceledRequest } from '@/platform/network/errors';
import { REQUEST_CANCELED_MESSAGE, type Fetcher } from '@/platform/network/request';
import { managedCookieHeaderOrThrow, type ManagedCookieReadResult } from '@/platform/network/managedCookies';
import type { UserIdentity } from '@/domain/forum/models';
import { parseHtml } from '@/domain/forum/html';
import {
  siteSessionStateFromEvents,
  type AccountStatusObservation,
  type SiteSessionEvent
} from '@/domain/session/siteSessionState';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  markDiagnosticStage,
  withDiagnosticFetcher
} from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { checkYaohuoLoginDirect, fetchYaohuoHtml } from './reader';
import { yaohuoLoginRequiredError } from './sessionParser';
import { parseYaohuoProfileFields } from './userParser';
import { parseYaohuoListDocument } from './feedParser';
import { YAOHUO_BASE_URL, yaohuoUserProfileActivityUrl } from './protocol';

async function enrichYaohuoAccountName(user: UserIdentity, fetcher: Fetcher, signal: AbortSignal) {
  if ((user.displayName || user.username).trim() !== user.id) return user;
  const profilePage = await fetchYaohuoHtml(
    `${YAOHUO_BASE_URL}/bbs/userinfo.aspx?touserid=${encodeURIComponent(user.id)}&siteid=1000`,
    fetcher,
    { signal, validateLogin: false }
  );
  const profileRoot = parseHtml(profilePage.html);
  const parsedProfile = parseYaohuoProfileFields(profileRoot, { id: user.id, username: user.username });
  const profile: UserIdentity = {
    ...user,
    username: parsedProfile.username,
    displayName: parsedProfile.displayName,
    avatar: parsedProfile.avatar,
    levelLabel: parsedProfile.levelLabel
  };
  if ((profile.displayName || profile.username).trim() !== user.id) return profile;

  const topicUrl = yaohuoUserProfileActivityUrl(profileRoot, user.id, 'topics', profilePage.url);
  if (!topicUrl) return profile;
  const topicPage = await fetchYaohuoHtml(topicUrl, fetcher, { signal, validateLogin: false });
  const topicAuthor = parseYaohuoListDocument(parseHtml(topicPage.html), topicPage.html, {
    limit: 30,
    page: 1,
    allowEmpty: true
  }).items.find((topic) => topic.author && topic.author !== user.id)?.author;
  return topicAuthor ? { ...profile, username: topicAuthor, displayName: topicAuthor } : profile;
}

export async function readYaohuoAccountStatus({
  fetcher,
  readManagedCookieHeader,
  signal,
  identityOnly = false
}: {
  fetcher: Fetcher;
  readManagedCookieHeader: (exactUrl: string) => Promise<ManagedCookieReadResult>;
  signal: AbortSignal;
  identityOnly?: boolean;
}): Promise<AccountStatusObservation> {
  const trace = beginDiagnosticTrace('session', 'refresh', { source: 'yaohuo' });
  try {
    const cookieHeader = managedCookieHeaderOrThrow(await readManagedCookieHeader(accountStatusUrl.yaohuo));
    if (signal.aborted) throw new Error(REQUEST_CANCELED_MESSAGE);
    const cookieSummary = summarizeCookieHeader(cookieHeader).names;
    const diagnosticFetcher = withDiagnosticFetcher(trace, fetcher);
    markDiagnosticStage(trace, 'credential', { source: 'yaohuo', hasCredential: Boolean(cookieHeader) });
    const check = await checkYaohuoLoginDirect({ yaohuoFetcher: diagnosticFetcher, signal });
    const expired = 'reason' in check && check.reason === 'expired';
    if (check.reason === 'verification') throw yaohuoLoginRequiredError('verification');
    if (!check.ok && !expired) throw new Error(check.message || '妖火登录状态暂时无法确认。');
    if (expired) {
      if (signal.aborted) throw new Error(REQUEST_CANCELED_MESSAGE);
      finishDiagnosticTrace(trace, 'success', { source: 'yaohuo' });
      return {
        session: siteSessionStateFromEvents('yaohuo', [
          {
            type: 'cookie-loaded',
            cookieSummary,
            hasVerification: false,
            loggedIn: false,
            currentUser: null,
            at: new Date().toISOString()
          }
        ])
      };
    }
    const verifiedUser = 'currentUser' in check ? check.currentUser : undefined;
    if (!verifiedUser) throw new Error('妖火登录状态暂时无法确认。');
    let currentUser = verifiedUser;
    let profileError: unknown;
    try {
      if (!identityOnly) currentUser = await enrichYaohuoAccountName(verifiedUser, diagnosticFetcher, signal);
    } catch (error) {
      if (signal.aborted || isCanceledRequest(error)) throw error;
      profileError = error;
    }
    if (signal.aborted) throw new Error(REQUEST_CANCELED_MESSAGE);
    finishDiagnosticTrace(trace, profileError ? 'partial' : 'success', {
      source: 'yaohuo',
      ...(profileError ? { reason: normalizeDiagnosticReason(profileError) } : {})
    });
    const events: SiteSessionEvent[] = [
      {
        type: 'cookie-loaded',
        cookieSummary,
        hasVerification: false,
        loggedIn: true,
        currentUser,
        at: new Date().toISOString()
      }
    ];
    if (profileError) events.push({ type: 'check-failed', message: errorMessage(profileError) });
    return {
      failed: Boolean(profileError),
      session: siteSessionStateFromEvents('yaohuo', events)
    };
  } catch (error) {
    const canceled = signal.aborted || isCanceledRequest(error);
    finishDiagnosticTrace(trace, canceled ? 'canceled' : 'failure', {
      source: 'yaohuo',
      reason: canceled ? 'canceled' : normalizeDiagnosticReason(error)
    });
    throw error;
  }
}

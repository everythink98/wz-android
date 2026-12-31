import type { SessionSource } from '@/domain/forum/sourceCatalog';
import { expiredSiteSession, type AccountStatusObservation } from '@/domain/session/siteSessionState';
import type { ManagedCookieReadResult } from '@/platform/network/managedCookies';
import { type Fetcher } from '@/platform/network/request';
import { rejectUnauthorizedResponse } from './forumAuthorization';
import { isRawUnauthorized } from '@/platform/network/writeOutcome';
import { readLinuxDoAccountStatus } from '@/sources/linuxdo/accountStatus';
import { readNodeSeekAccountStatus } from '@/sources/nodeseek/accountStatus';
import { readYaohuoAccountStatus } from '@/sources/yaohuo/accountStatus';
import { runForumSourceReadAttempt } from './forumSourceReadAttempt';

export function readAccountStatus(
  source: SessionSource,
  {
    fetcher: transport,
    linuxDoUserAgent,
    requireLinuxDoInitialization,
    nodeSeekUserAgent,
    readManagedCookieHeader,
    signal,
    yaohuoIdentityOnly,
    foreground
  }: {
    fetcher: Fetcher;
    linuxDoUserAgent: string;
    requireLinuxDoInitialization?: boolean;
    nodeSeekUserAgent: string;
    readManagedCookieHeader: (exactUrl: string) => Promise<ManagedCookieReadResult>;
    signal: AbortSignal;
    yaohuoIdentityOnly?: boolean;
    foreground?: boolean;
  }
): Promise<AccountStatusObservation> {
  const read = (fetcher: Fetcher) => {
    switch (source) {
      case 'linuxdo':
      case 'nodeseek': {
        const linuxDo = source === 'linuxdo';
        const readStatus = linuxDo ? readLinuxDoAccountStatus : readNodeSeekAccountStatus;
        const userAgent = linuxDo ? linuxDoUserAgent : nodeSeekUserAgent;
        return runForumSourceReadAttempt(
          source,
          fetcher,
          (scopedFetcher) =>
            readStatus({
              fetcher: scopedFetcher,
              readManagedCookieHeader,
              signal,
              foreground,
              userAgent,
              ...(linuxDo && requireLinuxDoInitialization && { requireInitialization: true })
            }),
          () => !signal.aborted
        );
      }
      case 'yaohuo':
        return readYaohuoAccountStatus({ fetcher, readManagedCookieHeader, signal, identityOnly: yaohuoIdentityOnly });
    }
  };
  if (source === 'linuxdo') return read(transport);
  return read(rejectUnauthorizedResponse(source, transport)).catch((error: unknown) => {
    if (!isRawUnauthorized(error)) throw error;
    return { session: expiredSiteSession(source) };
  });
}

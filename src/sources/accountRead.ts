import type { SessionSource } from '@/domain/forum/sourceCatalog';
import { siteSessionStateFromEvents, type AccountStatusObservation } from '@/domain/session/siteSessionState';
import type { ManagedCookieReadResult } from '@/platform/network/managedCookies';
import type { Fetcher } from '@/platform/network/request';
import { readLinuxDoAccountStatus } from '@/sources/linuxdo/accountStatus';
import { readNodeSeekAccountStatus } from '@/sources/nodeseek/accountStatus';
import { readYaohuoAccountStatus } from '@/sources/yaohuo/accountStatus';
import { runForumSourceReadAttempt } from './forumSourceReadAttempt';

export function readAccountStatus(
  source: SessionSource,
  {
    fetcher,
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
  const read = () => {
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
  return read().catch((error) => {
    if (
      source === 'linuxdo' ||
      !error ||
      typeof error !== 'object' ||
      (error as { reason?: unknown }).reason !== 'http-401'
    )
      throw error;
    return {
      session: siteSessionStateFromEvents(source, [{ type: 'login-expired', message: '登录状态已失效' }])
    };
  });
}

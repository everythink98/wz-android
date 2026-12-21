import type { SessionSite } from '@/domain/session/siteSessionState';
import type { AccountVerificationRequest } from '@/platform/query/readRecovery';
import type { AccountRuntime as Account } from './accountCapabilities';

export function createAccountSurfaceOpener({
  center,
  hosts
}: {
  center: Pick<Account['center'], 'handleAccountCenterCommand'>;
  hosts: Pick<
    Account['hosts'],
    'showLinuxDoVerification' | 'requestNodeSeekVerification' | 'requestYaohuoVerification'
  >;
}) {
  return (site: SessionSite, message?: string, request?: AccountVerificationRequest) => {
    // Login always uses the same command as the account center. Only an explicit
    // website check or a pending read can launch a verification document.
    if (!request) {
      void center.handleAccountCenterCommand({ type: 'open-login', site, message, origin: 'route' });
      return;
    }
    if (site === 'linuxdo') return hosts.showLinuxDoVerification(message, request);
    if ('queryKey' in request) {
      const accepted =
        site === 'nodeseek'
          ? hosts.requestNodeSeekVerification(message, request)
          : hosts.requestYaohuoVerification(message, request);
      return Promise.resolve(accepted);
    } else if (request.kind === 'website') {
      void center.handleAccountCenterCommand({ type: 'verify-site', site, websiteOnly: request });
    }
  };
}

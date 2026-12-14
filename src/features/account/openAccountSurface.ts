import type { SessionSite } from '@/domain/session/siteSessionState';
import type { LinuxDoVerificationRequest } from '@/platform/query/readRecovery';
import type { useAccountRuntime } from './useAccountRuntime';

export function createAccountSurfaceOpener({
  center,
  hosts
}: Pick<ReturnType<typeof useAccountRuntime>, 'center' | 'hosts'>) {
  return (site: SessionSite, message?: string, request?: LinuxDoVerificationRequest) => {
    // Login always uses the same command as the account center. Only an explicit
    // website check or a pending read can launch a verification document.
    if (!request) {
      void center.handleAccountCenterCommand({ type: 'open-login', site, message, origin: 'route' });
      return;
    }
    if (site === 'linuxdo') return hosts.showLinuxDoVerification(message, request);
    if ('queryKey' in request) {
      if (site === 'nodeseek') hosts.requestNodeSeekVerification(message, request);
      else hosts.showYaohuoLogin(message, request);
    } else if (request.kind === 'website') {
      void center.handleAccountCenterCommand({ type: 'verify-site', site, websiteOnly: request });
    }
  };
}

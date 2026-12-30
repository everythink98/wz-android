import { LINUXDO_CREDIT_URL, LinuxDoCreditError } from '@/domain/forum/linuxDoCredit';
import { cookieNamesFromHeader } from '@/platform/network/cookieHeaderNames';
import { readManagedCookieHeader } from '@/platform/network/managedCookies';
import { RequestCanceledError } from '@/platform/network/request';

// The account overview can offer connection locally. An unavailable cookie reader
// is inconclusive, so let the authenticated account request decide in that case.
export async function checkLinuxDoCreditSession(signal: AbortSignal) {
  const cookies = await readManagedCookieHeader(`${LINUXDO_CREDIT_URL}/`);
  if (signal.aborted) throw new RequestCanceledError();
  if (cookies.status === 'ok' && !cookieNamesFromHeader(cookies.header).includes('linux_do_credit_session_id'))
    throw new LinuxDoCreditError('disconnected', '尚未连接 LDC');
}

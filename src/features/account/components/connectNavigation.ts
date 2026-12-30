const CONNECT = 'https://connect.linux.do/';
const APPROVE = CONNECT + 'oauth2/approve';

// The confirmation link belongs to one authorization. Only a user gesture
// may open it, and a rejected approval must never be replayed by refresh.
export function isConnectApproval(url?: string | null) {
  if (!url) return false;
  return url === APPROVE || url.startsWith(APPROVE + '/') || url.startsWith(APPROVE + '?');
}

export function connectFailure(url: string, status: number) {
  if (!url.startsWith(CONNECT)) return;
  if (status === 400) {
    return { restart: true, message: 'LINUX DO Connect 未接受这次授权（HTTP 400），请重新连接。' };
  }
  if (status >= 500 && status < 600) {
    return {
      restart: isConnectApproval(url),
      message: `LINUX DO Connect 暂时无法完成授权（HTTP ${status}），请稍后重试。`
    };
  }
}

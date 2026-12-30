import type { Source } from '@/domain/forum/sourceCatalog';

// A probe is anonymous. A reachable NodeSeek homepage need not be readable.
// Both the live probe and its journal entry carry the page evidence separately.
export function forumConnectivityResponse(
  source: Source,
  status: number,
  evidence?: 'invalid_response' | 'verification_required' | 'http_error'
) {
  const http = ` · HTTP ${status}`;
  if (evidence === 'invalid_response')
    return { outcome: 'failure', reason: evidence, message: '已转到其他网站' + http } as const;
  if (evidence === 'verification_required')
    return { outcome: 'blocked', reason: evidence, message: '需网站验证' + http } as const;
  if (source === 'nodeseek' && status === 403)
    return { outcome: 'success', reason: undefined, message: '连接正常' + http } as const;
  if (status >= 200 && status < 300)
    return { outcome: 'success', reason: undefined, message: '可访问' + http } as const;
  return { outcome: 'failure', reason: 'http_error', message: '站点返回错误' + http } as const;
}

import { useEffect } from 'react';
import type { ForumReadPlan } from '@/domain/forum/readPlan';
import type { SourceErrorInfo } from '@/domain/forum/models';

// A cold link can bypass the feed. The account owner decides when a saved
// session is ready to check and joins checks already in progress.
export function useYaohuoReadRestore(
  active: boolean,
  reconcile: (source: 'yaohuo', action: 'initial') => Promise<unknown>
) {
  useEffect(() => {
    if (active) void reconcile('yaohuo', 'initial');
  }, [active, reconcile]);
}

// A restricted read can lose access before a new account snapshot is published.
// Keep that evidence local to the current read and never infer logout from a failed check.
export function yaohuoReadBlock(
  plan: ForumReadPlan,
  ...errors: (SourceErrorInfo | null | undefined)[]
): SourceErrorInfo | undefined {
  if (plan.source !== 'yaohuo') return;
  if (plan.state === 'blocked') {
    const { reason } = plan;
    if (reason === 'identity-pending') return { reason, kind: 'ordinary', message: '正在确认妖火登录状态' };
    if (reason === 'identity-unavailable')
      return { reason, kind: 'ordinary', message: '暂时无法确认妖火登录状态', retryable: true };
    if (reason === 'login-required')
      return { reason, kind: 'login-required', message: '登录妖火后查看', loginRequired: true };
    return;
  }
  const denied = errors.find((error) => error?.kind === 'login-required' || error?.kind === 'login-expired');
  if (denied) return { ...denied, message: '登录妖火后查看', loginRequired: true };
}

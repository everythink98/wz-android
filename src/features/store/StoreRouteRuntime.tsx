import { useMemo, useState, type ReactNode } from 'react';
import type { SiteSessionViewModel } from '@/domain/session/siteSessionState';
import type { Fetcher } from '@/platform/network/request';
import type { StoreAccess } from '@/platform/network/storeAccess';
import { useScopedVisit, useVisitCallback } from '@/ui/hooks/useScopedVisit';
import { createRouteRuntime } from '@/ui/navigation/createRouteRuntime';

export interface StoreRouteRuntimeValue {
  active: boolean;
  enabled: boolean;
  session: SiteSessionViewModel;
  sessionEpoch: number;
  access: StoreAccess;
  readSignal: AbortSignal | undefined;
  fetcher: Fetcher;
  notify: (message: string) => void;
  accountCommand: (command: NonNullable<ReturnType<typeof storeAccountAction>['command']>) => Promise<void>;
}

export type StorePaymentChecks = Map<string, { phase: 'checking' | 'cashier' | 'lost-receipt' }>;

type StoreRuntime = StoreRouteRuntimeValue & {
  accountAction: ReturnType<typeof storeAccountAction>;
  paymentChecks: StorePaymentChecks;
  identity: string;
  confirmed: boolean;
  guestFor?: string;
  setGuestFor: (identity?: string) => void;
};
const { Provider, useRuntime: useStoreRouteRuntime } = createRouteRuntime<StoreRuntime>('StoreRouteRuntimeProvider');
export { useStoreRouteRuntime };

function storeAccountAction(session: SiteSessionViewModel) {
  if (session.hasConfirmedAccount && session.identityTrust === 'confirmed' && session.currentUser)
    return { label: '使用 L 站账号连接', command: undefined };
  if (session.status === 'verification-required')
    return { label: '验证 L 站账号', command: { type: 'open-linuxdo-verification' } } as const;
  if (session.currentUser || session.identityTrust === 'unknown')
    return { label: '核对 L 站账号', command: { type: 'check-site', site: 'linuxdo' } } as const;
  return { label: '登录 L 站', command: { type: 'open-login', site: 'linuxdo', origin: 'route' } } as const;
}

// The guest choice lasts for this forum session across both account and post entries.
export function StoreRouteRuntimeProvider({ value, children }: { value: StoreRouteRuntimeValue; children: ReactNode }) {
  const [guestFor, setGuestFor] = useState<string>();
  // 账号核对和导航都会卸载订单页。跨页面只保留买家、单号和待核对原因。
  const [paymentChecks] = useState<StorePaymentChecks>(() => new Map());
  const identity = JSON.stringify([value.sessionEpoch, value.session.currentUser?.id]);
  // A manual disconnect can outlive the route, but never the forum session that requested it.
  const session = useScopedVisit(value.enabled ? identity : null);
  const notify = useVisitCallback(session, value.notify);
  const runtime = useMemo(() => {
    const accountAction = storeAccountAction(value.session);
    return {
      ...value,
      identity,
      accountAction,
      confirmed: !accountAction.command,
      notify,
      guestFor,
      setGuestFor,
      paymentChecks
    };
  }, [value, identity, notify, guestFor, paymentChecks]);
  return <Provider value={runtime}>{children}</Provider>;
}

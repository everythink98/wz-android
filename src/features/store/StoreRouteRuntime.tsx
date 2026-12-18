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
  fetcher: Fetcher;
  notify: (message: string) => void;
  login: () => void;
}

type StoreRuntime = StoreRouteRuntimeValue & {
  identity: string;
  confirmed: boolean;
  guestFor?: string;
  setGuestFor: (identity?: string) => void;
};
const { Provider, useRuntime: useStoreRouteRuntime } = createRouteRuntime<StoreRuntime>('StoreRouteRuntimeProvider');
export { useStoreRouteRuntime };

export function storeAccountActionLabel(session: SiteSessionViewModel) {
  if (session.status === 'verification-required') return '验证 L 站账号';
  return session.currentUser || session.identityTrust === 'unknown' ? '核对 L 站账号' : '登录 L 站';
}

// The guest choice lasts for this forum session across both account and post entries.
export function StoreRouteRuntimeProvider({ value, children }: { value: StoreRouteRuntimeValue; children: ReactNode }) {
  const [guestFor, setGuestFor] = useState<string>();
  const identity = JSON.stringify([value.sessionEpoch, value.session.currentUser?.id]);
  const { canWrite, identityTrust, currentUser } = value.session;
  const confirmed = !!(canWrite && identityTrust === 'confirmed' && currentUser);
  // A manual disconnect can outlive the route, but never the forum session that requested it.
  const session = useScopedVisit(value.enabled ? identity : null);
  const notify = useVisitCallback(session, value.notify);
  const runtime = useMemo(
    () => ({ ...value, identity, confirmed, notify, guestFor, setGuestFor }),
    [value, identity, confirmed, notify, guestFor]
  );
  return <Provider value={runtime}>{children}</Provider>;
}

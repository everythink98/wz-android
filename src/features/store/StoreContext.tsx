import { useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useQueryClient } from '@tanstack/react-query';
import * as WebBrowser from 'expo-web-browser';
import { useMemo, useCallback, useLayoutEffect, type ReactNode } from 'react';
import type { StoreSystemStatus } from '@/domain/store/catalog';
import { StoreError, type StoreDestination, type StoreEntry } from '@/domain/store/store';
import type { StoreAccess, StoreSession } from '@/platform/network/storeAccess';
import { forumQueryKeys } from '@/platform/query/serverState';
import { createStoreGateway, type StoreGateway } from '@/sources/storeGateway';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { goBackFromFocusedRoute } from '@/ui/navigation/appRouteActions';
import { createRouteRuntime } from '@/ui/navigation/createRouteRuntime';
import { openHttpUrl } from '@/ui/navigation/openHttpUrl';
import { useStoreRouteRuntime, type StorePaymentChecks } from './StoreRouteRuntime';
import { StoreImages } from './StoreImage';

type StoreTarget = StoreEntry | { kind: 'order'; orderNo: string; buyer: string };
export type StoreStackParams = { StorePage: { target: StoreTarget } };

function orderTarget(target: StoreDestination, session?: StoreSession): StoreTarget | undefined {
  if (target.kind !== 'order') return target;
  if (session) return { ...target, buyer: session.uid };
}
export type StorePageProps = NativeStackScreenProps<StoreStackParams, 'StorePage'>;
export type StoreConnection =
  | { phase: 'restoring' | 'connecting' | 'guest' }
  | { phase: 'checking-account' | 'awaiting-account' }
  | { phase: 'prompt' }
  | { phase: 'connected'; session: StoreSession }
  | { phase: 'disconnecting' };

export interface CatalogSearches {
  term: (page: string) => string | undefined;
  change: (page: string, term: string | null) => void;
}

interface StoreOwner {
  session?: StoreSession;
  confirmed: boolean;
  lifetime: AbortSignal;
  scope: string;
  status?: StoreSystemStatus;
  phase: StoreConnection['phase'];
  error?: string;
  reload: () => void;
  catalogs: CatalogSearches;
  connect: () => void;
  dismissPrompt: (choice: 'cancel' | 'browse') => void;
  checkAccount: (page: string) => void;
  confirm: () => void;
  disconnect: () => Promise<void>;
  expire: () => void;
}

export type StoreContextValue = Pick<StoreOwner, 'scope' | 'status' | 'connect' | 'disconnect'> & {
  owned: boolean;
  active: boolean;
  isCurrent: () => boolean;
  gateway: StoreGateway;
  queryKey: readonly string[];
  user?: Pick<StoreSession, 'uid' | 'username' | 'trustLevel'>;
  open: (destination: StoreDestination) => void;
  replace: (destination: StoreDestination) => void;
  back: () => void;
  openExternal: (url: string) => void;
  pay: StoreAccess['pay'];
  paymentChecks: StorePaymentChecks;
  notify: (message: string) => void;
};
export const { Provider: StoreOwnerProvider, useRuntime: useStoreOwner } =
  createRouteRuntime<StoreOwner>('StoreOwnerProvider');
const { Provider: PageProvider, useRuntime: useStore } = createRouteRuntime<StoreContextValue>('StorePageProvider');
export { useStore };

export function StorePageProvider({
  value,
  readSignal,
  children
}: {
  value: StoreContextValue;
  readSignal?: AbortSignal;
  children: ReactNode;
}) {
  return (
    <PageProvider value={value}>
      <StoreImages route={value.active ? readSignal : undefined}>{children}</StoreImages>
    </PageProvider>
  );
}

const storePrefix = [...forumQueryKeys.source('linuxdo'), 'ldc-store'] as const;
export const storeSystemStatusKey = [...storePrefix, 'system-status'] as const;
export function storeQueryKey(scope: string) {
  return [...storePrefix, scope] as const;
}
export function useStorePage(navigation: StorePageProps['navigation']): StoreContextValue {
  const { scope, session, lifetime, status, confirmed, connect, disconnect, expire } = useStoreOwner();
  const { active: foreground, fetcher, access, notify, paymentChecks } = useStoreRouteRuntime();
  const focused = useIsFocused();
  const client = useQueryClient();
  // Ownership can outlast a foreground visit. It never grants request permission.
  const owned = focused && (!session || confirmed);
  const active = foreground && owned;
  const visit = useScopedVisit(active ? scope : null);
  const isCurrent = useCallback(
    () => visit.isCurrent() && navigation.isFocused() && !lifetime.aborted && (!session || session.isCurrent()),
    [lifetime, session, navigation, visit]
  );
  const queryKey = useMemo(() => storeQueryKey(scope), [scope]);
  // Only the focused page can issue reads in this route's scope. Retire its
  // in-flight queries with the visit, before the next page can reuse them.
  useLayoutEffect(() => {
    if (!active) return;
    return () => {
      void client.cancelQueries({ queryKey });
    };
  }, [active, client, queryKey]);
  const gateway = useMemo(
    () =>
      createStoreGateway({ session, fetcher, lifetime, canRead: isCurrent, canWrite: isCurrent, onExpired: expire }),
    [session, fetcher, lifetime, isCurrent, expire]
  );
  return useMemo<StoreContextValue>(
    () => ({
      owned,
      active,
      isCurrent,
      user: session && { uid: session.uid, username: session.username, trustLevel: session.trustLevel },
      queryKey,
      gateway,
      status,
      scope,
      connect,
      disconnect,
      notify,
      paymentChecks,
      open(destination) {
        const target = orderTarget(destination, session);
        if (target && isCurrent()) navigation.push('StorePage', { target });
      },
      replace(destination) {
        const target = orderTarget(destination, session);
        if (target && isCurrent()) navigation.replace('StorePage', { target });
      },
      back: () => goBackFromFocusedRoute(navigation),
      openExternal(url) {
        if (isCurrent()) openHttpUrl(url, notify, WebBrowser.openBrowserAsync);
      },
      async pay(url, signal, onMounted) {
        if (!isCurrent() || !session) throw new StoreError('请重新打开订单核对账号');
        await access.pay(url, signal, onMounted);
      }
    }),
    [
      access,
      active,
      connect,
      disconnect,
      gateway,
      isCurrent,
      navigation,
      notify,
      owned,
      paymentChecks,
      queryKey,
      scope,
      session,
      status
    ]
  );
}

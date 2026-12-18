import { useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useQueryClient } from '@tanstack/react-query';
import * as WebBrowser from 'expo-web-browser';
import { useMemo, useCallback, useLayoutEffect } from 'react';
import type { StoreSystemStatus } from '@/domain/store/catalog';
import { StoreError, type StoreDestination } from '@/domain/store/store';
import type { StoreAccess, StoreSession } from '@/platform/network/storeAccess';
import { forumQueryKeys } from '@/platform/query/serverState';
import { createStoreGateway, type StoreGateway } from '@/sources/storeGateway';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { goBackFromFocusedRoute } from '@/ui/navigation/appRouteActions';
import { createRouteRuntime } from '@/ui/navigation/createRouteRuntime';
import { openHttpUrl } from '@/ui/navigation/openHttpUrl';
import { useStoreRouteRuntime } from './StoreRouteRuntime';

export type StoreStackParams = { StorePage: { target: StoreDestination } };
export type StorePageProps = NativeStackScreenProps<StoreStackParams, 'StorePage'>;
export type StoreConnection =
  | { phase: 'restoring' | 'resuming' | 'connecting' | 'guest' }
  | { phase: 'awaiting-account'; requested: boolean }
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
  skip: () => void;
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
  notify: (message: string) => void;
};
export const { Provider: StoreOwnerProvider, useRuntime: useStoreOwner } =
  createRouteRuntime<StoreOwner>('StoreOwnerProvider');
export const { Provider: StorePageProvider, useRuntime: useStore } =
  createRouteRuntime<StoreContextValue>('StorePageProvider');

export function storeQueryKey(scope: string) {
  return ['forum', 'linuxdo', 'ldc-store', scope] as const;
}
export function useStorePage(navigation: StorePageProps['navigation']): StoreContextValue {
  const { scope, session, lifetime, status, confirmed, connect, disconnect, expire } = useStoreOwner();
  const { active: foreground, fetcher, access, notify } = useStoreRouteRuntime();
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
      open(target) {
        if (isCurrent()) navigation.push('StorePage', { target });
      },
      replace(target) {
        if (isCurrent()) navigation.replace('StorePage', { target });
      },
      back: () => goBackFromFocusedRoute(navigation),
      openExternal(url) {
        if (isCurrent()) openHttpUrl(url, notify, WebBrowser.openBrowserAsync);
      },
      async pay(url, signal, onMounted) {
        if (!isCurrent() || !session) throw new StoreError('请重新打开订单核对账号');
        try {
          await access.pay(url, signal, onMounted);
        } finally {
          for (const kind of ['ldc-account', 'ldc-transactions'] as const) {
            void client.invalidateQueries({
              queryKey: forumQueryKeys.accountDataPrefix('linuxdo', kind),
              refetchType: 'none'
            });
          }
        }
      }
    }),
    [
      access,
      active,
      client,
      connect,
      disconnect,
      gateway,
      isCurrent,
      navigation,
      notify,
      owned,
      queryKey,
      scope,
      session,
      status
    ]
  );
}

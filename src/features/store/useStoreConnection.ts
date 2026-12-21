import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { StoreError } from '@/domain/store/store';
import { RequestCanceledError } from '@/platform/network/request';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useScopedVisit, useVisitCallback } from '@/ui/hooks/useScopedVisit';
import { storeQueryKey, type StoreConnection } from './StoreContext';
import { useStoreRouteRuntime } from './StoreRouteRuntime';

export function useStoreConnection(owner: string, focused: boolean, onLogin: (page: string) => void) {
  const {
    session: forum,
    confirmed,
    notify,
    access,
    active: foreground,
    accountAction,
    accountCommand,
    identity,
    guestFor,
    setGuestFor
  } = useStoreRouteRuntime();
  const active = foreground && focused;
  const visit = useScopedVisit(active ? owner : null);
  const client = useQueryClient();
  function initialConnection(): StoreConnection {
    if (guestFor === identity) return { phase: 'guest' };
    return confirmed ? { phase: 'restoring' } : { phase: 'awaiting-account', requested: false };
  }
  const [connection, set] = useState(initialConnection);
  const restoring = connection.phase === 'restoring' || connection.phase === 'resuming';
  const attempt = restoring ? 'restore' : connection.phase === 'connecting' ? 'connect' : undefined;
  // A second store opened from a topic can replace the single authorization while this route stays mounted.
  if (focused && connection.phase === 'connected' && !connection.session.isAttached()) set(initialConnection());
  if (restoring && guestFor === identity) set({ phase: 'guest' });
  // A forum check may confirm the same owner without changing the session epoch.
  // Keep the guest catalog mounted while resuming its explicitly submitted search.
  if (connection.phase === 'awaiting-account' && confirmed) {
    set({ phase: connection.requested ? 'resuming' : 'restoring' });
  }
  let phase: StoreConnection['phase'] = connection.phase;
  if (connection.phase === 'awaiting-account') {
    if (connection.requested) phase = 'guest';
    else if (!forum.isVerifying && !forum.loggingOut) phase = 'prompt';
  }
  const connectionRef = useCommittedRef(connection);
  const [controller, setController] = useState(() => new AbortController());
  const lifetime = controller.signal;
  useLayoutEffect(() => () => controller.abort(), [controller]);
  useLayoutEffect(() => {
    // Keep an established session across a topic visit. Only a read-only restore may resume on return.
    if (focused) {
      if (controller.signal.aborted) setController(new AbortController());
    } else if (attempt) {
      controller.abort();
      if (attempt === 'connect') set({ phase: 'guest' });
    }
  }, [attempt, controller, focused]);
  const session = connection.phase === 'connected' ? connection.session : undefined;
  const scope = JSON.stringify([owner, session ? (confirmed ? session.uid : 'blocked') : 'guest']);
  useLayoutEffect(
    () => () => {
      client.removeQueries({ queryKey: storeQueryKey(scope) });
    },
    [client, scope]
  );

  const report = useLatestCallback((error: unknown) => {
    if (active && !lifetime.aborted) notify(error instanceof StoreError ? error.message : '请稍后重新连接 LD 士多');
  });
  useEffect(() => {
    if (!focused || !attempt || lifetime.aborted) return;
    void access[attempt](lifetime)
      .then((next) => {
        if (lifetime.aborted) return;
        if (next) {
          setGuestFor(undefined);
          set({ phase: 'connected', session: next });
        } else {
          set({ phase: attempt === 'restore' ? 'prompt' : 'guest' });
        }
      })
      .catch((error) => {
        if (lifetime.aborted) return;
        if (error instanceof RequestCanceledError) {
          set({ phase: 'guest' });
          return;
        }
        report(error);
        set({ phase: 'prompt' });
      });
  }, [access, attempt, focused, lifetime, report, setGuestFor]);
  const end = useCallback(
    async (expired: boolean) => {
      if (
        !session?.isAttached() ||
        lifetime.aborted ||
        connectionRef.current.phase !== 'connected' ||
        connectionRef.current.session !== session
      )
        return;
      // Claim the transition before another 401 can dispatch a second deletion.
      connectionRef.current = { phase: 'disconnecting' };
      set(connectionRef.current);
      try {
        await access.disconnect();
        if (!lifetime.aborted) {
          if (!expired) setGuestFor(identity);
          set({ phase: expired ? 'prompt' : 'guest' });
          if (!expired || visit.isCurrent()) notify(expired ? '士多授权已过期，请重新连接' : '已断开士多连接');
        }
      } catch (error) {
        if (expired) report(error);
        else notify(error instanceof StoreError ? error.message : '未能断开士多连接，请重试');
        if (!lifetime.aborted) {
          set(!expired && session.isCurrent() ? { phase: 'connected', session } : { phase: 'prompt' });
        }
      }
    },
    [access, lifetime, notify, report, session, identity, setGuestFor, connectionRef, visit]
  );
  const expire = useCallback(() => {
    void end(true);
  }, [end]);
  const disconnect = useCallback(() => end(false), [end]);
  useLayoutEffect(() => {
    if (!session?.validUntil || !active) return;
    const expires = session.validUntil;
    // Android timers take signed 32-bit millisecond delays.
    let timer: ReturnType<typeof setTimeout>;
    function check() {
      const remaining = expires - Date.now();
      if (remaining <= 0) expire();
      else timer = setTimeout(check, Math.min(remaining, 2147483647));
    }
    check();
    return () => clearTimeout(timer);
  }, [active, session, expire]);

  const connect = useCallback(() => {
    if (!lifetime.aborted)
      set((previous) =>
        previous.phase === 'guest' || (previous.phase === 'awaiting-account' && previous.requested)
          ? { phase: 'prompt' }
          : previous
      );
  }, [lifetime]);
  const prompt = useScopedVisit(active && phase === 'prompt' ? owner : null);
  const dismissPrompt = useVisitCallback(prompt, (choice: 'cancel' | 'browse') => {
    if (lifetime.aborted) return;
    if (choice === 'browse') setGuestFor(identity);
    set({ phase: 'guest' });
  });
  const checkAccount = useVisitCallback(visit, (page: string) => {
    if (lifetime.aborted || !accountAction.command || (phase !== 'prompt' && phase !== 'connected')) return;
    onLogin(page);
    // An attached store stays blocked until the forum identity is confirmed.
    if (phase === 'prompt') {
      setGuestFor(undefined);
      set({ phase: 'awaiting-account', requested: true });
    }
    accountCommand(accountAction.command);
  });
  const confirm = useVisitCallback(prompt, () => {
    if (lifetime.aborted || !confirmed) return;
    set((previous) => (previous.phase === 'prompt' ? { phase: 'connecting' } : previous));
  });
  return {
    scope,
    lifetime,
    session,
    phase,
    confirmed,
    connect,
    disconnect,
    expire,
    dismissPrompt,
    checkAccount,
    confirm
  };
}

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useLayoutEffect, useState } from 'react';
import { StoreError } from '@/domain/store/store';
import { RequestCanceledError } from '@/platform/network/request';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { storeQueryKey, type StoreConnection } from './StoreContext';
import { useStoreRouteRuntime } from './StoreRouteRuntime';

type Connection = StoreConnection & { lifetime: AbortController };

export function useStoreConnection(owner: string, focused: boolean, onLogin: (page: string) => void) {
  const runtime = useStoreRouteRuntime();
  const { confirmed, identity, guestFor, accountAction, access, active, session: forum } = runtime;
  const visible = focused && active;
  const live = useCommittedRef(visible);
  const client = useQueryClient();
  const id = useId();
  const accountBusy = forum.isVerifying || forum.loggingOut || forum.status === 'authorizing';
  const start = (): StoreConnection => {
    if (guestFor === identity) return { phase: 'guest' };
    if (accountBusy) return { phase: 'awaiting-account' };
    if (confirmed) return { phase: 'restoring' };
    return { phase: 'prompt' };
  };
  const [entry, set] = useState<Connection>(() => ({ ...start(), lifetime: new AbortController() }));
  const currentRef = useCommittedRef(entry);
  const { phase, lifetime } = entry;
  const session = phase === 'connected' ? entry.session : undefined;
  const scope = JSON.stringify([id, owner, session?.uid]);

  // 同一轮恢复或连接获得的 Session 共用其生命周期，断开或离开才撤销。
  function move(next: StoreConnection, renew = false, expected = entry) {
    if (currentRef.current !== expected || lifetime.signal.aborted) return;
    const value = { ...next, lifetime: renew ? new AbortController() : lifetime };
    currentRef.current = value;
    set(value);
    return value;
  }
  useLayoutEffect(() => {
    if (lifetime.signal.aborted) set((prev) => ({ ...prev, lifetime: new AbortController() }));
    return () => lifetime.abort();
  }, [lifetime]);
  useLayoutEffect(() => {
    const queryKey = storeQueryKey(scope);
    if (!confirmed && session) client.removeQueries({ queryKey });
    return () => client.removeQueries({ queryKey });
  }, [client, scope, session, confirmed]);

  const acquire = useLatestCallback(async () => {
    if (!focused || currentRef.current !== entry || lifetime.signal.aborted) return;
    try {
      const next = await (phase === 'connecting' ? access.connect(lifetime.signal) : access.restore(lifetime.signal));
      if (next) move({ phase: 'connected', session: next });
      else move({ phase: 'prompt' });
    } catch (error) {
      if (error instanceof RequestCanceledError) return move({ phase: 'guest' });
      if (move({ phase: 'prompt' }) && live.current)
        runtime.notify(error instanceof StoreError ? error.message : '请稍后重新连接 LD 士多');
    }
  });
  const reconcile = useLatestCallback(() => {
    if (!focused && phase === 'connecting') return move({ phase: 'guest' }, true);
    if (phase === 'connected' && visible && confirmed && !entry.session.isAttached()) return move(start(), true);
    if (!focused && phase === 'restoring') return move({ phase: 'awaiting-account' }, true);
    if (phase === 'awaiting-account' && focused && !accountBusy) return move(start());
    if (!confirmed && phase === 'restoring') move(start(), true);
  });
  useLayoutEffect(() => {
    reconcile();
  }, [reconcile, focused, visible, confirmed, phase, accountBusy, guestFor]);
  useEffect(() => {
    if (focused && (phase === 'restoring' || phase === 'connecting')) void acquire();
  }, [phase, lifetime, focused, acquire]);

  async function disconnect(expired = false) {
    if (!session || !live.current) return;
    const ending = move({ phase: 'disconnecting' });
    if (!ending) return;
    try {
      await access.disconnect();
      if (!move({ phase: expired ? 'prompt' : 'guest' }, true, ending)) return;
      if (!expired) runtime.setGuestFor(identity);
      if (live.current) runtime.notify(expired ? '士多授权已过期，请重新连接' : '已断开士多连接');
    } catch (error) {
      move(expired ? { phase: 'prompt' } : entry, expired, ending);
      if (!expired) runtime.notify(error instanceof StoreError ? error.message : '未能断开士多连接，请重试');
    }
  }
  const expire = useLatestCallback((expected: Connection) => {
    if (expected === entry) void disconnect(true);
  });
  useEffect(() => {
    if (!visible || !session?.validUntil) return;
    const timer = setTimeout(() => expire(entry), Math.max(0, session.validUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [expire, visible, session, entry]);

  return {
    scope,
    lifetime: lifetime.signal,
    session,
    phase,
    confirmed,
    connect: () => {
      if (phase === 'guest') move({ phase: 'prompt' });
    },
    dismissPrompt: (choice: 'browse' | 'cancel') => {
      if (phase === 'prompt' && move({ phase: 'guest' }) && choice === 'browse') runtime.setGuestFor(identity);
    },
    checkAccount: (page: string) => {
      if (!accountAction.command || !visible || lifetime.signal.aborted) return;
      if (!session && accountAction.command.type === 'check-site') {
        const checking = move({ phase: 'checking-account' });
        if (!checking) return;
        runtime.setGuestFor(undefined);
        onLogin(page);
        // The command can finish anonymously or return early without changing the account key.
        const finish = () => move({ phase: 'awaiting-account' }, false, checking);
        void runtime.accountCommand(accountAction.command).then(finish, finish);
        return;
      }
      onLogin(page);
      void runtime.accountCommand(accountAction.command);
    },
    confirm: () => {
      if (phase === 'prompt' && confirmed && visible && move({ phase: 'connecting' }, true))
        runtime.setGuestFor(undefined);
    },
    disconnect: () => disconnect(),
    expire: () => {
      void disconnect(true);
    }
  };
}

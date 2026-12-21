import { useCallback, useLayoutEffect } from 'react';
import { markAccountSessionHandoffPending } from '@/platform/storage/accountSessionStore';
import { withAbortableTimeout } from '@/platform/network/request';
import { getDefaultAndroidWebViewUserAgent } from '@/platform/android/androidWebViewUserAgent';
import { sanitizeWebViewUserAgent } from '@/platform/android/userAgent';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { cookieNamesFromHeader } from '@/platform/network/cookieHeaderNames';
import { readManagedCookieHeader } from '@/platform/network/managedCookies';
import type { SessionSite } from '@/domain/session/siteSessionState';
import { sessionSources, sourceCatalog, type Source } from '@/domain/forum/sourceCatalog';
import {
  beginAccountSurface,
  type createAuthSurfaceRegistry,
  hasAuthSurfaceBarrierForSource,
  isAuthTicketOpen,
  openSurfacePreparation,
  releaseAuthSurface,
  type AccountSurface,
  type AccountSurfacePreparation,
  type AuthSurfaceTicket
} from '@/domain/session/authSurfaceCoordinator';
import type { CredentialSite } from '@/domain/session/sessionContracts';
import type { SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import type { useLocalIdentityRestore } from './useLocalIdentityRestore';
import type { createLinuxDoCookieHandoff } from './linuxDoCookieHandoff';
import { readAccountSessionSnapshot, nodeSeekLoginCookies } from './accountSessionSnapshot';

type Identity = ReturnType<typeof useLocalIdentityRestore>;

export function useAuthSurfacePreparation({
  getUserAgent,
  commitUserAgent,
  getVisibleContentSources,
  forumSessionEpochsRef,
  registry,
  authSurfaceLifetimeRef,
  bumpAuthSurfaces,
  clearCredentialLoginIntent,
  notifyRef,
  linuxDoCookies,
  cancelLogoutWaiters,
  readSessionRuntimeSnapshot,
  beginAccountIdentityCheck
}: {
  getUserAgent: Identity['getUserAgent'];
  commitUserAgent: Identity['commitUserAgent'];
  getVisibleContentSources: () => readonly Source[];
  forumSessionEpochsRef: { readonly current: ForumSessionEpochs };
  registry: ReturnType<typeof createAuthSurfaceRegistry>;
  authSurfaceLifetimeRef: { current: AbortController };
  bumpAuthSurfaces: () => void;
  clearCredentialLoginIntent: (site: CredentialSite, reason?: 'storage_error') => void;
  notifyRef: { readonly current: (message: string) => void };
  linuxDoCookies: Pick<ReturnType<typeof createLinuxDoCookieHandoff>, 'adoptPreparation' | 'invalidateBarrier'>;
  cancelLogoutWaiters: () => void;
  readSessionRuntimeSnapshot: (source: SessionSite) => SessionRuntimeSnapshot;
  beginAccountIdentityCheck: (source: SessionSite, generation: number) => void;
}) {
  const refreshAnonymousUserAgent = useCallback(
    async (source: SessionSite, ownsSession: () => boolean) => {
      if (source === 'yaohuo') return;
      const previous = getUserAgent(source);
      if (!previous) return;
      const current = () => ownsSession() && getUserAgent(source) === previous;
      // Explicit logout clears login cookies but can leave a valid website challenge clearance.
      // An unavailable provider or cookie store must not break login or undo a successful logout.
      const next = await withAbortableTimeout(
        async (signal) => {
          const agent = sanitizeWebViewUserAgent(await getDefaultAndroidWebViewUserAgent());
          if (!agent || agent === previous || signal.aborted || !current()) return;
          const cookies = await readManagedCookieHeader(sourceCatalog[source].baseUrl + '/');
          if (cookies.status !== 'ok') return;
          const names = cookieNamesFromHeader(cookies.header);
          const login = source === 'linuxdo' ? ['_t'] : nodeSeekLoginCookies;
          if (names.includes('cf_clearance') || names.some((name) => login.includes(name))) return;
          return agent;
        },
        { timeoutMs: 5000 }
      ).catch(() => undefined);
      if (next && current()) commitUserAgent(source, next);
    },
    [commitUserAgent, getUserAgent]
  );
  const prepareAnonymousBrowser = useCallback(
    (account: SessionRuntimeSnapshot, ready: Promise<void>, isPreparing: () => boolean) => {
      const { source, sessionEpoch } = account;
      if (
        source === 'yaohuo' ||
        !getUserAgent(source) ||
        account.sessionTransitionPending ||
        account.authenticated ||
        readAccountSessionSnapshot(source).currentUser
      )
        return ready;
      const owner = authSurfaceLifetimeRef.current.signal;
      const ownsDocument = () =>
        !owner.aborted &&
        getVisibleContentSources().includes(source) &&
        forumSessionEpochsRef.current[source] === sessionEpoch &&
        isPreparing();
      return ready.then(() => (ownsDocument() ? refreshAnonymousUserAgent(source, ownsDocument) : undefined));
    },
    [authSurfaceLifetimeRef, forumSessionEpochsRef, getVisibleContentSources, getUserAgent, refreshAnonymousUserAgent]
  );
  const getWebViewPreparation = useCallback(
    (source: SessionSite) => openSurfacePreparation(registry, source),
    [registry]
  );
  const watchAuthSurfacePreparation = useCallback(
    (preparation: AccountSurfacePreparation, owner: AbortSignal) => {
      const { source, surface } = preparation.ticket;
      const isCurrent = () =>
        !owner.aborted &&
        authSurfaceLifetimeRef.current.signal === owner &&
        getWebViewPreparation(source) === preparation;
      void preparation.promise.then(
        () => {
          if (!isCurrent()) return;
          preparation.prepared();
          bumpAuthSurfaces();
        },
        () => {
          preparation.failed('登录会话保存失败，请关闭后重试');
          if (!isCurrent()) return;
          if (surface === `${source}-login`) clearCredentialLoginIntent(source, 'storage_error');
          bumpAuthSurfaces();
          notifyRef.current(preparation.error);
        }
      );
    },
    [authSurfaceLifetimeRef, bumpAuthSurfaces, getWebViewPreparation, clearCredentialLoginIntent, notifyRef]
  );
  useLayoutEffect(() => {
    const previousOwner = authSurfaceLifetimeRef.current.signal;
    if (previousOwner.aborted) {
      authSurfaceLifetimeRef.current = new AbortController();
      const owner = authSurfaceLifetimeRef.current.signal;
      for (const source of sessionSources) {
        const preparation = getWebViewPreparation(source);
        if (preparation && !preparation.ready && !preparation.error && getVisibleContentSources().includes(source))
          watchAuthSurfacePreparation(preparation, owner);
      }
      if (
        getVisibleContentSources().includes('linuxdo') &&
        (hasAuthSurfaceBarrierForSource(registry, 'linuxdo') ||
          registry.visible === 'linuxdo-login' ||
          registry.visible === 'linuxdo-credit')
      )
        linuxDoCookies.adoptPreparation(previousOwner, owner);
    }
    const owner = authSurfaceLifetimeRef.current;
    return () => {
      owner.abort();
      cancelLogoutWaiters();
    };
  }, [
    authSurfaceLifetimeRef,
    registry,
    cancelLogoutWaiters,
    getVisibleContentSources,
    getWebViewPreparation,
    linuxDoCookies,
    watchAuthSurfacePreparation
  ]);
  const beginAuthSurfaceTicket = useCallback(
    (surface: AccountSurface, visible = true) => {
      const { ticket, preparation } = beginAccountSurface(
        registry,
        surface,
        visible,
        readSessionRuntimeSnapshot,
        (account, opening, newlyOpened) => {
          if (account.source === 'linuxdo' && newlyOpened) linuxDoCookies.invalidateBarrier();
          return prepareAnonymousBrowser(account, markAccountSessionHandoffPending(account.source), () =>
            isAuthTicketOpen(registry, opening)
          );
        }
      );
      if (preparation) watchAuthSurfacePreparation(preparation, authSurfaceLifetimeRef.current.signal);
      bumpAuthSurfaces();
      if (surface === ticket.source + '-login') beginAccountIdentityCheck(ticket.source, ticket.generation);
      return ticket;
    },
    [
      authSurfaceLifetimeRef,
      registry,
      beginAccountIdentityCheck,
      bumpAuthSurfaces,
      linuxDoCookies,
      prepareAnonymousBrowser,
      readSessionRuntimeSnapshot,
      watchAuthSurfacePreparation
    ]
  );
  const releaseAuthSurfaceTickets = useCallback(
    (tickets: readonly AuthSurfaceTicket[]) => {
      let released = false;
      for (const ticket of tickets) {
        if (releaseAuthSurface(registry, ticket.surface, ticket.generation)) released = true;
      }
      if (released) bumpAuthSurfaces();
    },
    [bumpAuthSurfaces, registry]
  );
  const showUnresolvedHandoff = useCallback(() => {
    if (!authSurfaceLifetimeRef.current.signal.aborted) bumpAuthSurfaces();
  }, [authSurfaceLifetimeRef, bumpAuthSurfaces]);
  const authSurfaceBlockMessage = (source: SessionSite) => {
    const preparation = getWebViewPreparation(source);
    return preparation && !preparation.ready ? preparation.error || '正在保存登录交接状态…' : '';
  };

  return {
    refreshAnonymousUserAgent,
    prepareAnonymousBrowser,
    getWebViewPreparation,
    authSurfaceBlockMessage,
    beginAuthSurfaceTicket,
    releaseAuthSurfaceTickets,
    showUnresolvedHandoff
  };
}

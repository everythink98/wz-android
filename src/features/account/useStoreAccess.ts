import type { QueryClient } from '@tanstack/react-query';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { WebView } from 'react-native-webview';
import { resolveForumReadPlan } from '@/domain/forum/readPlan';
import type { AuthSurfaceCloseReason, AuthSurfaceTicket } from '@/domain/session/authSurfaceCoordinator';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import { isConfirmedWritableSnapshot, isSameSessionScope } from '@/domain/session/writableSessionGate';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { RequestCanceledError } from '@/platform/network/request';
import {
  createStoreAuthorization,
  StoreAccessError,
  type StoreAuthorizationOptions,
  type StoreDocument
} from '@/sources/storeAuthorization';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { subscribeBackground, useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { invalidateLinuxDoCreditQueries, type CreditQueryOwner } from './useLinuxDoCreditAuthController';

type StoreAccessOptions = Omit<StoreAuthorizationOptions, 'present' | 'dismiss'> & {
  client: QueryClient;
  appActive: boolean;
  beginSurface: () => AuthSurfaceTicket | null;
  finishSurface: (
    ticket: AuthSurfaceTicket,
    reason: AuthSurfaceCloseReason,
    options: { untouchedLogin: boolean }
  ) => Promise<AccountReconcileResult> | null;
  getUserAgent: () => string;
  prepareCookieBarrier: () => Promise<void>;
  ensureProxyReady: () => Promise<void>;
  proxyBlocked: () => boolean;
};

type StoreOpening = {
  ticket: AuthSurfaceTicket;
  credit?: CreditQueryOwner;
  document: StoreDocument;
  signal: AbortSignal;
  cancel: () => void;
  surface:
    | { phase: 'preparing'; controller: AbortController; onMounted?: () => void }
    | { phase: 'mounted'; view: WebView | null };
  completion: ReturnType<typeof Promise.withResolvers<string | null>>;
};

export function useStoreAccess(options: StoreAccessOptions) {
  const active = useRef<StoreOpening | null>(null);
  const [prepared, setPrepared] = useState<{ opening: StoreOpening; userAgent: string } | null>(null);
  // Preparation and backgrounding can commit together. Never attach a new WebView in that commit.
  const panel = !options.appActive && prepared?.opening.surface.phase === 'preparing' ? null : prepared;
  const webViewRef = useCallback(
    (view: WebView | null) => {
      const opening = active.current;
      if (!opening || opening !== panel?.opening) return;
      // Detaching a mounted view cannot undo cookie changes it may have made.
      const previous = opening.surface;
      if (view || previous.phase === 'mounted') {
        opening.surface = { phase: 'mounted', view };
        if (previous.phase === 'preparing') previous.onMounted?.();
      }
    },
    [panel]
  );
  const sameOwner = useLatestCallback((ticket: AuthSurfaceTicket) => {
    const runtime = options.runtime();
    return runtime.sourceEnabled === true && runtime.authenticated && isSameSessionScope(runtime, ticket);
  });
  const close = useLatestCallback((reason: AuthSurfaceCloseReason, result?: string | StoreAccessError) => {
    const opening = active.current;
    if (!opening) return;
    active.current = null;
    const { signal, cancel, completion, ticket, surface } = opening;
    signal.removeEventListener('abort', cancel);
    if (surface.phase === 'preparing') surface.controller.abort();
    else {
      if (opening.credit) invalidateLinuxDoCreditQueries(options.client, 'none', opening.credit);
      try {
        surface.view?.stopLoading();
      } catch {
        // A crashed WebView can already be detached. Its ticket still owns the handoff.
      }
    }
    setPrepared(null);
    // The account host records the WebView unmount and hands cookies back before reconciliation finishes.
    void Promise.resolve(options.finishSurface(ticket, reason, { untouchedLogin: surface.phase === 'preparing' }))
      .then((settled) => {
        if (signal.aborted || !sameOwner(ticket) || reason === 'navigation-away' || reason === 'switch-surface') {
          throw new RequestCanceledError();
        }
        if (result instanceof StoreAccessError) throw result;
        if (settled?.status !== 'same' || settled.partial || options.runtime().sessionTransitionPending) {
          throw new StoreAccessError('请先在账号中心核对 L 站登录状态');
        }
        completion.resolve(result ?? null);
      })
      .catch(completion.reject);
  });
  const present = useLatestCallback(async (document: StoreDocument, signal: AbortSignal, onMounted?: () => void) => {
    if (signal.aborted) throw new RequestCanceledError();
    const current = options.runtime();
    if (!options.appActive || active.current || !isConfirmedWritableSnapshot(current) || options.proxyBlocked()) {
      throw new StoreAccessError('请先确认网络与 L 站登录状态');
    }
    // The cashier may affect this ledger even if its page never returns a receipt.
    const buyer = document.kind === 'pay' ? options.currentUser() : undefined;
    const credit = buyer && { plan: resolveForumReadPlan('linuxdo', 'account-data', true, current), userId: buyer.id };
    const ticket = options.beginSurface();
    if (!ticket) throw new StoreAccessError('请先关闭其他登录或验证页面');
    const controller = new AbortController();
    const opening: StoreOpening = {
      ticket,
      credit,
      document,
      signal,
      surface: { phase: 'preparing', controller, onMounted },
      completion: Promise.withResolvers<string | null>(),
      cancel: () => {
        if (active.current === opening) close('cancel');
      }
    };
    active.current = opening;
    signal.addEventListener('abort', opening.cancel, { once: true });
    void Promise.all([
      options.prepareCookieBarrier(),
      options.ensureProxyReady(),
      resolveWebViewUserAgent(options.getUserAgent(), controller.signal)
    ])
      .then(([, , userAgent]) => {
        if (active.current !== opening) return;
        if (!sameOwner(ticket) || signal.aborted) return close('cancel');
        if (options.proxyBlocked()) return close('cancel', new StoreAccessError('网络尚未就绪'));
        setPrepared({ opening, userAgent });
      })
      .catch(() => {
        if (active.current === opening) close('cancel', new StoreAccessError('页面未能打开，请检查网络后重试'));
      });
    return opening.completion.promise;
  });

  const foreground = useScopedVisit(options.appActive ? 'store' : null, subscribeBackground);
  const current = useCommittedRef({
    ...options,
    present,
    canOpen: foreground.isCurrent,
    dismiss: () => close('cancel')
  });
  const [{ access, retire }] = useState(() => createStoreAuthorization(() => current.current));
  useLayoutEffect(
    () =>
      subscribeBackground(() => {
        if (active.current?.surface.phase === 'preparing') close('cancel');
      }),
    [close]
  );
  useLayoutEffect(() => {
    const opening = active.current;
    if (!opening) return;
    if (!sameOwner(opening.ticket)) close(options.runtime().sourceEnabled !== true ? 'source-disabled' : 'cancel');
    else if (!options.appActive && opening.surface.phase === 'preparing') close('cancel');
    else if (options.proxyBlocked()) close('cancel', new StoreAccessError('网络状态已变化，请重新打开'));
  });
  useLayoutEffect(
    () => () => {
      retire();
      const opening = active.current;
      if (!opening) return;
      active.current = null;
      opening.signal.removeEventListener('abort', opening.cancel);
      if (opening.surface.phase === 'preparing') opening.surface.controller.abort();
      opening.completion.reject(new RequestCanceledError());
    },
    [retire]
  );

  return {
    access,
    close,
    panel: panel && {
      document: panel.opening.document,
      generation: panel.opening.ticket.generation,
      webViewRef,
      userAgent: panel.userAgent,
      isCurrent: () =>
        active.current === panel.opening &&
        sameOwner(panel.opening.ticket) &&
        !panel.opening.signal.aborted &&
        !options.proxyBlocked(),
      finish: (result?: string | StoreAccessError) => {
        if (active.current !== panel.opening) return;
        close(result instanceof StoreAccessError ? 'cancel' : result ? 'success' : 'close-button', result);
      }
    }
  };
}

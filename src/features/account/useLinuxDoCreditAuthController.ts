import type { QueryClient } from '@tanstack/react-query';
import { createRef, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { WebView, WebViewMessageEvent } from 'react-native-webview';
import type { ForumReadPlan } from '@/domain/forum/readPlan';
import {
  isSameAuthTicket,
  type AuthSurfaceCloseReason,
  type AuthSurfaceTicket
} from '@/domain/session/authSurfaceCoordinator';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import { accountSessionIdentityKey } from '@/domain/session/siteSessionState';
import {
  isConfirmedSession,
  isConfirmedWritableSnapshot,
  isSameSessionScope,
  type SessionRuntimeSnapshot
} from '@/domain/session/writableSessionGate';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { nativeSecureRandomHex } from '@/platform/android/secureRandom';
import { isLinuxDoCreditAuthMessage } from './linuxDoCreditAuthScript';
import { forumQueryKeys } from '@/platform/query/serverState';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { subscribeBackground } from '@/ui/hooks/useScopedVisit';

type CreditAuthMode = 'manual' | 'silent';
type CreditAttempt = {
  ticket: AuthSurfaceTicket;
  originIsFocused?: () => boolean;
  controller: AbortController;
  mode: CreditAuthMode;
  timeout?: ReturnType<typeof setTimeout>;
  webViewRef: RefObject<WebView | null>;
  completion: ReturnType<typeof Promise.withResolvers<void>>;
};
type CreditAuthDocument = { userAgent: string } & ({ mode: 'manual' } | { mode: 'silent'; nonce: string });

type CreditAuthorization =
  | { phase: 'idle' }
  | { phase: 'preparing' | 'failed'; attempt: CreditAttempt }
  | { phase: 'prepared'; attempt: CreditAttempt; document: CreditAuthDocument }
  | { phase: 'settling'; attempt: CreditAttempt; reason: AuthSurfaceCloseReason };

const creditQueryKinds = ['ldc-account', 'ldc-transactions'] as const;
const idle = { phase: 'idle' } as const;

function opening(state: CreditAuthorization) {
  return state.phase === 'idle' || state.phase === 'settling' ? undefined : state.attempt;
}

export type CreditQueryOwner = { plan: ForumReadPlan; userId: string };

export function invalidateLinuxDoCreditQueries(
  client: QueryClient,
  refetchType: 'active' | 'none' = 'active',
  owner?: CreditQueryOwner
) {
  for (const kind of creditQueryKinds) {
    void client.invalidateQueries({
      queryKey: owner
        ? forumQueryKeys.accountData({ ...owner, kind })
        : forumQueryKeys.accountDataPrefix('linuxdo', kind),
      exact: !!owner,
      refetchType
    });
  }
}

export function useLinuxDoCreditAuthController({
  client,
  appActive,
  beginSurface,
  canStartSilent,
  finishSurface,
  forumLoginGeneration,
  getUserAgent,
  notify,
  prepareCookieBarrier,
  prepareSurfaceOpen,
  readRuntime,
  showVerification,
  isScreenActive,
  subscribeNavigation,
  surfaceVisible
}: {
  client: QueryClient;
  appActive: boolean;
  beginSurface: (mode: CreditAuthMode) => AuthSurfaceTicket;
  canStartSilent: () => boolean;
  finishSurface: (
    ticket: AuthSurfaceTicket,
    reason: AuthSurfaceCloseReason,
    options?: { onVerificationRequired: () => boolean }
  ) => Promise<AccountReconcileResult> | null;
  showVerification: () => boolean;
  forumLoginGeneration: number | undefined;
  getUserAgent: () => string;
  notify: (message: string) => void;
  prepareCookieBarrier: () => Promise<void>;
  prepareSurfaceOpen: () => boolean | void;
  readRuntime: () => SessionRuntimeSnapshot;
  isScreenActive: () => boolean;
  subscribeNavigation: (listener: () => void) => () => void;
  surfaceVisible: boolean;
}) {
  const [state, setState] = useState<CreditAuthorization>(idle);
  const auth = useRef<{
    state: CreditAuthorization;
    attempted?: AuthSurfaceTicket;
    manualAfterSilent?: object;
  }>({ state });
  // Commands must see the new owner before React commits the corresponding document.
  const publish = useCallback((next: CreditAuthorization) => {
    auth.current.state = next;
    setState(next);
  }, []);
  const appActiveRef = useCommittedRef(appActive);
  useLayoutEffect(() => {
    if (forumLoginGeneration === undefined) return;
    // A forum login can replace LDC even if the same forum user returns.
    delete auth.current.attempted;
    for (const kind of creditQueryKinds)
      client.removeQueries({ queryKey: forumQueryKeys.accountDataPrefix('linuxdo', kind) });
  }, [client, forumLoginGeneration]);

  const close = useCallback(
    (reason: AuthSurfaceCloseReason = 'close-button'): Promise<void> => {
      delete auth.current.manualAfterSilent;
      const current = auth.current.state;
      if (current.phase === 'idle') return Promise.resolve();
      const { attempt } = current;
      if (current.phase === 'settling') return attempt.completion.promise;
      const closing = { phase: 'settling' as const, attempt, reason };
      publish(closing);
      attempt.controller.abort();
      clearTimeout(attempt.timeout);
      try {
        attempt.webViewRef.current?.stopLoading();
      } finally {
        const manualSuccess = attempt.mode === 'manual' && reason === 'success';
        const reconciliation = finishSurface(
          attempt.ticket,
          reason,
          manualSuccess
            ? {
                onVerificationRequired: () => {
                  if (
                    auth.current.state !== closing ||
                    !appActiveRef.current ||
                    !isScreenActive() ||
                    attempt.originIsFocused?.() === false ||
                    !showVerification()
                  )
                    return false;
                  invalidateLinuxDoCreditQueries(client, 'none');
                  return true;
                }
              }
            : undefined
        );
        void Promise.resolve(reconciliation)
          .then((result) => {
            if (
              auth.current.state !== closing ||
              !result ||
              (result.status !== 'same' && result.status !== 'changed') ||
              (attempt.mode === 'silent' && reason !== 'success')
            )
              return;
            const runtime = readRuntime();
            if (
              runtime.sourceEnabled === true &&
              !runtime.sessionTransitionPending &&
              runtime.identityKey === accountSessionIdentityKey(result.session)
            )
              invalidateLinuxDoCreditQueries(client);
          })
          .catch(() => undefined)
          .finally(() => {
            if (auth.current.state === closing) publish(idle);
            attempt.completion.resolve();
          });
      }
      return attempt.completion.promise;
    },
    [appActiveRef, client, finishSurface, isScreenActive, publish, readRuntime, showVerification]
  );
  const prepareDocument = useCallback(
    async (attempt: CreditAttempt) => {
      const preparing = { phase: 'preparing' as const, attempt };
      publish(preparing);
      try {
        const [, userAgent, nonce] = await Promise.all([
          prepareCookieBarrier(),
          resolveWebViewUserAgent(getUserAgent(), attempt.controller.signal),
          attempt.mode === 'silent' ? nativeSecureRandomHex(16) : Promise.resolve(null)
        ]);
        if (auth.current.state !== preparing) return;
        const runtime = readRuntime();
        if (runtime.sourceEnabled !== true || !isSameSessionScope(runtime, attempt.ticket)) {
          void close(runtime.sourceEnabled !== true ? 'source-disabled' : 'cancel');
          return;
        }
        if (attempt.originIsFocused?.() === false) {
          void close('navigation-away');
          return;
        }
        if (attempt.mode === 'silent') {
          if (!nonce || !/^[0-9a-f]{32}$/.test(nonce)) throw new Error('Invalid authorization nonce');
          publish({ phase: 'prepared', attempt, document: { userAgent, mode: 'silent', nonce } });
        } else publish({ phase: 'prepared', attempt, document: { userAgent, mode: 'manual' } });
      } catch {
        if (auth.current.state !== preparing) return;
        if (attempt.mode === 'silent') void close('cancel');
        else publish({ phase: 'failed', attempt });
      }
    },
    [close, getUserAgent, prepareCookieBarrier, publish, readRuntime]
  );
  const start = useCallback(
    (mode: CreditAuthMode, originIsFocused?: () => boolean) => {
      const attempt: CreditAttempt = {
        ticket: beginSurface(mode),
        originIsFocused,
        controller: new AbortController(),
        mode,
        webViewRef: createRef<WebView>(),
        completion: Promise.withResolvers<void>()
      };
      auth.current.attempted = attempt.ticket;
      if (mode === 'silent')
        attempt.timeout = setTimeout(() => {
          if (opening(auth.current.state) === attempt) void close('cancel');
        }, 30_000);
      const prepared = prepareDocument(attempt);
      return mode === 'silent' ? attempt.completion.promise : prepared;
    },
    [beginSurface, close, prepareDocument]
  );
  const open = useCallback(
    async (originIsFocused?: () => boolean) => {
      const current = auth.current.state;
      if (originIsFocused?.() === false || opening(current)?.mode === 'manual') return;
      if (current.phase === 'settling' && current.attempt.mode === 'manual' && current.reason === 'success')
        return current.attempt.completion.promise;
      const expected = readRuntime();
      if (current.phase !== 'idle' && current.attempt.mode === 'silent') {
        const completion = close('switch-surface');
        const request = {};
        auth.current.manualAfterSilent = request;
        await completion;
        if (auth.current.manualAfterSilent !== request) return;
        delete auth.current.manualAfterSilent;
        if (originIsFocused?.() === false) return;
      }
      const runtime = readRuntime();
      if (!isScreenActive() || !isConfirmedSession(runtime) || !isSameSessionScope(runtime, expected)) {
        notify('请先登录 linux.do，再连接 LDC。');
        return;
      }
      if (prepareSurfaceOpen() !== false) await start('manual', originIsFocused);
    },
    [close, notify, prepareSurfaceOpen, readRuntime, isScreenActive, start]
  );
  const connectSilently = useCallback((): Promise<void> => {
    const { state: current, attempted } = auth.current;
    if (current.phase !== 'idle')
      return current.phase === 'settling' || current.attempt.mode === 'silent'
        ? current.attempt.completion.promise
        : Promise.resolve();
    const runtime = readRuntime();
    if (
      !appActiveRef.current ||
      !isScreenActive() ||
      !isConfirmedWritableSnapshot(runtime) ||
      !canStartSilent() ||
      (attempted && isSameSessionScope(attempted, runtime))
    )
      return Promise.resolve();
    return start('silent');
  }, [appActiveRef, canStartSilent, readRuntime, isScreenActive, start]);

  useLayoutEffect(
    () =>
      subscribeBackground(() => {
        if (opening(auth.current.state)?.mode === 'silent') void close('cancel');
      }),
    [close]
  );
  const authorizing = !!opening(state);
  useLayoutEffect(() => {
    if (authorizing)
      return subscribeNavigation(() => {
        if (!isScreenActive()) void close('navigation-away');
      });
  }, [authorizing, close, isScreenActive, subscribeNavigation]);
  useLayoutEffect(() => {
    const runtime = readRuntime();
    const attempt = opening(auth.current.state);
    if (runtime.sourceEnabled !== true) void close('source-disabled');
    else if (!isScreenActive()) void close('navigation-away');
    else if (attempt && ((attempt.mode === 'silent' && !appActive) || !isSameSessionScope(runtime, attempt.ticket)))
      void close('cancel');
  });
  useEffect(
    () => () => {
      const attempt = opening(auth.current.state);
      auth.current = { state: idle };
      attempt?.controller.abort();
      clearTimeout(attempt?.timeout);
      attempt?.completion.resolve();
    },
    []
  );

  const panel = useMemo(() => {
    const attempt = opening(state);
    const document = state.phase === 'prepared' ? state.document : null;
    const ownsDocument = () => auth.current.state === state && state.phase === 'prepared';
    return {
      visible: surfaceVisible,
      preparing: state.phase === 'preparing',
      error: state.phase === 'failed' ? 'LDC 页面准备失败，请刷新重试。' : '',
      document,
      generation: attempt?.ticket.generation ?? 0,
      webViewRef: attempt?.webViewRef ?? createRef<WebView>(),
      close: () =>
        attempt && isSameAuthTicket(attempt.ticket, opening(auth.current.state)?.ticket) ? close() : Promise.resolve(),
      complete: () => (ownsDocument() ? close('success') : Promise.resolve()),
      retry() {
        if (state.phase !== 'failed' || auth.current.state !== state) return;
        state.attempt.controller.abort();
        void prepareDocument({ ...state.attempt, controller: new AbortController() });
      },
      failSilent() {
        if (document?.mode === 'silent' && ownsDocument()) void close('cancel');
      },
      handleMessage(event: WebViewMessageEvent) {
        if (!attempt || document?.mode !== 'silent' || !ownsDocument()) return;
        const runtime = readRuntime();
        if (
          !isScreenActive() ||
          !appActiveRef.current ||
          runtime.sourceEnabled !== true ||
          !isSameSessionScope(runtime, attempt.ticket)
        )
          return;
        const outcome = isLinuxDoCreditAuthMessage(event.nativeEvent.data, event.nativeEvent.url, document.nonce);
        if (outcome) void close(outcome === 'complete' ? 'success' : 'cancel');
      }
    };
  }, [appActiveRef, close, prepareDocument, readRuntime, isScreenActive, state, surfaceVisible]);
  const busy =
    state.phase !== 'idle' &&
    (state.attempt.mode === 'silent' || (state.phase === 'settling' && state.reason === 'success'));
  return { open, connectSilently, close, busy, panel };
}

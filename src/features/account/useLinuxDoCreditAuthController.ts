import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { WebView, WebViewMessageEvent } from 'react-native-webview';
import type {
  AuthSurfaceCloseReason,
  AuthSurfaceHandoff,
  AuthSurfaceTicket
} from '@/domain/session/authSurfaceCoordinator';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import { siteSessionIdentityKey } from '@/domain/session/siteSessionState';
import type { SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { nativeSecureRandomHex } from '@/platform/android/secureRandom';
import { isLinuxDoCreditAuthMessage } from '@/platform/network/linuxDoCreditAuthScript';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { initializeRef } from '@/ui/hooks/initializeRef';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

type CreditAuthMode = 'manual' | 'silent';
type CreditAuthOpening = {
  ticket: AuthSurfaceTicket;
  originIsFocused?: () => boolean;
  controller: AbortController;
  mode: CreditAuthMode;
  nonce: { phase: 'unissued' } | { phase: 'issued'; value: string };
  timeout?: ReturnType<typeof setTimeout>;
  completion: Promise<void>;
  resolve: () => void;
};
type CreditAuthDocument = { generation: number; userAgent: string } & (
  { mode: 'manual' } | { mode: 'silent'; nonce: string }
);

type CreditAuthState = {
  opening: { phase: 'idle' } | { phase: 'active'; opening: CreditAuthOpening };
  closing:
    | { phase: 'idle' }
    | { phase: 'settling'; promise: Promise<void>; mode: CreditAuthMode; reason: AuthSurfaceCloseReason };
  attempt: { phase: 'unattempted' } | { phase: 'attempted'; owner: string };
  revision: number;
  manualIntent: number;
};
type CreditAuthPreparation =
  | { phase: 'idle' | 'preparing' }
  | { phase: 'prepared'; document: CreditAuthDocument }
  | { phase: 'failed'; error: string };

const creditQueryKinds = ['ldc-account', 'ldc-transactions'] as const;

function creditOpening(state: CreditAuthState['opening']) {
  return state.phase === 'active' ? state.opening : null;
}
function creditClosing(state: CreditAuthState['closing']) {
  return state.phase === 'settling' ? state : null;
}
function matchesTicketOwner(
  runtime: SessionRuntimeSnapshot,
  owner: Pick<AuthSurfaceTicket, 'identityKey' | 'sessionEpoch'>
) {
  return runtime.identityKey === owner.identityKey && runtime.sessionEpoch === owner.sessionEpoch;
}
function isConfirmedForumUser(runtime: SessionRuntimeSnapshot) {
  return runtime.sourceEnabled !== false && runtime.authenticated && runtime.identityTrust === 'confirmed';
}
function attemptOwnerKey(runtime: Pick<SessionRuntimeSnapshot, 'identityKey' | 'sessionEpoch'>) {
  return runtime.identityKey + ':' + runtime.sessionEpoch;
}

export function invalidateLinuxDoCreditQueries(refetchType: 'active' | 'none' = 'active') {
  for (const kind of creditQueryKinds) {
    void appQueryClient.invalidateQueries({
      queryKey: forumQueryKeys.accountDataPrefix('linuxdo', kind),
      refetchType
    });
  }
}

export function useLinuxDoCreditAuthController({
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
  screenActive,
  surfaceVisible
}: {
  appActive: boolean;
  beginSurface: (mode: CreditAuthMode) => AuthSurfaceTicket;
  canStartSilent: () => boolean;
  finishSurface: (
    reason: AuthSurfaceCloseReason,
    handoff?: AuthSurfaceHandoff
  ) => Promise<AccountReconcileResult> | null;
  forumLoginGeneration: number | undefined;
  getUserAgent: () => string;
  notify: (message: string) => void;
  prepareCookieBarrier: () => Promise<void>;
  prepareSurfaceOpen: () => boolean | void;
  readRuntime: () => SessionRuntimeSnapshot;
  screenActive: boolean;
  surfaceVisible: boolean;
}) {
  const webViewRef = useRef<WebView>(null);
  const authRef = useRef<CreditAuthState>(null);
  initializeRef(authRef, () => ({
    opening: { phase: 'idle' },
    closing: { phase: 'idle' },
    attempt: { phase: 'unattempted' },
    revision: 0,
    manualIntent: 0
  }));
  const screenActiveRef = useCommittedRef(screenActive);
  const appActiveRef = useCommittedRef(appActive);
  const [generation, setGeneration] = useState(0);
  const [preparation, setPreparation] = useState<CreditAuthPreparation>({ phase: 'idle' });
  const [connectionFeedback, setConnectionFeedback] = useState<'idle' | 'connecting'>('idle');
  const busy = connectionFeedback === 'connecting';
  useLayoutEffect(() => {
    if (forumLoginGeneration === undefined) return;
    // A new forum login can replace the LDC session even when the confirmed forum user stays the same.
    authRef.current.attempt = { phase: 'unattempted' };
    for (const kind of creditQueryKinds)
      appQueryClient.removeQueries({ queryKey: forumQueryKeys.accountDataPrefix('linuxdo', kind) });
  }, [forumLoginGeneration]);
  const close = useCallback(
    (reason: AuthSurfaceCloseReason = 'close-button', handoff?: AuthSurfaceHandoff): Promise<void> => {
      ++authRef.current.manualIntent;
      const opening = creditOpening(authRef.current.opening);
      if (!opening) return creditClosing(authRef.current.closing)?.promise || Promise.resolve();
      authRef.current.opening = { phase: 'idle' };
      opening.controller.abort();
      clearTimeout(opening.timeout);
      const revision = ++authRef.current.revision;
      try {
        webViewRef.current?.stopLoading();
      } finally {
        setPreparation({ phase: 'idle' });
        if (reason === 'success') setConnectionFeedback('connecting');
        const reconciliation = handoff ? finishSurface(reason, handoff) : finishSurface(reason);
        const closing = Promise.resolve(reconciliation)
          .then((result) => {
            if (
              authRef.current.revision !== revision ||
              !result ||
              (result.status !== 'same' && result.status !== 'changed') ||
              (opening.mode === 'silent' && reason !== 'success')
            )
              return;
            const runtime = readRuntime();
            if (
              runtime.sourceEnabled === false ||
              runtime.authSurfaceOpen ||
              runtime.identityKey !== siteSessionIdentityKey(result.session)
            )
              return;
            invalidateLinuxDoCreditQueries();
          })
          .catch(() => undefined)
          .finally(() => {
            opening.resolve();
            if (creditClosing(authRef.current.closing)?.promise === closing) {
              authRef.current.closing = { phase: 'idle' };
            }
            if (authRef.current.revision === revision) setConnectionFeedback('idle');
          });
        authRef.current.closing = { phase: 'settling', promise: closing, mode: opening.mode, reason };
      }
      return authRef.current.closing.promise;
    },
    [finishSurface, readRuntime]
  );
  const prepareDocument = useCallback(
    async (opening: CreditAuthOpening) => {
      setPreparation({ phase: 'preparing' });
      try {
        const [, userAgent, nonce] = await Promise.all([
          prepareCookieBarrier(),
          resolveWebViewUserAgent(getUserAgent(), opening.controller.signal),
          opening.mode === 'silent' ? nativeSecureRandomHex(16) : Promise.resolve(null)
        ]);
        const runtime = readRuntime();
        if (
          creditOpening(authRef.current.opening) !== opening ||
          opening.controller.signal.aborted ||
          runtime.sourceEnabled === false ||
          !matchesTicketOwner(runtime, opening.ticket)
        )
          return;
        if (opening.originIsFocused?.() === false) {
          void close('navigation-away');
          return;
        }
        const document = { generation: opening.ticket.generation, userAgent };
        if (opening.mode === 'silent') {
          if (!nonce || !/^[0-9a-f]{32}$/.test(nonce)) throw new Error('Invalid authorization nonce');
          opening.nonce = { phase: 'issued', value: nonce };
          setPreparation({ phase: 'prepared', document: { ...document, mode: 'silent', nonce } });
        } else setPreparation({ phase: 'prepared', document: { ...document, mode: 'manual' } });
      } catch {
        if (creditOpening(authRef.current.opening) !== opening || opening.controller.signal.aborted) return;
        if (opening.mode === 'silent') {
          void close('cancel');
          return;
        }
        setPreparation({ phase: 'failed', error: 'LDC 页面准备失败，请刷新重试。' });
      }
    },
    [close, getUserAgent, prepareCookieBarrier, readRuntime]
  );
  const start = useCallback(
    (mode: CreditAuthMode, originIsFocused?: () => boolean) => {
      let resolve: () => void = () => undefined;
      const completion = new Promise<void>((done) => {
        resolve = done;
      });
      const opening: CreditAuthOpening = {
        ticket: beginSurface(mode),
        originIsFocused,
        controller: new AbortController(),
        mode,
        nonce: { phase: 'unissued' },
        completion,
        resolve
      };
      authRef.current.opening = { phase: 'active', opening };
      setGeneration(opening.ticket.generation);
      ++authRef.current.revision;
      setConnectionFeedback(mode === 'silent' ? 'connecting' : 'idle');
      if (mode === 'silent')
        opening.timeout = setTimeout(() => {
          if (creditOpening(authRef.current.opening) === opening) void close('cancel');
        }, 30_000);
      return { opening, prepared: prepareDocument(opening) };
    },
    [beginSurface, close, prepareDocument]
  );
  const open = useCallback(
    async (originIsFocused?: () => boolean) => {
      if (originIsFocused?.() === false || creditOpening(authRef.current.opening)?.mode === 'manual') return;
      const closing = creditClosing(authRef.current.closing);
      if (closing?.mode === 'manual' && closing.reason === 'success') return closing.promise;
      const expected = readRuntime();
      if (creditOpening(authRef.current.opening)?.mode === 'silent' || closing?.mode === 'silent') {
        const completion = close('switch-surface');
        const closeIntent = authRef.current.manualIntent;
        await completion;
        if (authRef.current.manualIntent !== closeIntent || originIsFocused?.() === false) return;
      }
      const runtime = readRuntime();
      if (!screenActiveRef.current || !isConfirmedForumUser(runtime) || !matchesTicketOwner(runtime, expected)) {
        notify('请先登录 linux.do，再连接 LDC。');
        return;
      }
      if (prepareSurfaceOpen() === false) return;
      authRef.current.attempt = { phase: 'attempted', owner: attemptOwnerKey(runtime) };
      await start('manual', originIsFocused).prepared;
    },
    [close, notify, prepareSurfaceOpen, readRuntime, screenActiveRef, start]
  );
  const connectSilently = useCallback((): Promise<void> => {
    const opening = creditOpening(authRef.current.opening);
    if (opening) return opening.mode === 'silent' ? opening.completion : Promise.resolve();
    const closing = creditClosing(authRef.current.closing);
    if (closing) return closing.promise;
    const runtime = readRuntime();
    const owner = attemptOwnerKey(runtime);
    if (
      !appActiveRef.current ||
      !screenActiveRef.current ||
      !isConfirmedForumUser(runtime) ||
      runtime.authSurfaceOpen ||
      !canStartSilent() ||
      (authRef.current.attempt.phase === 'attempted' && authRef.current.attempt.owner === owner)
    )
      return Promise.resolve();
    authRef.current.attempt = { phase: 'attempted', owner };
    return start('silent').opening.completion;
  }, [appActiveRef, canStartSilent, readRuntime, screenActiveRef, start]);
  const handleMessage = useCallback(
    (event: WebViewMessageEvent) => {
      const opening = creditOpening(authRef.current.opening);
      if (opening?.mode !== 'silent' || opening.nonce.phase !== 'issued') return;
      const runtime = readRuntime();
      if (
        opening.controller.signal.aborted ||
        !screenActiveRef.current ||
        !appActiveRef.current ||
        runtime.sourceEnabled === false ||
        !matchesTicketOwner(runtime, opening.ticket)
      )
        return;
      const outcome = isLinuxDoCreditAuthMessage(event.nativeEvent.data, event.nativeEvent.url, opening.nonce.value);
      if (outcome) void close(outcome === 'complete' ? 'success' : 'cancel');
    },
    [appActiveRef, close, readRuntime, screenActiveRef]
  );
  const failSilent = useCallback(
    (expectedGeneration: number) => {
      const opening = creditOpening(authRef.current.opening);
      if (opening?.mode === 'silent' && opening.ticket.generation === expectedGeneration) void close('cancel');
    },
    [close]
  );
  const retry = useCallback(() => {
    const previous = creditOpening(authRef.current.opening);
    if (!previous || preparation.phase !== 'failed' || previous.mode !== 'manual') return;
    previous.controller.abort();
    const opening = { ...previous, controller: new AbortController() };
    authRef.current.opening = { phase: 'active', opening };
    void prepareDocument(opening);
  }, [preparation.phase, prepareDocument]);
  useLayoutEffect(() => {
    const runtime = readRuntime();
    if (runtime.sourceEnabled === false) {
      void close('source-disabled');
      return;
    }
    if (!screenActive) {
      void close('navigation-away');
      return;
    }
    const opening = creditOpening(authRef.current.opening);
    if (opening?.mode === 'silent' && !appActive) {
      void close('cancel');
      return;
    }
    if (opening && !matchesTicketOwner(runtime, opening.ticket)) void close('cancel');
  });
  useEffect(
    () => () => {
      const opening = creditOpening(authRef.current.opening);
      opening?.controller.abort();
      clearTimeout(opening?.timeout);
      opening?.resolve();
      authRef.current.opening = { phase: 'idle' };
      ++authRef.current.revision;
      ++authRef.current.manualIntent;
    },
    []
  );
  const panel = useMemo(
    () => ({
      close,
      document: preparation.phase === 'prepared' ? preparation.document : null,
      error: preparation.phase === 'failed' ? preparation.error : '',
      generation,
      preparing: preparation.phase === 'preparing',
      retry,
      visible: surfaceVisible,
      webViewRef,
      handleMessage,
      failSilent
    }),
    [close, failSilent, generation, handleMessage, preparation, retry, surfaceVisible]
  );
  return { open, connectSilently, busy, panel };
}

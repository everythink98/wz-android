import { appQueryClient } from '@/platform/query/serverState';
import { useEffect, useRef } from 'react';
import { NativeModules } from 'react-native';
import type WebView from 'react-native-webview';
import type { WebViewMessageEvent } from 'react-native-webview';
import { useLinuxDoOperation } from '@/features/account/linuxDoOperation';
import { useVerificationController } from '@/features/account/useVerificationController';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import type { ReadRecovery } from '../../src/forum/readRecovery';
import type { ManagedCookieNativeModule } from '@/platform/network/managedCookies';
import { check } from '../proofCheck';

export const verificationRecoveryProofModes = ['cancel-reopen', 'inactive', 'scope-change', 'unmount'] as const;

type RecoveryProof = ReturnType<typeof useRecoveryProbe>;

export async function verifyRecoveryProof(
  mode: (typeof verificationRecoveryProofModes)[number],
  host: {
    hook: (useValue: () => RecoveryProof) => Promise<() => RecoveryProof>;
    unmount: () => void | Promise<void>;
    until: (test: () => unknown, message: string) => Promise<void>;
  }
) {
  const native: ManagedCookieNativeModule | undefined = NativeModules.NetworkProxyModule;
  check(typeof native?.readManagedCookieHeader === 'function', 'Missing Native managed cookie reader');
  const originalCookieRead = native.readManagedCookieHeader;
  let release = () => {};
  const handoff = new Promise<void>((resolve) => {
    release = resolve;
  });
  let handoffStarted = false;
  const resumed: string[] = [];
  const control = {
    active: true,
    scope: 'linuxdo:7:0',
    handoff: async () => {
      handoffStarted = true;
      if (mode !== 'cancel-reopen') await handoff;
    }
  };
  let mountedProbe: (() => RecoveryProof) | undefined;
  const recovery = (attempt: 'initial' | 'reopened'): ReadRecovery => ({
    queryKey: ['device-proof', mode],
    isCurrent: () => control.active,
    resume: async () => {
      resumed.push(attempt);
      return 'completed';
    }
  });
  let checking: Promise<void> | undefined;
  // Only this private fixture supplies cookies; the real initialization gate still validates the page and header.
  native.readManagedCookieHeader = async (url: string) => {
    check(url === 'https://linux.do/', 'Unexpected recovery cookie URL');
    return { status: 'ok', header: '_t=fixture-auth; _rt=fixture-runtime' };
  };
  try {
    const get = await host.hook(function useValue() {
      return useRecoveryProbe(control);
    });
    mountedProbe = get;
    const initialSession = get().readSurface().session;
    check(await get().showLinuxDoVerification('controlled proof', recovery('initial')), 'Verification did not open');
    await host.until(
      () => get().readSurface().visible && get().readSurface().session > initialSession,
      'Verification surface did not become ready'
    );
    if (mode === 'cancel-reopen') {
      const previousSession = get().readSurface().session;
      get().closeLinuxDoPanel();
      check(
        await get().showLinuxDoVerification('controlled reopen', recovery('reopened')),
        'Canceled verification could not reopen'
      );
      await host.until(
        () => get().readSurface().visible && get().readSurface().session > previousSession,
        'Reopened verification surface did not become ready'
      );
      get().observeInitializedPage();
      checking = get().checkLinuxDoCookie();
      await checking;
      checking = get().checkLinuxDoCookie();
      await checking;
      check(
        resumed.length === 1 && resumed[0] === 'reopened',
        `Current recovery was not resumed exactly once (handoff=${Number(handoffStarted)}, resume=${resumed})`
      );
    } else {
      get().observeInitializedPage();
      checking = get().checkLinuxDoCookie();
      await host.until(() => handoffStarted, 'Cookie handoff not reached');
      if (mode === 'inactive') control.active = false;
      if (mode === 'scope-change') control.scope = 'linuxdo:8:1';
      if (mode === 'unmount') {
        await host.unmount();
        await host.until(() => !get().readSurface().mounted, 'Verification hook did not unmount');
      }
      release();
      await checking;
      check(resumed.length === 0, 'Invalid recovery resumed its old request');
    }
  } finally {
    try {
      const probe = mountedProbe?.();
      if (probe?.readSurface().mounted) probe.closeLinuxDoPanel();
    } finally {
      release();
      try {
        if (checking) await Promise.allSettled([checking]);
      } finally {
        native.readManagedCookieHeader = originalCookieRead;
      }
    }
  }
}

function useRecoveryProbe(control: { active: boolean; scope: string; handoff: () => Promise<void> }) {
  const visible = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const { operation } = useLinuxDoOperation(appQueryClient);
  const controller = useVerificationController({
    getLinuxDoSurfaceGeneration: () => undefined,
    canOpenLinuxDoPanel: () => true,
    canRecheckPreviousAccount: () => false,
    awaitLinuxDoWebViewUnmount: async () => undefined,
    isRecoveryRouteFocused: () => true,
    onBeforeLinuxDoSurfaceOpened: () => undefined,
    onQueuedLinuxDoLoginCanceled: () => undefined,
    operation,
    fetcher: async () => {
      throw new Error('Unexpected live data request in verification proof');
    },
    handoffLinuxDoCookies: control.handoff,
    awaitLinuxDoCookieHandoff: control.handoff,
    getRecoveryScope: () => ({
      sourceEnabled: true,
      identityKey: control.scope,
      identityTrust: 'confirmed',
      sessionEpoch: 0
    }),
    changeNodeSeekLoginPanel: () => undefined,
    closeYaohuoLoginPanel: () => undefined,
    commitLinuxDoWebViewUserAgent: () => undefined,
    linuxDoWebViewRef: useRef<WebView | null>(null),
    isLinuxDoSurfaceVisible: () => visible.current,
    notify: () => undefined,
    onLoginWebViewFailure: () => undefined,
    onLinuxDoSurfaceClosed: () => {
      visible.current = false;
    },
    onLinuxDoSurfaceOpened: () => {
      visible.current = true;
    },
    prepareLinuxDoCookieResponseBarrier: async () => undefined,
    reconcileAccountStatus: async (): Promise<AccountReconcileResult> => ({
      status: 'same',
      session: {
        site: 'linuxdo',
        status: 'logged-in',
        cookieSummary: [],
        isVerifying: false,
        currentUser: { source: 'linuxdo', id: '7', username: 'alice', url: 'https://linux.do/u/alice' }
      }
    }),
    updateLinuxDoSession: () => undefined,
    updateNodeSeekSession: () => undefined
  });
  return {
    ...controller,
    readSurface: () => ({ mounted: mounted.current, visible: visible.current, session: operation.key }),
    observeInitializedPage: () => {
      check(mounted.current && visible.current, 'Cannot initialize a closed verification surface');
      controller.handleLinuxDoMessage(
        {
          nativeEvent: {
            url: 'https://linux.do',
            data: JSON.stringify({
              type: 'linuxdo-webview',
              documentKey: `https://linux.do/latest:${operation.key}`,
              userAgent: 'WebView fixture agent',
              status: 'logged-in',
              hasChallengeMarker: false,
              hasSessionInitialization: true
            })
          }
        } as WebViewMessageEvent,
        operation.key
      );
    }
  };
}

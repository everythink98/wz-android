import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { actRejectAndWait, actResolveAndWait, actStart, actAndWait } from '../../helpers/actAndWait';
import { confirmedSessionSnapshot } from '../../helpers/accountSessions';
import * as SecureStore from 'expo-secure-store';
import { useState } from 'react';
import { AppDialog } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { render } from '../render';
import type { AuthSurfaceCloseReason } from '@/domain/session/authSurfaceCoordinator';
import type { SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';

jest.mock('@/platform/storage/nodeImageCredentials', () => ({
  beginNodeImageApiKeyAuthorization: jest.fn(() => 3),
  clearNodeImageApiKey: jest.fn(async () => true),
  currentNodeImageApiKeyGeneration: jest.fn(() => 3),
  invalidateNodeImageApiKeyAuthorization: jest.fn(),
  loadNodeImageApiKeyCredential: jest.fn(async () => null),
  nodeImageApiKeyUseStatus: jest.fn(() => 'missing'),
  saveNodeImageApiKeyForGeneration: jest.fn()
}));

import { useNodeImageAuthController } from '@/features/account/useNodeImageAuthController';
import * as nodeImageCredentials from '@/platform/storage/nodeImageCredentials';
import * as nodeImageAuthorization from '@/sources/nodeImageAuthorization';
import { webViewMessage } from '../../helpers/nativeEvents';
import { expectCalledOnce } from '../checks';
import { testForumUser } from '../../helpers/topicFixtures';

function nodeSeekSession() {
  return {
    site: 'nodeseek' as const,
    status: 'logged-in' as const,
    cookieSummary: [],
    isVerifying: false,
    currentUser: { ...testForumUser('nodeseek', '42', 'alice'), displayName: 'Alice', topics: [] }
  };
}

async function createControllerHarness(
  options: { webViewBlocked?: boolean; initialRuntime?: Partial<SessionRuntimeSnapshot> } = {}
) {
  let generation = 6;
  const beginSurface = jest.fn(() => ({ ...runtime, generation: ++generation, surface: 'nodeimage-auth' as const }));
  const finishSurface = jest.fn(async (_reason: AuthSurfaceCloseReason) => ({
    status: 'same' as const,
    session: nodeSeekSession()
  }));
  const notify = jest.fn();
  const prepareSurfaceOpen = jest.fn<() => boolean | void>();
  let runtime: SessionRuntimeSnapshot = {
    ...confirmedSessionSnapshot('nodeseek', 'nodeseek:42', 5),
    sessionTransitionPending: true,
    ...options.initialRuntime
  };
  let controls: {
    setSurfaceVisible: (visible: boolean) => void;
    setWebViewBlocked: (blocked: boolean) => void;
  } = {
    setSurfaceVisible: () => undefined,
    setWebViewBlocked: () => undefined
  };
  const readRuntime = jest.fn(() => runtime);
  const reconcileAccountStatus = jest.fn<Parameters<typeof useNodeImageAuthController>[0]['reconcileAccountStatus']>(
    async () => ({
      status: 'same' as const,
      session: nodeSeekSession()
    })
  );
  const hook = await renderHook(() => {
    const [surfaceVisible, setSurfaceVisible] = useState(false);
    const [webViewBlocked, setWebViewBlocked] = useState(options.webViewBlocked ?? false);
    controls = { setSurfaceVisible, setWebViewBlocked };
    return useNodeImageAuthController({
      access: runtime,
      beginSurface: () => {
        const ticket = beginSurface();
        setSurfaceVisible(true);
        return ticket;
      },
      finishSurface: (_ticket, reason) => {
        setSurfaceVisible(false);
        return finishSurface(reason);
      },
      notify,
      prepareSurfaceOpen,
      readRuntime,
      reconcileAccountStatus,
      surfaceVisible,
      webViewBlocked
    });
  });
  return {
    beginSurface,
    finishSurface,
    hook,
    notify,
    prepareSurfaceOpen,
    reconcileAccountStatus,
    setRuntime: (next: Partial<SessionRuntimeSnapshot>) => {
      runtime = { ...runtime, ...next };
    },
    setSurfaceVisible: (visible: boolean) => {
      controls.setSurfaceVisible(visible);
    },
    setWebViewBlocked: (blocked: boolean) => {
      controls.setWebViewBlocked(blocked);
    },
    updateRuntime: async (next: Partial<SessionRuntimeSnapshot>) => {
      runtime = { ...runtime, ...next };
      await hook.rerender(undefined);
    }
  };
}

function readyController() {
  return createControllerHarness({ initialRuntime: { sessionTransitionPending: false, sourceEnabled: true } });
}

function useRealNodeImageCredentials(
  options: {
    initialValue?: string | null;
    pauseWriteMatching?: string;
  } = {}
) {
  const actual = jest.requireActual<typeof nodeImageCredentials>('@/platform/storage/nodeImageCredentials');
  const storageKey = actual.NODEIMAGE_API_KEY_STORAGE_KEY;
  const values = new Map<string, string>(options.initialValue ? [[storageKey, options.initialValue]] : []);
  const writeStarted = Promise.withResolvers<void>();
  const allowWriteFinish = Promise.withResolvers<void>();
  let pausedOnce = false;

  jest
    .mocked(nodeImageCredentials.beginNodeImageApiKeyAuthorization)
    .mockImplementation(actual.beginNodeImageApiKeyAuthorization);
  jest.mocked(nodeImageCredentials.clearNodeImageApiKey).mockImplementation(actual.clearNodeImageApiKey);
  jest
    .mocked(nodeImageCredentials.currentNodeImageApiKeyGeneration)
    .mockImplementation(actual.currentNodeImageApiKeyGeneration);
  jest
    .mocked(nodeImageCredentials.invalidateNodeImageApiKeyAuthorization)
    .mockImplementation(actual.invalidateNodeImageApiKeyAuthorization);
  jest
    .mocked(nodeImageCredentials.loadNodeImageApiKeyCredential)
    .mockImplementation(actual.loadNodeImageApiKeyCredential);
  jest.mocked(nodeImageCredentials.nodeImageApiKeyUseStatus).mockImplementation(actual.nodeImageApiKeyUseStatus);
  jest
    .mocked(nodeImageCredentials.saveNodeImageApiKeyForGeneration)
    .mockImplementation(actual.saveNodeImageApiKeyForGeneration);

  jest.spyOn(SecureStore, 'getItemAsync').mockImplementation(async (key) => values.get(key) ?? null);
  const setItemSpy = jest.spyOn(SecureStore, 'setItemAsync').mockImplementation(async (key, value) => {
    values.set(key, value);
    if (!pausedOnce && options.pauseWriteMatching && value.includes(options.pauseWriteMatching)) {
      pausedOnce = true;
      writeStarted.resolve();
      await allowWriteFinish.promise;
    }
  });
  jest.spyOn(SecureStore, 'deleteItemAsync').mockImplementation(async (key) => {
    values.delete(key);
  });

  return {
    allowWriteFinish,
    setItemSpy,
    storageKey,
    values,
    writeStarted
  };
}

type ControllerHarness = Awaited<ReturnType<typeof createControllerHarness>>;
type ControllerHook = ControllerHarness['hook'];
type NodeImagePanel = ControllerHook['result']['current']['panel'];
type NodeImageCredentialResult = Awaited<ReturnType<typeof nodeImageCredentials.loadNodeImageApiKeyCredential>>;
type RealNodeImageStore = ReturnType<typeof useRealNodeImageCredentials>;
type PanelInterruption = 'blocked' | 'surface-hidden' | 'render-process-gone';

const nodeImagePage = { origin: 'https://www.nodeimage.com', url: 'https://www.nodeimage.com/' };
const nodeSeekConnectPage = {
  origin: 'https://www.nodeseek.com',
  url: 'https://www.nodeseek.com/connect?target=NodeImage'
};
const connectAuthData = { data: 'auth-data', sign: 'auth-sign', wtf: 'auth-wtf' };
const SOURCE_DISABLED_UNSAVED_NOTICE = 'NodeImage 授权结果未保存：NodeSeek 来源已停用';
const API_KEY_SAVED_NOTICE = 'NodeImage API Key 已保存';

function verifiedCredential(apiKey: string) {
  return {
    version: 1 as const,
    apiKey,
    ownership: { kind: 'verified' as const, identityKey: 'nodeseek:42' }
  };
}

const nonce = '0123456789abcdef0123456789abcdef';

function bridgeEvent(page: { origin: string; url: string }, type: string, data: Record<string, unknown> = {}) {
  return webViewMessage({ ...data, documentUrl: page.url, nonce, type }, page.origin) as never;
}

function staleKeyMessage(type: 'nodeimage-session-key' | 'nodeimage-api-key', apiKey: string) {
  return bridgeEvent(nodeImagePage, type, { apiKey, nodeSeekUserId: '42' });
}

function attachDestroyedWebView(hook: ControllerHook) {
  const stopLoading = jest.fn(() => {
    throw new Error('WebView already destroyed');
  });
  (hook.result.current.panel.webViewRef as { current: unknown }).current = { stopLoading };
  return stopLoading;
}

function attachConnectWebView(hook: ControllerHook, postMessage = jest.fn()) {
  (hook.result.current.panel.webViewRef as { current: unknown }).current = { postMessage, stopLoading: jest.fn() };
  return postMessage;
}

function triggerAuthorize(hook: ControllerHook) {
  return act(async () => {
    hook.result.current.key.authorize();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function authorize(hook: ControllerHook) {
  await triggerAuthorize(hook);
  await waitFor(() => expect(hook.result.current.panel.document?.url).toBe(nodeImagePage.url));
}

async function openController() {
  const harness = await createControllerHarness();
  await authorize(harness.hook);
  return harness;
}

async function openConnectController(stage?: Parameters<typeof enterConnectStage>[1]) {
  const harness = await openController();
  const postMessage = attachConnectWebView(harness.hook);
  if (stage) await enterConnectStage(harness.hook, stage);
  return { ...harness, postMessage };
}

async function sendBridgeMessage(
  hook: ControllerHook,
  page: { origin: string; url: string },
  type: string,
  data: Record<string, unknown> = {}
) {
  const payload = type === 'nodeimage-session-key' ? { nodeSeekUserId: '42', ...data } : data;
  await act(async () => {
    hook.result.current.panel.handleMessage(bridgeEvent(page, type, payload));
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function enterConnectStage(hook: ControllerHook, stage: 'cauth' | 'dispatched' | 'verify') {
  await sendBridgeMessage(hook, nodeImagePage, 'nodeimage-session-expired', { status: 401 });
  if (stage === 'cauth') return;
  await sendBridgeMessage(hook, nodeSeekConnectPage, 'nodeimage-connect-ready');
  if (stage === 'dispatched') return;
  const connectKey = hook.result.current.panel.document?.key;
  await sendBridgeMessage(hook, nodeSeekConnectPage, 'nodeimage-auth-data', connectAuthData);
  expect(hook.result.current.panel.document?.key).not.toBe(connectKey);
}

function setBlocked(harness: ControllerHarness, blocked: boolean) {
  return act(async () => {
    harness.setWebViewBlocked(blocked);
    await Promise.resolve();
  });
}

function togglePanelInterruption(
  harness: ControllerHarness,
  panel: NodeImagePanel,
  interruption: PanelInterruption,
  active: boolean
) {
  return act(async () => {
    if (interruption === 'blocked') harness.setWebViewBlocked(active);
    else if (interruption === 'surface-hidden') harness.setSurfaceVisible(!active);
    else if (active) panel.fail('NodeImage 授权页面已停止，请关闭后重试。');
    await Promise.resolve();
  });
}

function storedNodeImageCredential(apiKey: string) {
  return JSON.stringify(verifiedCredential(apiKey));
}

function expectStoredVerifiedKey(store: RealNodeImageStore, apiKey: string, exact = false) {
  const parsed = JSON.parse(store.values.get(store.storageKey) || '{}');
  if (exact) expect(parsed).toEqual(verifiedCredential(apiKey));
  else expect(parsed).toMatchObject(verifiedCredential(apiKey));
}

function expectSurfaceCounts(harness: ControllerHarness, count = 1, includeReconcile = true) {
  expect(harness.beginSurface).toHaveBeenCalledTimes(count);
  if (includeReconcile) expect(harness.reconcileAccountStatus).toHaveBeenCalledTimes(count);
  expect(harness.finishSurface).toHaveBeenCalledTimes(count);
}

async function expectSourceDisabledUnsaved(
  harness: ControllerHarness,
  options: {
    authorized?: boolean;
    includeReconcile?: boolean;
    saved: boolean;
    stored?: { store: RealNodeImageStore; value: string | undefined };
  }
) {
  await waitFor(() => expect(harness.notify).toHaveBeenCalledWith(SOURCE_DISABLED_UNSAVED_NOTICE));
  if (options.stored)
    expect(options.stored.store.values.get(options.stored.store.storageKey)).toBe(options.stored.value);
  expect(harness.hook.result.current.key.saved).toBe(options.saved);
  if (options.authorized !== undefined) expect(harness.hook.result.current.key.authorized).toBe(options.authorized);
  expect(harness.notify).not.toHaveBeenCalledWith(API_KEY_SAVED_NOTICE);
  expectSurfaceCounts(harness, 1, options.includeReconcile ?? true);
}

function expectRolledBack(
  harness: ControllerHarness,
  store: RealNodeImageStore,
  saved: boolean,
  value: string | undefined
) {
  return expectSourceDisabledUnsaved(harness, {
    authorized: false,
    saved,
    stored: { store, value }
  });
}

function expectMicrotaskGapOutcome(
  store: RealNodeImageStore,
  harness: ControllerHarness,
  apiKey: string,
  unsavedMessage: string
) {
  const persistedRaw = store.values.get(store.storageKey);
  const notifiedMessages = harness.notify.mock.calls.map(([message]) => String(message));
  if (persistedRaw) {
    expect(JSON.parse(persistedRaw)).toMatchObject({ apiKey });
    expect(notifiedMessages).toEqual([API_KEY_SAVED_NOTICE]);
    expect(harness.hook.result.current.key.saved).toBe(true);
  } else {
    expect(notifiedMessages).toEqual([unsavedMessage]);
    expect(harness.hook.result.current.key.saved).toBe(false);
  }
}

async function pauseAuthorizationWrite(apiKey: string, initialValue: string | null = null) {
  const store = useRealNodeImageCredentials({ initialValue, pauseWriteMatching: apiKey });
  const harness = await readyController();
  if (initialValue) await waitFor(() => expect(harness.hook.result.current.key.saved).toBe(true));

  await authorize(harness.hook);
  await sendBridgeMessage(harness.hook, nodeImagePage, 'nodeimage-session-key', { apiKey });
  await store.writeStarted.promise;
  return { harness, store };
}

function finishPausedWrite(store: ReturnType<typeof useRealNodeImageCredentials>) {
  return act(async () => {
    store.allowWriteFinish.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function advanceAuthTimers(ms: number) {
  return act(async () => {
    jest.advanceTimersByTime(ms);
    await Promise.resolve();
  });
}

describe('NodeImage auth controller', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(nodeImageAuthorization, 'createNodeImageAuthNonce').mockResolvedValue(nonce);
    jest.mocked(nodeImageCredentials.beginNodeImageApiKeyAuthorization).mockReset().mockReturnValue(3);
    jest.mocked(nodeImageCredentials.clearNodeImageApiKey).mockReset().mockResolvedValue(true);
    jest.mocked(nodeImageCredentials.currentNodeImageApiKeyGeneration).mockReset().mockReturnValue(3);
    jest.mocked(nodeImageCredentials.invalidateNodeImageApiKeyAuthorization).mockReset();
    jest.mocked(nodeImageCredentials.loadNodeImageApiKeyCredential).mockReset().mockResolvedValue(null);
    jest.mocked(nodeImageCredentials.nodeImageApiKeyUseStatus).mockReset().mockReturnValue('missing');
    jest
      .mocked(nodeImageCredentials.saveNodeImageApiKeyForGeneration)
      .mockReset()
      .mockImplementation(async (_generation, value, _owner, _settled, _current, onCommit) =>
        onCommit?.(value) ? value : undefined
      );
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each(['load-start', 'load-end', 'error'] as const)(
    'ignores an old document %s callback after entering Connect',
    async (event) => {
      const { hook } = await openController();
      const previous = hook.result.current.panel;
      await sendBridgeMessage(hook, nodeImagePage, 'nodeimage-session-expired', { status: 401 });
      if (event === 'load-start') {
        await act(async () => hook.result.current.panel.setLoading(false));
      }

      await act(async () => {
        if (event === 'error') previous.fail('late session error');
        else previous.setLoading(event === 'load-start');
      });

      expect(hook.result.current.panel.document?.url).toBe(nodeSeekConnectPage.url);
      expect(hook.result.current.panel.document?.key).not.toBe(previous.document?.key);
      expect(hook.result.current.panel.error).toBe('');
      expect(hook.result.current.panel.loading).toBe(event !== 'load-start');
    }
  );

  it.each([
    { identityKey: 'nodeseek:other' },
    { sessionEpoch: 6 },
    { identityTrust: 'unknown' as const },
    { sourceEnabled: false }
  ])('does not return a credential after its requesting owner changes to %j', async (next) => {
    const harness = await createControllerHarness();
    const credential = Promise.withResolvers<NodeImageCredentialResult>();
    jest.mocked(nodeImageCredentials.loadNodeImageApiKeyCredential).mockReturnValueOnce(credential.promise);
    jest.mocked(nodeImageCredentials.nodeImageApiKeyUseStatus).mockReturnValueOnce('usable');
    const ensured = harness.hook.result.current.ensureApiKey();
    harness.setRuntime(next);
    let result: string | null = null;
    await act(async () => {
      credential.resolve(verifiedCredential('old-owner-key'));
      result = await ensured;
    });
    expect(result).toBeNull();
    expect(harness.hook.result.current.key.saved).toBe(false);
  });

  it('keeps a late startup credential available for clearing without authorizing the replacement account', async () => {
    const pending = Promise.withResolvers<NodeImageCredentialResult>();
    jest.mocked(nodeImageCredentials.loadNodeImageApiKeyCredential).mockReturnValueOnce(pending.promise);
    jest
      .mocked(nodeImageCredentials.nodeImageApiKeyUseStatus)
      .mockImplementation(
        jest.requireActual<typeof nodeImageCredentials>('@/platform/storage/nodeImageCredentials')
          .nodeImageApiKeyUseStatus
      );
    const { hook, setRuntime } = await createControllerHarness();
    setRuntime({ sessionTransitionPending: false, identityKey: 'nodeseek:57', sessionEpoch: 6 });
    await act(async () => pending.resolve(verifiedCredential('synthetic-retained-key')));
    expect(hook.result.current.key).toMatchObject({ authorized: false, saved: true });
  });

  it('serializes manual save and clear commands and releases the busy state after failure', async () => {
    const write = Promise.withResolvers<string | undefined>();
    jest.mocked(nodeImageCredentials.saveNodeImageApiKeyForGeneration).mockReturnValueOnce(write.promise);
    const { hook, notify } = await readyController();
    let saved = Promise.resolve(false);
    await act(async () => {
      saved = hook.result.current.key.save('first-key');
      void hook.result.current.key.save('duplicate-key');
      void hook.result.current.key.clear();
    });
    expect(hook.result.current.key.busy).toBe(true);
    expect(nodeImageCredentials.saveNodeImageApiKeyForGeneration).toHaveBeenCalledTimes(1);
    expect(nodeImageCredentials.clearNodeImageApiKey).not.toHaveBeenCalled();
    await actRejectAndWait(write, () => saved, new Error('storage write failed'));
    expect(hook.result.current.key.busy).toBe(false);
    expect(hook.result.current.key.saved).toBe(false);
    expect(notify).toHaveBeenCalledWith('storage write failed');
    await actAndWait(() => hook.result.current.key.clear());
    expect(nodeImageCredentials.clearNodeImageApiKey).toHaveBeenCalledTimes(1);
    expect(hook.result.current.key.busy).toBe(false);
  });

  it.each(['close', 'source-disabled', 'unmount'] as const)(
    'dismisses pending NodeImage consent on %s',
    async (reason) => {
      const { hook } = await openController();
      const dialogs = await render(<AppDialogHost />);
      await sendBridgeMessage(hook, nodeImagePage, 'nodeimage-session-owner-unconfirmed');
      expect(dialogs.getByText('重新授权 NodeImage？')).toBeTruthy();
      if (reason === 'unmount') await hook.unmount();
      else await act(async () => hook.result.current.panel.close(reason === 'close' ? 'close-button' : reason));
      expect(dialogs.queryByTestId('app-dialog')).toBeNull();
      expect(nodeImageCredentials.saveNodeImageApiKeyForGeneration).not.toHaveBeenCalled();
    }
  );

  it.each(['cancel', 'changed-owner'] as const)(
    'does not save or start Connect for an unverifiable NodeImage session after %s',
    async (outcome) => {
      const alert = jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
      const harness = await openController();
      try {
        await sendBridgeMessage(harness.hook, nodeImagePage, 'nodeimage-session-owner-unconfirmed');
        expect(alert).toHaveBeenCalledTimes(1);
        if (outcome === 'changed-owner') await harness.updateRuntime({ identityKey: 'nodeseek:99' });
        const choice = outcome === 'cancel' ? '取消' : '重新授权';
        await act(async () => alert.mock.calls[0][2]?.find((button) => button.text === choice)?.onPress?.());
        expect(harness.hook.result.current.panel.document).toBeNull();
        expect(nodeImageCredentials.saveNodeImageApiKeyForGeneration).not.toHaveBeenCalled();
      } finally {
        await harness.hook.unmount();
        alert.mockRestore();
      }
    }
  );

  it('waits for a NodeSeek account handoff before admitting a manual key', async () => {
    const { hook } = await createControllerHarness();
    const saved = await act(async () => await hook.result.current.key.save('sample'));
    expect(saved).toBe(false);
    expect(nodeImageCredentials.saveNodeImageApiKeyForGeneration).not.toHaveBeenCalled();
    await hook.unmount();
  });

  it('revokes a pending manual key write even if the same account completes a handoff before storage returns', async () => {
    const store = useRealNodeImageCredentials({ pauseWriteMatching: 'sample-manual' });
    const { hook, updateRuntime } = await readyController();
    try {
      const { pending: saving } = await actStart(() => hook.result.current.key.save('sample-manual'));
      await store.writeStarted.promise;
      await updateRuntime({ sessionTransitionPending: true });
      await updateRuntime({ sessionTransitionPending: false });
      await act(async () => {
        store.allowWriteFinish.resolve();
        expect(await saving).toBe(false);
      });
      expect(store.values.has(store.storageKey)).toBe(false);
      expect(hook.result.current.key.saved).toBe(false);
    } finally {
      store.allowWriteFinish.resolve();
      await hook.unmount();
    }
  });

  it('ignores a second dismissal from the previous NodeImage authorization', async () => {
    const { hook, finishSurface } = await openController();
    const original = hook.result.current.panel;
    await act(async () => original.close());
    await authorize(hook);
    const replacement = hook.result.current.panel.document;
    await act(async () => original.close());
    expect(hook.result.current.panel.document).toBe(replacement);
    expect(finishSurface).toHaveBeenCalledTimes(1);
  });

  it('keeps one authorization while the successful surface is reconciling and saving', async () => {
    const harness = await openController();
    const { hook, beginSurface, finishSurface } = harness;
    const reconciliation = Promise.withResolvers<Awaited<ReturnType<typeof finishSurface>>>();
    finishSurface.mockReturnValueOnce(reconciliation.promise);
    await sendBridgeMessage(hook, nodeImagePage, 'nodeimage-session-key', {
      apiKey: 'session-key'
    });
    expect(hook.result.current.panel.document).toBeNull();
    expect(hook.result.current.panel.visible).toBe(false);
    await act(async () => {
      hook.result.current.key.authorize();
      hook.result.current.panel.close();
      hook.result.current.key.authorize();
    });
    expectCalledOnce({ beginSurface, finishSurface });
    expect(nodeImageCredentials.saveNodeImageApiKeyForGeneration).not.toHaveBeenCalled();
    await act(async () => reconciliation.resolve({ status: 'same', session: nodeSeekSession() }));
    await waitFor(() => expect(hook.result.current.key.saved).toBe(true));
    expect(nodeImageCredentials.saveNodeImageApiKeyForGeneration).toHaveBeenCalledTimes(1);
    expect(harness.notify.mock.calls).toEqual([[API_KEY_SAVED_NOTICE]]);
    await act(async () => hook.result.current.key.authorize());
    await waitFor(() => expect(beginSurface).toHaveBeenCalledTimes(2));
  });

  it('distinguishes a Connect timeout before the quota call starts', async () => {
    jest.useFakeTimers();
    const { hook } = await openController();

    await enterConnectStage(hook, 'cauth');
    expect(hook.result.current.panel.document?.url).toBe(nodeSeekConnectPage.url);

    await advanceAuthTimers(60_000);

    expect(hook.result.current.panel.document).toBeNull();
    expect(hook.result.current.panel.error).toContain('本次未发起连接');
    expect(hook.result.current.panel.error).not.toContain('未占用');
  });

  it('reports an unknown Connect result after the one quota call starts', async () => {
    jest.useFakeTimers();
    const { hook, postMessage } = await openConnectController('dispatched');
    expect(postMessage).toHaveBeenCalledTimes(1);

    await advanceAuthTimers(60_000);

    expect(hook.result.current.panel.document).toBeNull();
    expect(hook.result.current.panel.error).toContain('结果未知');
    expect(hook.result.current.panel.error).toContain('可能已占用一次连接额度');
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it('does not start the stage 1 timeout while WebView mount is blocked and starts a full 30s timer only after unblock', async () => {
    jest.useFakeTimers();
    const harness = await createControllerHarness({ webViewBlocked: true });
    await triggerAuthorize(harness.hook);

    expect(harness.reconcileAccountStatus).toHaveBeenCalledTimes(1);
    expect(harness.hook.result.current.panel.visible).toBe(true);
    expect(harness.hook.result.current.panel.document).toBeNull();
    expect(harness.hook.result.current.panel.error).toBe('');

    await advanceAuthTimers(30_001);
    expect(harness.hook.result.current.panel.document).toBeNull();
    expect(harness.hook.result.current.panel.error).toBe('');

    await setBlocked(harness, false);
    expect(harness.hook.result.current.panel.document?.url).toBe(nodeImagePage.url);
    expect(harness.hook.result.current.panel.error).toBe('');

    await advanceAuthTimers(29_999);
    expect(harness.hook.result.current.panel.document?.url).toBe(nodeImagePage.url);
    expect(harness.hook.result.current.panel.error).toBe('');

    await advanceAuthTimers(1);
    expect(harness.hook.result.current.panel.document).toBeNull();
    expect(harness.hook.result.current.panel.error).toContain('本次未发起 NodeSeek Connect');
  });

  it('invalidates stage 1 timer on mid-flow block, ignores stale callbacks, and resumes cleanly after unblock', async () => {
    jest.useFakeTimers();
    const harness = await openController();
    const { hook } = harness;
    attachDestroyedWebView(hook);
    const beforeBlockPanel = hook.result.current.panel;

    await advanceAuthTimers(20_000);
    await setBlocked(harness, true);
    expect(hook.result.current.panel.document).toBeNull();
    expect(hook.result.current.panel.error).toBe('');

    await act(async () => {
      beforeBlockPanel.fail('late stage 1 error');
      beforeBlockPanel.setLoading(false);
      beforeBlockPanel.handleMessage(staleKeyMessage('nodeimage-session-key', 'stale-session-key'));
      jest.advanceTimersByTime(30_001);
      await Promise.resolve();
    });
    expect(hook.result.current.panel.error).toBe('');
    expect(harness.finishSurface).not.toHaveBeenCalled();

    await setBlocked(harness, false);
    expect(hook.result.current.panel.document?.url).toBe(nodeImagePage.url);
    expect(hook.result.current.panel.document?.key).not.toBe(beforeBlockPanel.document?.key);
    expect(hook.result.current.panel.error).toBe('');

    await act(async () => {
      beforeBlockPanel.handleMessage(staleKeyMessage('nodeimage-session-key', 'stale-after-remount-key'));
      jest.advanceTimersByTime(29_999);
      await Promise.resolve();
    });
    expect(nodeImageCredentials.saveNodeImageApiKeyForGeneration).not.toHaveBeenCalled();
    expect(hook.result.current.panel.document?.url).toBe(nodeImagePage.url);
    expect(hook.result.current.panel.error).toBe('');
    expect(harness.finishSurface).not.toHaveBeenCalled();

    await enterConnectStage(hook, 'cauth');
    expect(hook.result.current.panel.document?.url).toBe(nodeSeekConnectPage.url);
    expect(hook.result.current.panel.error).toBe('');
  });

  it('delays stage 2 timeout until mount and resumes pre-dispatch Connect after mid-flow block without extra dispatch', async () => {
    jest.useFakeTimers();
    const harness = await openConnectController();
    const { hook, postMessage } = harness;

    await act(async () => {
      hook.result.current.panel.handleMessage(bridgeEvent(nodeImagePage, 'nodeimage-session-expired', { status: 401 }));
      harness.setWebViewBlocked(true);
      await Promise.resolve();
    });
    expect(hook.result.current.panel.document).toBeNull();
    expect(hook.result.current.panel.error).toBe('');

    await advanceAuthTimers(60_001);
    expect(hook.result.current.panel.error).toBe('');

    await setBlocked(harness, false);
    expect(hook.result.current.panel.document?.url).toBe(nodeSeekConnectPage.url);
    const beforeBlockPanel = hook.result.current.panel;

    await advanceAuthTimers(40_000);
    await setBlocked(harness, true);
    expect(hook.result.current.panel.document).toBeNull();

    await act(async () => {
      beforeBlockPanel.handleMessage(bridgeEvent(nodeSeekConnectPage, 'nodeimage-connect-ready'));
      jest.advanceTimersByTime(60_001);
      await Promise.resolve();
    });
    expect(postMessage).not.toHaveBeenCalled();
    expect(hook.result.current.panel.error).toBe('');

    await setBlocked(harness, false);
    expect(hook.result.current.panel.document?.url).toBe(nodeSeekConnectPage.url);
    expect(hook.result.current.panel.document?.key).not.toBe(beforeBlockPanel.document?.key);

    await act(async () => {
      beforeBlockPanel.handleMessage(bridgeEvent(nodeSeekConnectPage, 'nodeimage-connect-ready'));
      jest.advanceTimersByTime(59_999);
      await Promise.resolve();
    });
    expect(postMessage).not.toHaveBeenCalled();
    expect(hook.result.current.panel.error).toBe('');

    await advanceAuthTimers(1);
    expect(hook.result.current.panel.document).toBeNull();
    expect(hook.result.current.panel.error).toContain('本次未发起连接');
    expect(postMessage).not.toHaveBeenCalled();
  });

  async function interruptAndResume(
    harness: ControllerHarness,
    panel: NodeImagePanel,
    interruption: PanelInterruption,
    elapsed: number,
    ...errors: string[]
  ) {
    const { hook } = harness;
    await togglePanelInterruption(harness, panel, interruption, true);
    expect(hook.result.current.panel.document).toBeNull();
    for (const error of errors) expect(hook.result.current.panel.error).toContain(error);
    const before = hook.result.current.panel.error;
    await advanceAuthTimers(elapsed);
    expect(hook.result.current.panel.error).toBe(before);
    await togglePanelInterruption(harness, panel, interruption, false);
    expect(hook.result.current.panel.document).toBeNull();
    expect(hook.result.current.panel.error).toBe(before);
  }
  async function blockBeforeVerify(harness: ControllerHarness) {
    const { hook } = harness;
    const beforeBlockPanel = hook.result.current.panel;

    await act(async () => {
      beforeBlockPanel.handleMessage(bridgeEvent(nodeSeekConnectPage, 'nodeimage-auth-data', connectAuthData));
      harness.setWebViewBlocked(true);
      await Promise.resolve();
    });
    expect(hook.result.current.panel.document).toBeNull();
    expect(hook.result.current.panel.error).toBe('');
    return beforeBlockPanel;
  }

  it.each(['blocked', 'surface-hidden', 'render-process-gone'] as const)(
    'retains unknown-result state and avoids remounting or duplicate Connect after %s interruption once Connect started',
    async (interruption) => {
      jest.useFakeTimers();
      const harness = await openConnectController('cauth');
      const { hook, postMessage } = harness;
      const beforeInterruptPanel = hook.result.current.panel;
      await sendBridgeMessage(hook, nodeSeekConnectPage, 'nodeimage-connect-ready');
      expect(postMessage).toHaveBeenCalledTimes(1);

      await interruptAndResume(
        harness,
        beforeInterruptPanel,
        interruption,
        60_001,
        '结果未知',
        '可能已占用一次连接额度'
      );

      await act(async () => {
        beforeInterruptPanel.handleMessage(bridgeEvent(nodeSeekConnectPage, 'nodeimage-connect-ready'));
        beforeInterruptPanel.handleMessage(
          bridgeEvent(nodeSeekConnectPage, 'nodeimage-auth-data', {
            data: 'late-data',
            sign: 'late-sign',
            wtf: 'late-wtf'
          })
        );
        await Promise.resolve();
      });
      expect(hook.result.current.panel.document).toBeNull();
      expect(postMessage).toHaveBeenCalledTimes(1);
    }
  );

  it('delays stage 3 verify timeout when blocked before mount and starts 30s only after mount', async () => {
    jest.useFakeTimers();
    const harness = await openConnectController('dispatched');
    const { hook, postMessage } = harness;
    await blockBeforeVerify(harness);

    await advanceAuthTimers(30_001);
    expect(hook.result.current.panel.document).toBeNull();
    expect(hook.result.current.panel.error).toBe('');

    await setBlocked(harness, false);
    expect(hook.result.current.panel.document?.url).toBe(nodeImagePage.url);

    await advanceAuthTimers(29_999);
    expect(hook.result.current.panel.document?.url).toBe(nodeImagePage.url);
    expect(hook.result.current.panel.error).toBe('');

    await advanceAuthTimers(1);
    expect(hook.result.current.panel.document).toBeNull();
    expect(hook.result.current.panel.error).toContain('API Key 结果未知');
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it.each(['blocked', 'surface-hidden', 'render-process-gone'] as const)(
    'retains unknown-result state without remounting when final verification page is interrupted by %s after mount',
    async (interruption) => {
      jest.useFakeTimers();
      const harness = await openConnectController('verify');
      const { hook, postMessage } = harness;
      expect(hook.result.current.panel.document?.url).toBe(nodeImagePage.url);
      const beforeInterruptPanel = hook.result.current.panel;

      await interruptAndResume(harness, beforeInterruptPanel, interruption, 30_001, 'API Key 结果未知');

      await act(async () => {
        beforeInterruptPanel.handleMessage(staleKeyMessage('nodeimage-api-key', 'late-verify-key'));
        await Promise.resolve();
      });
      expect(nodeImageCredentials.saveNodeImageApiKeyForGeneration).not.toHaveBeenCalled();
      expect(harness.finishSurface).not.toHaveBeenCalled();
      expect(postMessage).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    {
      name: 'account switch while blocked in stage 1',
      stage: 'blocked-stage1' as const,
      change: { identityKey: 'nodeseek:99', sessionEpoch: 6 }
    },
    {
      name: 'session epoch change while mounted in stage 2 before Connect',
      stage: 'stage2-awaiting' as const,
      change: { sessionEpoch: 6 }
    },
    {
      name: 'account switch after Connect dispatched',
      stage: 'stage2-started' as const,
      change: { identityKey: 'nodeseek:99', sessionEpoch: 6 }
    },
    {
      name: 'unknown identity after stage 3 verify mounted',
      stage: 'stage3-mounted' as const,
      change: { identityTrust: 'unknown' as const }
    }
  ])(
    'invalidates active flow and timers on $name without remounting or saving stale keys',
    async ({ stage, change }) => {
      jest.useFakeTimers();
      const postMessage = jest.fn();
      const harness =
        stage === 'blocked-stage1' ? await createControllerHarness({ webViewBlocked: true }) : await openController();
      const { hook } = harness;
      attachConnectWebView(hook, postMessage);

      if (stage === 'blocked-stage1') {
        await triggerAuthorize(hook);
      } else {
        await enterConnectStage(
          hook,
          stage === 'stage3-mounted' ? 'verify' : stage === 'stage2-started' ? 'dispatched' : 'cauth'
        );
      }
      const beforeSwitchPanel = hook.result.current.panel;

      await harness.updateRuntime(change);
      expect(hook.result.current.panel.document).toBeNull();
      expect(hook.result.current.panel.error).not.toBe('');
      if (stage === 'stage2-started' || stage === 'stage3-mounted') {
        expect(hook.result.current.panel.error).toContain('结果未知');
      }
      const errorAfterSwitch = hook.result.current.panel.error;

      await act(async () => {
        if (stage === 'blocked-stage1') harness.setWebViewBlocked(false);
        jest.advanceTimersByTime(60_001);
        beforeSwitchPanel.handleMessage(staleKeyMessage('nodeimage-api-key', 'wrong-account-key'));
        beforeSwitchPanel.handleMessage(bridgeEvent(nodeSeekConnectPage, 'nodeimage-connect-ready'));
        await Promise.resolve();
      });

      expect(hook.result.current.panel.document).toBeNull();
      expect(hook.result.current.panel.error).toBe(errorAfterSwitch);
      expect(nodeImageCredentials.saveNodeImageApiKeyForGeneration).not.toHaveBeenCalled();
      expect(postMessage).toHaveBeenCalledTimes(stage === 'stage2-started' || stage === 'stage3-mounted' ? 1 : 0);
    }
  );

  const accountChanges = [
    { name: 'account switch', change: { identityKey: 'nodeseek:99', sessionEpoch: 6 } },
    { name: 'session epoch change', change: { sessionEpoch: 6 } }
  ];
  it.each([
    ...accountChanges,
    { name: 'unconfirmed identity trust', change: { identityTrust: 'unknown' as const } },
    { name: 'source disabled', change: { sourceEnabled: false } }
  ])('preserves the Connect-completed, unverified notice on $name before stage 3 mounts', async ({ change }) => {
    jest.useFakeTimers();
    const harness = await openConnectController('dispatched');
    const { hook, postMessage } = harness;
    expect(postMessage).toHaveBeenCalledTimes(1);
    const beforeBlockPanel = await blockBeforeVerify(harness);

    await harness.updateRuntime(change);
    expect(hook.result.current.panel.document).toBeNull();
    expect(hook.result.current.panel.error).toContain('Connect 已完成');
    expect(hook.result.current.panel.error).toContain('最终验证尚未发送');
    expect(hook.result.current.panel.error).not.toContain('请关闭后重试');
    expect(hook.result.current.panel.error).not.toContain('API Key 结果未知');
    const errorAfterSwitch = hook.result.current.panel.error;

    await act(async () => {
      harness.setWebViewBlocked(false);
      jest.advanceTimersByTime(60_001);
      beforeBlockPanel.handleMessage(staleKeyMessage('nodeimage-api-key', 'wrong-account-key'));
      await Promise.resolve();
    });

    expect(hook.result.current.panel.document).toBeNull();
    expect(hook.result.current.panel.error).toBe(errorAfterSwitch);
    expect(nodeImageCredentials.saveNodeImageApiKeyForGeneration).not.toHaveBeenCalled();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it.each(accountChanges)('keeps the unknown-result warning on $name after stage 3 mounts', async ({ change }) => {
    jest.useFakeTimers();
    const harness = await openConnectController('verify');
    const { hook, postMessage } = harness;
    expect(hook.result.current.panel.document?.url).toBe(nodeImagePage.url);

    await harness.updateRuntime(change);
    expect(hook.result.current.panel.document).toBeNull();
    expect(hook.result.current.panel.error).toContain('Connect 已完成');
    expect(hook.result.current.panel.error).toContain('API Key 结果未知');
    expect(hook.result.current.panel.error).not.toContain('最终验证尚未发送');
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    { scenario: 'empty store', original: undefined, concurrent: undefined },
    { scenario: 'prior key', original: storedNodeImageCredential('prior-key'), concurrent: undefined },
    {
      scenario: 'newer concurrent key',
      original: storedNodeImageCredential('prior-key'),
      concurrent: storedNodeImageCredential('newer-key')
    }
  ])(
    'rolls back a paused authorization write when NodeSeek is disabled ($scenario)',
    async ({ original, concurrent }) => {
      const { harness, store } = await pauseAuthorizationWrite('stale-key', original);
      await harness.updateRuntime({ sourceEnabled: false });
      if (concurrent) store.values.set(store.storageKey, concurrent);
      await finishPausedWrite(store);
      await expectRolledBack(harness, store, Boolean(original), concurrent ?? original);
    }
  );

  it('preserves a newer authorized key saved via controller after disable and re-enable during the paused write', async () => {
    const priorCredential = storedNodeImageCredential('prior-key');
    const { harness, store } = await pauseAuthorizationWrite('stale-auth-key', priorCredential);

    await harness.updateRuntime({ sourceEnabled: false });
    await harness.updateRuntime({ sourceEnabled: true });

    const { pending: newerSave } = await actStart(() => harness.hook.result.current.key.save('newer-manual-key'));

    await act(async () => {
      store.allowWriteFinish.resolve();
      await newerSave;
      await Promise.resolve();
      await Promise.resolve();
    });

    expectStoredVerifiedKey(store, 'newer-manual-key');
    await waitFor(() => expect(harness.hook.result.current.key).toMatchObject({ authorized: true, saved: true }));
    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(harness.notify).toHaveBeenCalledWith(API_KEY_SAVED_NOTICE);
    expectSurfaceCounts(harness, 1);
  });

  it('preserves a newer authorized key from a second auth flow started after disable -> re-enable during the paused write', async () => {
    const priorCredential = storedNodeImageCredential('prior-key');
    const { harness, store } = await pauseAuthorizationWrite('stale-flow1-key', priorCredential);

    await harness.updateRuntime({ sourceEnabled: false });
    await harness.updateRuntime({ sourceEnabled: true });

    // Start and finish Flow 2 while Flow 1's SecureStore write is still paused.
    await authorize(harness.hook);
    await sendBridgeMessage(harness.hook, nodeImagePage, 'nodeimage-session-key', { apiKey: 'flow2-newer-key' });

    await finishPausedWrite(store);

    await waitFor(() => expect(harness.notify).toHaveBeenCalledWith(API_KEY_SAVED_NOTICE));
    expectStoredVerifiedKey(store, 'flow2-newer-key');
    expect(harness.hook.result.current.key).toMatchObject({ authorized: true, saved: true });
    expect(harness.notify).toHaveBeenCalledTimes(1);
    expectSurfaceCounts(harness, 2);
  });

  it('blocks publishing success state at the post-write boundary if source was disabled before settlement publishes', async () => {
    const write = Promise.withResolvers<void>();
    let accepted: boolean | undefined;
    const save = jest
      .mocked(nodeImageCredentials.saveNodeImageApiKeyForGeneration)
      .mockImplementationOnce(async (_generation, value, _owner, _settled, _current, onCommit) => {
        await write.promise;
        accepted = onCommit?.(value);
        return accepted ? value : undefined;
      });
    const harness = await readyController();

    try {
      await authorize(harness.hook);
      await sendBridgeMessage(harness.hook, nodeImagePage, 'nodeimage-session-key', {
        apiKey: 'post-write-blocked-key'
      });
      await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
      await harness.updateRuntime({ sourceEnabled: false });
      await harness.updateRuntime({ sourceEnabled: true });
      await actResolveAndWait(write, () => save.mock.results[0].value);
    } finally {
      write.resolve();
    }
    expect(accepted).toBe(false);

    await expectSourceDisabledUnsaved(harness, {
      authorized: false,
      includeReconcile: false,
      saved: false
    });
  });

  it('never leaves a persisted key paired with an unsaved toast when source is disabled in the post-write microtask gap during auth settlement', async () => {
    const { harness, store } = await pauseAuthorizationWrite('microtask-gap-auth-key');

    await act(async () => {
      store.allowWriteFinish.resolve();
      await Promise.resolve();
      await Promise.resolve();
      // Fires right after the write-gate task returns apiKey and before credentialWriteGate / finish() resumes.
      harness.setRuntime({ sourceEnabled: false });
      harness.hook.result.current.panel.close('source-disabled');
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expectMicrotaskGapOutcome(store, harness, 'microtask-gap-auth-key', SOURCE_DISABLED_UNSAVED_NOTICE);
    expectSurfaceCounts(harness, 1, false);
  });

  it('never leaves a persisted key paired with an unsaved toast when source is disabled in the post-write microtask gap during manual save', async () => {
    const store = useRealNodeImageCredentials({
      initialValue: null,
      pauseWriteMatching: 'microtask-gap-manual-key'
    });
    const harness = await readyController();

    const { pending: manualSave } = await actStart(() =>
      harness.hook.result.current.key.save('microtask-gap-manual-key')
    );
    await store.writeStarted.promise;

    await act(async () => {
      store.allowWriteFinish.resolve();
      await Promise.resolve();
      await Promise.resolve();
      // Fires right after the write-gate task returns apiKey and before credentialWriteGate / save() resumes.
      harness.setRuntime({ sourceEnabled: false });
      nodeImageCredentials.invalidateNodeImageApiKeyAuthorization();
      await manualSave;
    });

    expectMicrotaskGapOutcome(
      store,
      harness,
      'microtask-gap-manual-key',
      'NodeImage API Key 未保存：NodeSeek 来源已停用'
    );
  });

  it('completes a normal 3-stage Connect authorization and persists the verified key in SecureStore', async () => {
    const store = useRealNodeImageCredentials({ initialValue: null });
    const harness = await readyController();
    const { hook } = harness;
    const postMessage = attachConnectWebView(hook);

    await authorize(hook);
    await enterConnectStage(hook, 'verify');
    await sendBridgeMessage(hook, nodeImagePage, 'nodeimage-api-key', {
      apiKey: 'connect-verified-key',
      nodeSeekUserId: '42'
    });

    await waitFor(() => expect(harness.notify).toHaveBeenCalledWith(API_KEY_SAVED_NOTICE));
    expectStoredVerifiedKey(store, 'connect-verified-key', true);
    expect(hook.result.current.key).toMatchObject({ authorized: true, saved: true });
    expect(postMessage).toHaveBeenCalledTimes(1);
    expectSurfaceCounts(harness, 1);
  });

  it('accepts /api/user/status username ownership through the controller while blocking mismatched usernames (#9)', async () => {
    const store = useRealNodeImageCredentials();
    const { hook, notify } = await openConnectController('verify');
    await sendBridgeMessage(hook, nodeImagePage, 'nodeimage-api-key', {
      apiKey: 'status-verified-key',
      nodeSeekUsername: 'Alice'
    });

    await waitFor(() => expect(notify).toHaveBeenCalledWith(API_KEY_SAVED_NOTICE));
    expectStoredVerifiedKey(store, 'status-verified-key', true);

    const mismatchStore = useRealNodeImageCredentials();
    const { hook: mismatchHook } = await openConnectController('verify');
    await sendBridgeMessage(mismatchHook, nodeImagePage, 'nodeimage-api-key', {
      apiKey: 'other-account-key',
      nodeSeekUsername: 'bob'
    });

    await waitFor(() =>
      expect(mismatchHook.result.current.panel.error).toContain('无法核对 NodeImage API Key 的账号归属')
    );
    expect(mismatchStore.values.get(mismatchStore.storageKey)).toBeUndefined();
  });

  it('requires reconnect confirmation when session reuse carries only username without explicit nodeseek_id (#9)', async () => {
    const store = useRealNodeImageCredentials();
    const alert = jest.spyOn(AppDialog, 'show').mockImplementation((_title, _message, buttons) => {
      buttons?.find((button) => button.style === 'cancel')?.onPress?.();
    });
    const { hook } = await openController();

    await sendBridgeMessage(hook, nodeImagePage, 'nodeimage-session-key', {
      apiKey: 'unattributed-session-key',
      nodeSeekUserId: undefined,
      nodeSeekUsername: 'Alice'
    });

    await waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
    expect(hook.result.current.panel.error).toContain('无法核对当前 NodeImage 会话所属的 NodeSeek 账号');
    expect(store.values.get(store.storageKey)).toBeUndefined();
  });
});

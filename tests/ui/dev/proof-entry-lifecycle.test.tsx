import { afterAll, afterEach, beforeAll, beforeEach, expect, it, jest } from '@jest/globals';
import type { ComponentType } from 'react';
import { Linking, NativeModules } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { SQLiteDatabase } from 'expo-sqlite';
import { Asset } from 'expo-asset';
import { File } from 'expo-file-system';
import * as networkProxy from '@/platform/network/networkProxy';
import * as readerStore from '@/platform/storage/readerDataStore';
import { hasLinuxDoInitializationCookies } from '@/features/account/linuxDoLoginInitialization';
import { verifyRecoveryProof } from '../../../dev/review-remediation-proof/verificationRecoveryProof';
import { AcceptanceProof } from '../../../dev/review-remediation-proof/acceptance';
import { appQueryClient } from '@/platform/query/serverState';
import { act, fireEvent, render } from '../render';
import { actRejectAndWait, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { expectCalledOnce } from '../checks';
import { isolateNetworkProxyModule } from '../account/isolateNetworkProxyModule';

const mockEntries = new Map<string, ComponentType>();
const mockFiles = new Map<string, string>();
const mockWrites: string[] = [];
const mockSnapshot = jest.fn<() => Promise<object>>();
const mockVerify = jest.fn<(...args: unknown[]) => Promise<void>>(async () => {});
const mockOpenInstaller = jest.fn<(...args: unknown[]) => Promise<void>>(async () => {});
const mockResumeFactory = jest.fn<(...args: unknown[]) => unknown>();
let mockSizeFailure: Error | undefined;
const originalFetch = globalThis.fetch;
jest.mock('../../../dev/reader-storage-proof/bindings', () => ({ assertProofStorageBindings: jest.fn() }));

jest.mock('expo-dev-client', () => ({}));
jest.mock('../../../.codex-tmp/media-pressure-assets/video.mp4', () => 1, { virtual: true });
jest.mock('../../../.codex-tmp/media-pressure-assets/hls-video.mp4', () => 4, { virtual: true });
jest.mock('../../../.codex-tmp/media-pressure-assets/other.mp4', () => 5, { virtual: true });
jest.mock('../../../.codex-tmp/media-pressure-assets/hls-video.json', () => ({ playlist: '' }), { virtual: true });
jest.mock('../../../.codex-tmp/media-pressure-assets/audio-0.wav', () => 2, { virtual: true });
jest.mock('../../../.codex-tmp/media-pressure-assets/audio-1.wav', () => 3, { virtual: true });
jest.mock('../../../.codex-tmp/media-pressure-assets/manifest.json', () => ({ files: [], generator: 'test' }), {
  virtual: true
});
jest.mock('@/platform/diagnostics/diagnosticBootstrap', () => ({}));
jest.mock('expo', () => ({
  ...jest.requireActual<typeof import('expo')>('expo'),
  registerRootComponent: (component: ComponentType) => mockEntries.set(component.name, component)
}));
jest.mock('expo-sqlite', () => ({
  SQLiteDatabase: class {
    async getFirstAsync() {
      return null;
    }
    async execAsync() {}
  },
  openDatabaseAsync: async () => {
    throw new Error('No database IO is admitted by these entry observers');
  }
}));
jest.mock('@/app/AppComposition', () => ({ AppComposition: () => null }));
jest.mock('expo-file-system', () => {
  const lazyFiles = new Proxy(new Map<string, string>(), {
    get: (_target, prop) => {
      const value = Reflect.get(mockFiles, prop, mockFiles);
      return typeof value === 'function' ? value.bind(mockFiles) : value;
    }
  });
  return require('../../helpers/expoFileSystemMock').createMemoryTextExpoFileSystemMock({
    files: lazyFiles,
    getSizeError: (uri: string) => (uri.endsWith('/fixture.part') ? mockSizeFailure : undefined),
    onWrite: (uri: string) => mockWrites.push(uri),
    extra: { DownloadTask: { fromSavable: (...args: unknown[]) => mockResumeFactory(...args) } }
  });
});
jest.mock('@/platform/update/appUpdate', () => ({
  ...jest.requireActual<typeof import('@/platform/update/appUpdate')>('@/platform/update/appUpdate'),
  verifyDownloadedApk: (...args: unknown[]) => mockVerify(...args),
  openApkInstaller: (...args: unknown[]) => mockOpenInstaller(...args)
}));
jest.mock('@/platform/diagnostics/nativeDiagnosticJournal', () => ({
  nativeDiagnosticJournal: () => ({ snapshot: mockSnapshot }),
  diagnosticBuildContext: () => ({})
}));
jest.mock('@/platform/diagnostics/diagnostics', () => ({
  beginDiagnosticTrace: () => ({ traceId: 'entry-trace', appSessionId: 'entry-session' }),
  markDiagnosticStage: () => {},
  createTrace: () => ({}),
  finishDiagnosticTrace: () => {}
}));

beforeAll(() => {
  // Resolve from the test, like the mocks above. A mapped drive can give cwd a different root.
  require('../../../dev/app-update-proof/index');
  require('../../../dev/composer-proof/index');
  require('../../../dev/diagnostics-proof/index');
  require('../../../dev/media-pressure-proof/index');
  require('../../../dev/reader-storage-proof/index');
  require('../../../dev/webview-gateway-proof/index');
});
beforeEach(() => {
  mockFiles.clear();
  mockWrites.length = 0;
  mockSizeFailure = undefined;
  mockSnapshot.mockReset();
  mockVerify.mockClear();
  mockOpenInstaller.mockClear();
  mockResumeFactory.mockReset();
  globalThis.fetch = jest.fn<typeof fetch>(async (input) => {
    if (input !== 'http://127.0.0.1:39081/manifest') throw new Error('Unmatched entry probe network');
    return new Response(JSON.stringify({ version: 'fixture', versionCode: 1, sha256: 'a'.repeat(64), size: 7 }));
  });
});
afterEach(() => {
  jest.restoreAllMocks();
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});

function entry(name: string) {
  const component = mockEntries.get(name);
  if (!component) throw new Error('Original component did not register: ' + name);
  return component;
}

it.each([
  { refusal: null, cleanup: true },
  { refusal: 'begin', cleanup: true },
  { refusal: 'ready', cleanup: true },
  { refusal: null, cleanup: false },
  { refusal: 'begin', cleanup: false }
])('releases the gateway route before reporting completion (%j)', async ({ refusal, cleanup }) => {
  const restore = isolateNetworkProxyModule();
  const phases: string[] = [];
  let active = false;
  try {
    NativeModules.NetworkProxyModule = {
      getSystemNetworkType: async () => 'wifi',
      applyProxy: async (route: unknown) => {
        active = route !== null || !cleanup;
        return active ? { ok: true, port: 1234 } : { ok: true };
      }
    };
    globalThis.fetch = jest.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/plan'))
        return Response.json([{ id: 1, run: 'forms', page: 'forms', mode: 'accept', purpose: 'browser' }]);
      const mark = JSON.parse(String(init?.body));
      const phase = mark.begin ? 'begin' : mark.outcome;
      phases.push(phase);
      expect(active).toBe(phase !== 'done');
      return new Response(null, { status: phase === refusal ? 503 : 200 });
    });
    const App = entry('Probe');
    const view = await render(<App />);
    if (refusal !== 'begin') {
      const page = await view.findByTestId('mock-webview');
      expect(phases).toEqual(['begin']);
      await fireEvent(page, 'message', { nativeEvent: { data: 'ready' } });
    }
    await view.findByText(refusal || !cleanup ? /受控测试中断/ : '已结束');
    if (refusal) expect(view.getByText(/control/)).toBeTruthy();
    if (!cleanup) expect(view.getByText(/仍有本地代理/)).toBeTruthy();
    expect(active).toBe(!cleanup);
    expect(phases.includes('done')).toBe(!refusal && cleanup);
  } finally {
    restore();
  }
});

it('uses fixture cookies during recovery and restores the device reader even when mounting fails', async () => {
  const restore = isolateNetworkProxyModule();
  const existingCookieRead = jest.fn(async () => {
    throw new Error('The proof must not read existing device cookies');
  });
  NativeModules.NetworkProxyModule = { readManagedCookieHeader: existingCookieRead };
  const failure = new Error('mount failed');
  try {
    await expect(
      verifyRecoveryProof('cancel-reopen', {
        hook: async () => {
          expect(await hasLinuxDoInitializationCookies()).toBe(true);
          throw failure;
        },
        unmount: () => {},
        until: async () => {}
      })
    ).rejects.toBe(failure);
    expect(existingCookieRead).not.toHaveBeenCalled();
    expect(NativeModules.NetworkProxyModule.readManagedCookieHeader).toBe(existingCookieRead);
  } finally {
    restore();
  }
});

it('keeps a late initial composer link from clearing shared query data after full-entry unmount', async () => {
  const initial = Promise.withResolvers<string>();
  jest.spyOn(Linking, 'getInitialURL').mockReturnValue(initial.promise);
  const App = entry('App');
  const view = await render(<App />);
  appQueryClient.setQueryData(['whole-entry-proof'], 'retained');
  await view.unmount();
  const clear = jest.spyOn(appQueryClient, 'clear');
  await act(async () => {
    initial.resolve(`wzcomposerproof://${'c'.repeat(32)}?source=nodeseek`);
    await initial.promise;
  });
  expect(clear).not.toHaveBeenCalled();
  expect(appQueryClient.getQueryData(['whole-entry-proof'])).toBe('retained');
});

it('keeps a late diagnostic snapshot from writing after full-entry unmount', async () => {
  const snapshot = Promise.withResolvers<object>();
  mockSnapshot.mockReturnValue(snapshot.promise);
  jest.spyOn(Linking, 'getInitialURL').mockResolvedValue(`wzdiag://export/${'d'.repeat(32)}`);
  const App = entry('DiagnosticProofApp');
  const view = await render(<App />);
  expect(mockSnapshot).toHaveBeenCalledTimes(1);
  await view.unmount();
  await actResolveAndWait(snapshot, () => snapshot.promise, {});
  expect(mockWrites.length).toBe(0);
});

it.each(['resolve', 'reject'] as const)(
  'retires a pending acceptance ownership check before it can %s',
  async (outcome) => {
    const ownership = Promise.withResolvers<string>();
    const readOwner = jest.spyOn(AsyncStorage, 'getItem').mockReturnValueOnce(ownership.promise);
    const transport = globalThis.fetch;
    const view = await render(<AcceptanceProof mode="boundaries" token={'d'.repeat(32)} />);
    expect(readOwner).toHaveBeenCalledWith('reader-storage-proof-owner');
    await view.unmount();
    await act(async () => {
      if (outcome === 'resolve') ownership.resolve('isolated');
      else ownership.reject(new Error('late ownership failure'));
      await ownership.promise.catch(() => undefined);
    });
    expect(globalThis.fetch).toBe(transport);
    expect(mockWrites).toEqual([]);
  }
);

it('restores the transport when recovery unmounts during opt-in storage and ignores its late result', async () => {
  const pending = Promise.withResolvers<void>();
  const reads = jest.spyOn(AsyncStorage, 'getItem').mockResolvedValueOnce('isolated');
  const optIn = jest.spyOn(AsyncStorage, 'setItem').mockReturnValueOnce(pending.promise);
  const originalTransport = globalThis.fetch;
  const view = await render(<AcceptanceProof mode="recovery" token={'e'.repeat(32)} />);
  expect(optIn).toHaveBeenCalledTimes(1);
  const notifications = optIn.mock.calls[0]![1];
  reads.mockResolvedValue(notifications);
  await view.unmount();
  await actResolveAndWait(pending, () => pending.promise);
  expect(globalThis.fetch).toBe(originalTransport);
  expect(reads).toHaveBeenCalledTimes(1);
  expect(mockWrites).toEqual([]);
});

it('keeps a retired media run from downloading assets or publishing receipts when proxy setup finishes', async () => {
  const pending = Promise.withResolvers<void>();
  const proxy = jest.spyOn(networkProxy, 'applyNetworkProxy').mockImplementation(async () => {
    await pending.promise;
    return { ok: true };
  });
  const asset = jest.spyOn(Asset, 'fromModule').mockImplementation(() => {
    throw new Error('Stale asset work');
  });
  jest.spyOn(Linking, 'getInitialURL').mockResolvedValue('wzmediapressure://run?token=retiredmedia');
  const App = entry('Root');
  const view = await render(<App />);
  expect(proxy).toHaveBeenCalledTimes(1);
  await view.unmount();
  await actResolveAndWait(pending, () => pending.promise);
  expect(asset).not.toHaveBeenCalled();
  expect(mockWrites).toEqual([]);
});

it('keeps a newer media link selected when the initial URL arrives late', async () => {
  const initial = Promise.withResolvers<string>();
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof networkProxy.applyNetworkProxy>>>();
  const proxy = jest.spyOn(networkProxy, 'applyNetworkProxy').mockReturnValue(pending.promise);
  jest.spyOn(Linking, 'getInitialURL').mockReturnValue(initial.promise);
  const events = jest.spyOn(Linking, 'addEventListener').mockClear();
  const App = entry('Root');
  const view = await render(<App />);
  const urlEvent = events.mock.calls.find(([type]) => type === 'url')![1];
  try {
    await act(async () => urlEvent({ url: 'wzmediapressure://run?token=freshmedia' }));
    expect(proxy).toHaveBeenCalledTimes(1);
    await act(async () => {
      initial.resolve('wzmediapressure://run?token=retiredmedia');
      await initial.promise;
    });
    expect(proxy).toHaveBeenCalledTimes(1);
    await actRejectAndWait(pending, () => pending.promise.catch(() => undefined), new Error('Proxy unavailable'));
    expect(JSON.parse(mockFiles.get('cache/media-pressure-proof.json')!)).toMatchObject({
      token: 'freshmedia',
      phase: 'failed',
      error: 'Proxy unavailable'
    });
  } finally {
    await view.unmount();
    await actResolveAndWait(pending, () => pending.promise.catch(() => undefined), { ok: true });
  }
});

it.each(['before-commit', 'cleanup-failure'])(
  'restores the %s interceptor when reader initialization fails before interruption',
  async (mode) => {
    const originalExec = SQLiteDatabase.prototype.execAsync;
    const originalRemove = AsyncStorage.removeMany;
    jest.spyOn(AsyncStorage, 'getItem').mockResolvedValue('isolated');
    const load = jest.spyOn(readerStore, 'loadReaderState').mockRejectedValue(new Error('injected reader failure'));
    jest.spyOn(Linking, 'getInitialURL').mockResolvedValue(`wzreaderproofv2://${mode}/ordinary/${'f'.repeat(32)}`);
    const App = entry('ProofApp');
    try {
      const view = await render(<App />);
      expect(load).toHaveBeenCalledTimes(1);
      expect(SQLiteDatabase.prototype.execAsync).toBe(originalExec);
      expect(AsyncStorage.removeMany).toBe(originalRemove);
      await view.unmount();
    } finally {
      SQLiteDatabase.prototype.execAsync = originalExec;
      AsyncStorage.removeMany = originalRemove;
    }
  }
);

it('unlocks the full update entry after final disk-size observation fails', async () => {
  const App = entry('UpdateDownloadProof');
  const view = await render(<App />);
  mockFiles.set('document/wz-update-proof/fixture.part', 'partial');
  mockSizeFailure = new Error('Whole-entry disk-size failure');
  await fireEvent.press(view.getByRole('button', { name: '载入测试 APK' }));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  const disabled = view.getByRole('button', { name: '载入测试 APK' }).props.accessibilityState?.disabled;
  expect(disabled).toBe(false);
  mockSizeFailure = undefined;
  await fireEvent.press(view.getByRole('button', { name: '载入测试 APK' }));
  await actAndWait(() => Promise.resolve());
  expect(globalThis.fetch).toHaveBeenCalledTimes(2);
});

it('keeps the original live diagnostic ready receipt', async () => {
  const snapshot = Promise.withResolvers<object>();
  mockSnapshot.mockReturnValue(snapshot.promise);
  jest.spyOn(Linking, 'getInitialURL').mockResolvedValue(`wzdiag://export/${'e'.repeat(32)}`);
  const App = entry('DiagnosticProofApp');
  await render(<App />);
  await actResolveAndWait(snapshot, () => snapshot.promise, {});
  expect(mockWrites).toEqual(['cache/diagnostic-proof.json']);
  expect(JSON.parse(mockFiles.get(mockWrites[0]!)!)).toMatchObject({ checkpoint: 'ready', proofToken: 'e'.repeat(32) });
});

it('reuses the restored complete update file without fetching an APK', async () => {
  mockFiles.set(
    'document/wz-update-proof/fixture.json',
    JSON.stringify({ version: 'fixture', versionCode: 1, sha256: 'a'.repeat(64), size: 7 })
  );
  mockFiles.set('document/wz-update-proof/fixture.apk', 'fullapk');
  const App = entry('UpdateDownloadProof');
  const view = await render(<App />);
  await fireEvent.press(view.getByRole('button', { name: '校验并打开安装确认' }));
  expect(mockVerify).toHaveBeenCalledWith(
    undefined,
    'document/wz-update-proof/fixture.apk',
    expect.objectContaining({ sha256: 'a'.repeat(64) })
  );
  expect(mockOpenInstaller).toHaveBeenCalledWith(undefined, 'document/wz-update-proof/fixture.apk');
  expect(globalThis.fetch).not.toHaveBeenCalled();
  expect(mockFiles.get('document/wz-update-proof/fixture.apk')).toBe('fullapk');
});

it('recovers a verified full response from an ignored range in the isolated proof directory', async () => {
  const fixture = 'document/wz-update-proof/fixture';
  mockFiles.set(fixture + '.json', JSON.stringify({ version: 'fixture', versionCode: 1, size: 7 }));
  mockFiles.set(fixture + '.part', '123');
  mockFiles.set(fixture + '.part.replacement', 'fullapk');
  const App = entry('UpdateDownloadProof');
  const view = await render(<App />);
  expect(mockVerify).toHaveBeenCalledWith(undefined, fixture + '.part.replacement', expect.anything(), true);
  expect(mockFiles.get(fixture + '.apk')).toBe('fullapk');
  expect(mockFiles.has(fixture + '.part')).toBe(false);
  expect(mockFiles.has(fixture + '.part.replacement')).toBe(false);
  expect(view.getByRole('button', { name: '校验并打开安装确认' })).toBeEnabled();
  expect(mockOpenInstaller).not.toHaveBeenCalled();
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it('keeps pause disabled while only the manifest is in flight', async () => {
  const manifest = Promise.withResolvers<Response>();
  globalThis.fetch = jest.fn<typeof fetch>(() => manifest.promise);
  const App = entry('UpdateDownloadProof');
  const view = await render(<App />);
  await fireEvent.press(view.getByRole('button', { name: '载入测试 APK' }));
  expect(view.getByRole('button', { name: '暂停' })).toBeDisabled();
  await actResolveAndWait(manifest, () => manifest.promise, new Response('{}'));
});

it('reports pause failure only while that transfer is active', async () => {
  mockFiles.set('document/wz-update-proof/fixture.part', '123');
  const transfer = Promise.withResolvers<File>();
  const pause = Promise.withResolvers<void>();
  const verify = Promise.withResolvers<void>();
  mockVerify.mockReturnValueOnce(verify.promise);
  const pauseAsync = jest
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(new Error('busy'))
    .mockReturnValueOnce(pause.promise);
  mockResumeFactory.mockReturnValue({ resumeAsync: () => transfer.promise, pauseAsync, release: jest.fn() });
  const App = entry('UpdateDownloadProof');
  const view = await render(<App />);
  await fireEvent.press(view.getByRole('button', { name: '载入测试 APK' }));
  await fireEvent.press(view.getByRole('button', { name: /下载\/续传 APK/i }));
  const pauseButton = () => view.getByRole('button', { name: '暂停' });
  await fireEvent.press(pauseButton());
  expect(view.queryByText(/暂停失败.*busy/)).toBeTruthy();
  expect(pauseButton()).toBeEnabled();
  await fireEvent.press(pauseButton());
  expect(pauseButton()).toBeDisabled();
  const result = new File('document/wz-update-proof/fixture.part.replacement');
  mockFiles.set(result.uri, 'fullapk');
  await actResolveAndWait(transfer, () => transfer.promise, result);
  expect(mockVerify).toHaveBeenCalledTimes(1);
  await actRejectAndWait(pause, () => expect(pause.promise).rejects.toThrow('already done'), new Error('already done'));
  expect(view.queryByText(/already done/)).toBeNull();
  expect(pauseButton()).toBeDisabled();
  await actResolveAndWait(verify, () => verify.promise, undefined);
  expect(view.getByText(/SHA-256 校验通过/)).toBeVisible();
  expect(mockFiles.get('document/wz-update-proof/fixture.apk')).toBe('fullapk');
  expect(mockFiles.has('document/wz-update-proof/fixture.part')).toBe(false);
});

it('pauses and resumes from the retained real entry disk offset before completing', async () => {
  mockFiles.set(
    'document/wz-update-proof/fixture.json',
    JSON.stringify({ version: 'fixture', versionCode: 1, sha256: 'a'.repeat(64), size: 7 })
  );
  mockFiles.set('document/wz-update-proof/fixture.part', '123');
  const pending = Promise.withResolvers<object | null>();
  const first = {
    resumeAsync: jest.fn(() => pending.promise),
    pauseAsync: jest.fn(async () => {
      pending.resolve(null);
    }),
    release: jest.fn()
  };
  const second = {
    resumeAsync: jest.fn(async () => {
      mockFiles.set('document/wz-update-proof/fixture.part', 'fullapk');
      return new File('document/wz-update-proof/fixture.part');
    }),
    release: jest.fn()
  };
  mockResumeFactory.mockReturnValueOnce(first).mockReturnValueOnce(second);
  mockVerify.mockRejectedValueOnce(Object.assign(new Error('Unfinished prefix'), { code: 'apk_invalid' }));
  const App = entry('UpdateDownloadProof');
  const view = await render(<App />);
  expect(mockVerify).toHaveBeenCalledWith(undefined, 'document/wz-update-proof/fixture.part', expect.anything(), false);
  mockVerify.mockClear();
  await fireEvent.press(view.getByRole('button', { name: /下载\/续传 APK/i }));
  await fireEvent.press(view.getByRole('button', { name: '暂停' }));
  await actAndWait(() => pending.promise);
  expectCalledOnce({ pauseAsync: first.pauseAsync, release: first.release });
  expect(mockVerify).not.toHaveBeenCalled();
  expect(mockFiles.get('document/wz-update-proof/fixture.part')).toBe('123');
  await fireEvent.press(view.getByRole('button', { name: /下载\/续传 APK/i }));
  await actAndWait(() => Promise.resolve());
  expect(mockResumeFactory.mock.calls.map(([value]) => value)).toEqual([
    expect.objectContaining({ resumeData: '3', fileUri: 'document/wz-update-proof/fixture.part' }),
    expect.objectContaining({ resumeData: '3', fileUri: 'document/wz-update-proof/fixture.part' })
  ]);
  expectCalledOnce({ release: second.release, mockVerify });
  expect(mockFiles.get('document/wz-update-proof/fixture.apk')).toBe('fullapk');
  expect(mockFiles.has('document/wz-update-proof/fixture.part')).toBe(false);
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it('preserves the primary update feedback and disk observation failure while unlocking', async () => {
  const primary = Object.assign(new Error('Manifest failed'), { code: 'E_MANIFEST' });
  globalThis.fetch = jest.fn<typeof fetch>(async () => {
    throw primary;
  });
  const App = entry('UpdateDownloadProof');
  const view = await render(<App />);
  mockFiles.set('document/wz-update-proof/fixture.part', 'partial');
  mockSizeFailure = new Error('Disk observation failed');
  await fireEvent.press(view.getByRole('button', { name: '载入测试 APK' }));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  const feedback = view.queryByText(/测试操作失败：E_MANIFEST/);
  expect(feedback).toBeTruthy();
  expect(feedback?.props.children).toContain('测试操作失败：E_MANIFEST Manifest failed');
  expect(feedback?.props.children).toContain('Disk observation failed');
  expect(view.getByRole('button', { name: '载入测试 APK' }).props.accessibilityState?.disabled).toBe(false);
});

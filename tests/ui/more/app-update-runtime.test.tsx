import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { renderHook } from '@testing-library/react-native';
import { useLayoutEffect } from 'react';
import { AppState, NativeModules } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { pressLabels, act, fireEvent, render, waitFor, within } from '../render';

import { actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import appConfig from '../../../app.json';
import { useAppUpdateRuntime } from '@/platform/update/useAppUpdateRuntime';
import { MoreUpdatePanel } from '@/features/more/components/MoreUpdatePanel';
import { type ApkInstaller, type AppUpdateInfo, UPDATE_APK_NAME } from '@/platform/update/appUpdate';
import { Directory, File, type DownloadProgress, type DownloadTaskOptions } from 'expo-file-system';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { expectCalledOnce, expectNoCalls } from '../checks';
afterEach(() => setDiagnosticWriter(null));

const mockFiles = new Map<string, number>();
const mockStore = new Map<string, string>();
const mockCheck = jest.fn<() => Promise<AppUpdateInfo | null>>();
const mockOpen = jest.fn<NonNullable<ApkInstaller['installApk']>>();
const mockNetwork = jest.fn<() => Promise<void>>();
const mockNotify = jest.fn();
const mockReceivedOffsets: number[] = [];
const mockAppendedRange: boolean[] = [];
const mockTaskFactory = jest.fn();
type Transfer = (uri: string, progress: (data: DownloadProgress) => void) => Promise<File | null>;
const mockPlans: Transfer[] = [];
const mockPause = jest.fn<() => Promise<void>>();
let mockLastProgress: ((data: DownloadProgress) => void) | undefined;
let mockReducedMotion = false;

jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  ...jest.requireActual<typeof import('react-native-reanimated')>('react-native-reanimated'),
  useReducedMotion: () => mockReducedMotion
}));

jest.mock('@react-native-async-storage/async-storage', () =>
  require('../storageMock').createMemoryAsyncStorageMock(() => mockStore)
);

jest.mock('@/platform/update/appUpdate', () => ({
  ...jest.requireActual<typeof import('@/platform/update/appUpdate')>('@/platform/update/appUpdate'),
  checkGithubAppUpdate: () => mockCheck()
}));

jest.mock('expo-file-system', () => {
  const uri = (parts: (string | { uri: string })[]) =>
    parts.map((part) => (typeof part === 'string' ? part : part.uri)).join('/');
  class MockFile {
    uri: string;
    constructor(...parts: (string | { uri: string })[]) {
      this.uri = uri(parts);
    }
    get name() {
      return this.uri.split('/').pop()!;
    }
    get exists() {
      return mockFiles.has(this.uri);
    }
    get size() {
      return mockFiles.get(this.uri) ?? 0;
    }
    delete() {
      mockFiles.delete(this.uri);
    }
    async move(destination: MockFile) {
      mockFiles.set(destination.uri, this.size);
      this.delete();
      this.uri = destination.uri;
    }
    static createDownloadTask(_url: string, file: MockFile, options: DownloadTaskOptions) {
      return task(file.uri, 0, options);
    }
  }
  class MockDirectory {
    uri: string;
    constructor(...parts: (string | { uri: string })[]) {
      this.uri = uri(parts);
    }
    get exists() {
      return true;
    }
    create() {}
    list() {
      return [...mockFiles.keys()]
        .filter((path) => path.slice(0, path.lastIndexOf('/')) === this.uri)
        .map((path) => new MockFile(path));
    }
  }
  function task(uri: string, offset: number, options: DownloadTaskOptions) {
    mockTaskFactory();
    const result = {
      state: offset ? 'paused' : 'idle',
      appendedRange: false,
      release: jest.fn(),
      pauseAsync: async () => {
        await mockPause();
        result.state = 'paused';
      },
      downloadAsync: () => transfer('idle'),
      resumeAsync: () => transfer('paused')
    };
    async function transfer(required: 'idle' | 'paused'): Promise<object | null> {
      if (result.state !== required) throw new Error(`Expected ${required} task, got ${result.state}`);
      result.state = 'active';
      mockReceivedOffsets.push(offset);
      const appendedRange = mockAppendedRange.shift() ?? offset > 0;
      if (options.headers?.['Accept-Encoding'] !== 'identity') throw new Error('Expected identity encoding');
      const progress = options.onProgress!;
      mockLastProgress = progress;
      const plan = mockPlans.shift();
      if (plan) {
        const completed = await plan(uri, progress);
        if (completed) result.appendedRange = appendedRange;
        return completed;
      }
      const destination = offset && !appendedRange ? `${uri}.replacement` : uri;
      mockFiles.set(destination, 100);
      progress({ bytesWritten: 100, totalBytes: 100 });
      result.state = 'completed';
      result.appendedRange = appendedRange;
      return new MockFile(destination);
    }
    return result;
  }
  return {
    File: MockFile,
    Directory: MockDirectory,
    Paths: { cache: new MockDirectory('file:///cache'), document: new MockDirectory('file:///documents') },
    DownloadTask: {
      fromSavable: (saved: { fileUri: string; resumeData: string }, options: DownloadTaskOptions) =>
        task(saved.fileUri, Number(saved.resumeData), options)
    }
  };
});

function update(increment = 1): AppUpdateInfo {
  const [major, minor, patch] = appConfig.expo.version.split('.').map(Number);
  const version = `${major}.${minor}.${patch + increment}`;
  return {
    version,
    versionName: version,
    versionCode: appConfig.expo.android.versionCode + increment,
    sha256: String(increment).repeat(64),
    signerSha256: appConfig.expo.extra.releaseSignerSha256,
    packageName: appConfig.expo.android.package,
    notes: '更新说明',
    apkUrl: `https://github.com/everythink98/wz-android/releases/download/v${version}/${UPDATE_APK_NAME}`
  };
}
function target(info = update(), complete = false) {
  return `file:///documents/wz-update/wz-update-${info.versionCode}-${info.sha256}.${complete ? 'apk' : 'part'}`;
}
function save(info = update(), totalBytes: number | null = 100) {
  mockStore.set('app-update-download', JSON.stringify({ format: 1, update: info, totalBytes }));
}
const options = { fetcher: jest.fn<typeof fetch>(), beforeRequest: mockNetwork, notify: mockNotify };
async function readyHook() {
  const hook = await renderHook(() => useAppUpdateRuntime(options));
  await waitFor(() => expect(hook.result.current.phase).toBe('idle'));
  return hook;
}

async function checkedUpdate() {
  const hook = await readyHook();
  await act(() => hook.result.current.checkAppUpdate());
  return hook;
}

async function runDownload() {
  const hook = await checkedUpdate();
  await act(() => hook.result.current.startAppUpdateDownload());
  return hook;
}

async function resumeOnRestart() {
  const hook = await readyHook();
  await act(() => hook.result.current.resumeAppUpdateDownload());
  return hook;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFiles.clear();
  mockStore.clear();
  mockPlans.length = 0;
  mockReceivedOffsets.length = 0;
  mockAppendedRange.length = 0;
  mockCheck.mockResolvedValue(update());
  mockOpen.mockResolvedValue(true);
  mockNetwork.mockResolvedValue();
  mockPause.mockResolvedValue();
  mockLastProgress = undefined;
  mockReducedMotion = false;
  AppState.currentState = 'active';
  NativeModules.ApkInstallerModule = {
    installApk: mockOpen,
    inspectApk: jest.fn(async (uri: string) => {
      if (mockFiles.get(uri) !== 100) throw Object.assign(new Error('APK 文件无法识别'), { code: 'apk_invalid' });
      return uri.includes(update(2).sha256) ? update(2) : update();
    })
  };
});

const openReleaseNoteLink = jest.fn<(href: string) => void>();

function RuntimePanel({ active = true, visible = true }: { active?: boolean; visible?: boolean }) {
  const runtime = useAppUpdateRuntime(options);
  return visible ? (
    <MoreUpdatePanel
      active={active}
      runtime={{
        phase: runtime.phase,
        artifact: runtime.artifact,
        restoreFailed: runtime.restoreFailed,
        info: runtime.appUpdateInfo,
        message: runtime.appUpdateMessage,
        progress: runtime.downloadProgress,
        check: runtime.checkAppUpdate,
        openReleaseNoteLink,
        start: runtime.startAppUpdateDownload,
        pause: runtime.pauseAppUpdateDownload,
        resume: runtime.resumeAppUpdateDownload,
        install: runtime.installAppUpdate
      }}
    />
  ) : null;
}

describe('recoverable app updates', () => {
  it('updates download progress without committing the root runtime for every sample', async () => {
    const completed = Promise.withResolvers<null>();
    mockPlans.push(() => completed.promise);
    const rootCommit = jest.fn();
    const hook = await renderHook(() => {
      const runtime = useAppUpdateRuntime(options);
      useLayoutEffect(() => {
        rootCommit();
      });
      return runtime;
    });
    await waitFor(() => expect(hook.result.current.phase).toBe('idle'));
    await actAndWait(() => hook.result.current.checkAppUpdate());
    const { pending: download } = await actStart(() => hook.result.current.startAppUpdateDownload());
    await waitFor(() => expect(mockLastProgress).toBeDefined());
    try {
      rootCommit.mockClear();
      for (let bytes = 10; bytes <= 90; bytes += 10) {
        await act(async () => {
          mockLastProgress?.({ bytesWritten: bytes, totalBytes: 100 });
        });
      }
      expect(rootCommit).toHaveBeenCalledTimes(0);
    } finally {
      await actResolveAndWait(completed, () => download, null);
    }
  });
  it('keeps one writer, ignores duplicate progress and restores the file after repeated pauses', async () => {
    const oldCallbacks: ((data: DownloadProgress) => void)[] = [];
    let active = 0;
    let peak = 0;
    let hook = await checkedUpdate();
    for (let round = 0; round < 50; round++) {
      const pending = Promise.withResolvers<null>();
      mockPlans.push(async (uri, progress) => {
        peak = Math.max(peak, ++active);
        mockFiles.set(uri, round + 1);
        for (let event = 0; event < 200; event++) progress({ bytesWritten: round + 1, totalBytes: 100 });
        for (const stale of oldCallbacks) stale({ bytesWritten: 99, totalBytes: 200 });
        oldCallbacks.push(progress);
        try {
          return await pending.promise;
        } finally {
          active--;
        }
      });
      mockPause.mockImplementationOnce(async () => pending.resolve(null));
      let downloads: Promise<void>[] = [];
      try {
        await act(async () => {
          downloads = Array.from({ length: 100 }, () =>
            round === 0 ? hook.result.current.startAppUpdateDownload() : hook.result.current.resumeAppUpdateDownload()
          );
        });
        await waitFor(() => expect(mockReceivedOffsets).toHaveLength(round + 1));
        expect(active).toBe(1);
        expect(hook.result.current.downloadProgress.getSnapshot()?.downloadedBytes).toBe(round + 1);
        const writes = jest.mocked(AsyncStorage.setItem).mock.calls.length;
        const refresh = jest.fn();
        const unsubscribe = hook.result.current.downloadProgress.subscribe(refresh);
        await act(async () => {
          for (let event = 0; event < 100; event++) mockLastProgress!({ bytesWritten: round + 1, totalBytes: 100 });
        });
        unsubscribe();
        expect(refresh).not.toHaveBeenCalled();
        expect(AsyncStorage.setItem).toHaveBeenCalledTimes(writes);
        await act(async () => {
          await Promise.all(Array.from({ length: 100 }, () => hook.result.current.pauseAppUpdateDownload()));
          await Promise.all(downloads);
          for (let event = 0; event < 100; event++) mockLastProgress!({ bytesWritten: 99, totalBytes: 200 });
        });
        expect(hook.result.current.artifact).toMatchObject({
          downloadedBytes: round + 1,
          totalBytes: 100,
          kind: 'partial'
        });
        expect(hook.result.current.downloadProgress.getSnapshot()).toBeNull();
        expect(active).toBe(0);
        await hook.unmount();
        hook = await readyHook();
        expect(hook.result.current.artifact).toMatchObject({
          kind: 'partial',
          downloadedBytes: round + 1,
          totalBytes: 100
        });
      } finally {
        await actResolveAndWait(pending, () => Promise.all(downloads), null);
      }
    }
    await act(() => hook.result.current.resumeAppUpdateDownload());
    expect(hook.result.current.artifact).toMatchObject({ kind: 'verified', bytes: 100 });
    await hook.unmount();
    const restored = await readyHook();
    expect(restored.result.current.artifact).toMatchObject({ kind: 'verified', bytes: 100, update: update() });
    expect(mockReceivedOffsets).toEqual(Array.from({ length: 51 }, (_, index) => index));
    expect(mockPause).toHaveBeenCalledTimes(50);
    expect(mockOpen).toHaveBeenCalledTimes(1);
    expect(peak).toBe(1);
    expect(mockFiles.has(target())).toBe(false);
    expect(mockFiles.get(target(update(), true))).toBe(100);
    await restored.unmount();
  });

  it('reuses the complete APK for repeated offline installation', async () => {
    const hook = await runDownload();
    expect(hook.result.current.artifact).toMatchObject({ kind: 'verified', bytes: 100 });
    mockNetwork.mockRejectedValue(new Error('offline'));
    await act(() => hook.result.current.installAppUpdate());
    expect(mockReceivedOffsets).toEqual([0]);
    expect(mockOpen).toHaveBeenCalledTimes(2);
    expect(mockFiles.get(target(update(), true))).toBe(100);
  });

  it('rejects a local APK truncated after restore even when the completed transfer inspection would pass', async () => {
    save();
    const apk = target(update(), true);
    mockFiles.set(apk, 100);
    const hook = await readyHook();
    expect(hook.result.current.artifact).toMatchObject({ kind: 'verified', bytes: 100 });
    mockFiles.set(apk, 85);
    NativeModules.ApkInstallerModule.inspectCompletedApk = jest.fn(async () => update());
    const events = captureDiagnosticEvents();
    await act(() => hook.result.current.installAppUpdate());
    expect(hook.result.current.artifact).toMatchObject({ kind: 'partial', downloadedBytes: 0 });
    expect(mockFiles.has(apk)).toBe(false);
    expectNoCalls({ mockOpen, mockNetwork });
    expect(events).toContainEqual(
      expect.objectContaining({ operation: 'install', phase: 'parse', state: 'failure', reason: 'invalid_response' })
    );
  });

  it('retries cold recovery and opens a verified local APK while offline', async () => {
    save();
    const apk = target(update(), true);
    mockFiles.set(apk, 100);
    mockNetwork.mockRejectedValue(new Error('offline'));
    const inspect = jest.mocked(NativeModules.ApkInstallerModule.inspectApk);
    const unavailable = Object.assign(new Error('临时无法读取安装包'), { code: 'apk_inspect_failed' });
    inspect.mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable);
    const view = await render(<RuntimePanel />);

    await waitFor(() => expect(view.getByLabelText('重试恢复').props.accessibilityState.disabled).toBe(false));
    expect(view.queryByLabelText('安装')).toBeNull();
    await fireEvent.press(view.getByLabelText('重试恢复'));
    await waitFor(() => expect(view.getByLabelText('重试恢复').props.accessibilityState.disabled).toBe(false));
    expect(mockFiles.get(apk)).toBe(100);
    expect(mockOpen).not.toHaveBeenCalled();

    await fireEvent.press(view.getByLabelText('重试恢复'));
    await waitFor(() => expect(view.getByLabelText('安装').props.accessibilityState.disabled).toBe(false));
    expect(inspect.mock.calls).toEqual([[apk], [apk], [apk]]);
    expect(mockOpen.mock.calls).toEqual([[apk]]);
    expect(mockNetwork).not.toHaveBeenCalled();
    expect(mockReceivedOffsets).toEqual([]);
  });

  it('discards an APK that fails verification when cold recovery is retried', async () => {
    save();
    const apk = target(update(), true);
    mockFiles.set(apk, 100);
    jest
      .mocked(NativeModules.ApkInstallerModule.inspectApk)
      .mockRejectedValueOnce(Object.assign(new Error('临时无法读取安装包'), { code: 'apk_inspect_failed' }))
      .mockResolvedValueOnce({ ...update(), signerSha256: '9'.repeat(64) });
    const view = await render(<RuntimePanel />);

    await waitFor(() => expect(view.getByLabelText('重试恢复').props.accessibilityState.disabled).toBe(false));
    await fireEvent.press(view.getByLabelText('重试恢复'));
    await waitFor(() => expect(view.getByLabelText('下载并安装').props.accessibilityState.disabled).toBe(false));
    expect(view.queryByLabelText('安装')).toBeNull();
    expect(mockFiles.has(apk)).toBe(false);
    expectNoCalls({ mockOpen, mockNetwork });
  });

  it('binds a retained download action to the current recovery result and checked version', async () => {
    save();
    const localApk = target(update(), true);
    mockFiles.set(localApk, 100);
    jest
      .mocked(NativeModules.ApkInstallerModule.inspectApk)
      .mockRejectedValueOnce(Object.assign(new Error('临时无法读取安装包'), { code: 'apk_inspect_failed' }));
    const hook = await readyHook();
    const start = hook.result.current.startAppUpdateDownload;
    mockCheck.mockResolvedValueOnce(update(2));
    await act(() => hook.result.current.checkAppUpdate());
    await act(() => start());
    expect(mockReceivedOffsets).toEqual([]);
    expect(mockFiles.get(localApk)).toBe(100);

    await act(() => hook.result.current.installAppUpdate());
    await act(() => start());
    expect(mockReceivedOffsets).toEqual([0]);
    expect(mockOpen.mock.calls).toEqual([[localApk], [target(update(2), true)]]);
    expect(hook.result.current.artifact).toMatchObject({ kind: 'verified', update: update(2) });
  });

  it('resumes from the bytes on disk after a network failure and remount', async () => {
    mockPlans.push(async (uri, progress) => {
      mockFiles.set(uri, 40);
      progress({ bytesWritten: 50, totalBytes: 100 });
      throw new Error('network failed');
    });
    const first = await runDownload();
    expect(first.result.current.artifact).toMatchObject({ kind: 'partial', downloadedBytes: 40 });
    await first.unmount();
    const restored = await resumeOnRestart();
    expect(mockReceivedOffsets).toEqual([0, 40]);
    expect(restored.result.current.artifact).toMatchObject({ kind: 'verified', bytes: 100 });
  });

  it('preserves a pause requested before the native download task exists', async () => {
    const prepared = Promise.withResolvers<void>();
    const hook = await checkedUpdate();
    mockNetwork.mockReturnValueOnce(prepared.promise);
    let download!: Promise<void>;
    try {
      ({ pending: download } = await actStart(() => hook.result.current.startAppUpdateDownload()));
      await waitFor(() => expect(mockNetwork).toHaveBeenCalledTimes(2));
      await act(() => hook.result.current.pauseAppUpdateDownload());
      expect(hook.result.current.phase).toBe('pausing');
      expect(mockTaskFactory).not.toHaveBeenCalled();
      expect(mockReceivedOffsets).toEqual([]);
      await actResolveAndWait(prepared, () => download);
      expect(mockReceivedOffsets).toEqual([]);
      expectNoCalls({ mockTaskFactory, mockPause, mockOpen });
      expect(hook.result.current.artifact).toMatchObject({ kind: 'partial', downloadedBytes: 0 });
      await act(() => hook.result.current.resumeAppUpdateDownload());
      expect(mockReceivedOffsets).toEqual([0]);
      expectCalledOnce({ mockTaskFactory, mockOpen });
    } finally {
      await actResolveAndWait(prepared, () => download);
      await hook.unmount();
    }
  });

  it('pauses and ignores late progress before resuming from the saved file', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const pending = Promise.withResolvers<null>();
    mockPlans.push(async (uri, progress) => {
      mockFiles.set(uri, 30);
      progress({ bytesWritten: 30, totalBytes: 100 });
      return pending.promise;
    });
    mockPause.mockImplementationOnce(async () => {
      pending.resolve(null);
    });
    const hook = await checkedUpdate();
    const { pending: download } = await actStart(() => hook.result.current.startAppUpdateDownload());
    await waitFor(() => expect(mockReceivedOffsets).toEqual([0]));
    const oldProgress = mockLastProgress!;
    await act(() => hook.result.current.pauseAppUpdateDownload());
    await act(async () => {
      await download;
      oldProgress({ bytesWritten: 99, totalBytes: 100 });
    });
    expect(hook.result.current.artifact).toMatchObject({ kind: 'partial', downloadedBytes: 30 });
    expect(hook.result.current.downloadProgress.getSnapshot()).toBeNull();
    await act(() => hook.result.current.resumeAppUpdateDownload());
    expect(mockReceivedOffsets).toEqual([0, 30]);
    expect(recordedEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operation: 'pause', phase: 'finish', outcome: 'success', state: 'paused' }),
        expect.objectContaining({ operation: 'download', phase: 'finish', state: 'paused', downloadedBytes: 30 }),
        expect.objectContaining({ operation: 'download', phase: 'transport', state: 'resuming', downloadedBytes: 30 }),
        expect.objectContaining({ operation: 'download', phase: 'parse', state: 'verified' })
      ])
    );
  });

  it('keeps an active download controllable when the native pause request fails', async () => {
    const pending = Promise.withResolvers<null>();
    mockPlans.push(async () => pending.promise);
    mockPause.mockRejectedValueOnce(new Error('暂停请求失败'));
    const hook = await readyHook();
    let download: Promise<void> | undefined;
    try {
      await act(() => hook.result.current.checkAppUpdate());
      ({ pending: download } = await actStart(() => hook.result.current.startAppUpdateDownload()));
      await waitFor(() => expect(mockReceivedOffsets).toEqual([0]));
      await act(() => hook.result.current.pauseAppUpdateDownload());
      expect(hook.result.current.phase).toBe('downloading');
      expect(hook.result.current.appUpdateMessage).toBe('暂停请求失败');
      await act(async () => mockLastProgress!({ bytesWritten: 45, totalBytes: 100 }));
      expect(hook.result.current.downloadProgress.getSnapshot()?.downloadedBytes).toBe(45);
      mockPause.mockImplementationOnce(async () => pending.resolve(null));
      await act(() => hook.result.current.pauseAppUpdateDownload());
      expect(mockPause).toHaveBeenCalledTimes(2);
    } finally {
      await actResolveAndWait(pending, () => download, null);
      await hook.unmount();
    }
  });

  it('preserves the local target when a check fails or finds a different version', async () => {
    save();
    mockFiles.set(target(update(), true), 100);
    const hook = await readyHook();
    mockCheck.mockRejectedValueOnce(new Error('check failed'));
    await act(() => hook.result.current.checkAppUpdate());
    expect(hook.result.current.artifact).toMatchObject({ kind: 'verified', bytes: 100 });
    mockCheck.mockResolvedValue(update(2));
    await act(() => hook.result.current.checkAppUpdate());
    expect(hook.result.current.artifact?.update).toEqual(update());
    await act(() => hook.result.current.startAppUpdateDownload());
    expect(hook.result.current.artifact?.update).toEqual(update(2));
    expect(mockFiles.has(target(update(), true))).toBe(false);
  });

  it('keeps the committed new target when Android removes a legacy cache file during replacement cleanup', async () => {
    save();
    mockFiles.set(target(update(), true), 100);
    const oldCache = 'file:///cache/wz-update.apk';
    mockFiles.set(oldCache, 100);
    mockCheck.mockResolvedValue(update(2));
    const deleteFile = jest.spyOn(File.prototype, 'delete').mockImplementation(function (this: File) {
      mockFiles.delete(this.uri);
      if (this.uri === oldCache) throw new Error('缓存文件在删除前已被系统清理');
    });
    const view = await render(<RuntimePanel />);
    try {
      await waitFor(() => expect(view.getByLabelText('安装').props.accessibilityState.disabled).toBe(false));
      await fireEvent.press(view.getByLabelText('检查更新'));
      await fireEvent.press(view.getByRole('button', { name: `下载 ${update(2).version} 并替换本地包` }));
      await waitFor(() => expect(view.getByRole('button', { name: '安装' })).toBeEnabled());
      expect(view.getByText(`当前版本 ${appConfig.expo.version} → ${update(2).version}`)).toBeTruthy();
      expect(mockNotify).not.toHaveBeenCalledWith(expect.stringContaining('安装包已保留'));
      expect(mockFiles.has(target(update(), true))).toBe(false);
      expect(mockReceivedOffsets).toEqual([0]);
    } finally {
      deleteFile.mockRestore();
      await view.unmount();
    }
    const reopened = await readyHook();
    try {
      expect(reopened.result.current.artifact).toMatchObject({ kind: 'verified', update: update(2) });
    } finally {
      await reopened.unmount();
    }
  });

  it.each(['inspection', 'persistence'] as const)(
    'preserves the ready old package if replacement %s fails before committing',
    async (stage) => {
      save();
      const oldFile = target(update(), true);
      mockFiles.set(oldFile, 100);
      mockCheck.mockResolvedValue(update(2));
      const hook = await checkedUpdate();
      if (stage === 'inspection') {
        mockFiles.set(target(update(2), true), 100);
        jest.mocked(NativeModules.ApkInstallerModule.inspectApk).mockRejectedValueOnce(new Error('磁盘读取失败'));
      } else {
        jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('无法保存更新记录'));
      }
      await act(() => hook.result.current.startAppUpdateDownload());
      expect(hook.result.current.artifact).toMatchObject({ kind: 'verified', update: update() });
      expect(mockFiles.has(oldFile)).toBe(true);
      expect(JSON.parse(mockStore.get('app-update-download')!)).toMatchObject({ update: update() });
      expect(hook.result.current.appUpdateMessage).toContain('安装包已保留');
      expect(mockTaskFactory).not.toHaveBeenCalled();
      await act(() => hook.result.current.installAppUpdate());
      expect(mockOpen).toHaveBeenCalledWith(oldFile);
    }
  );

  it('keeps unrelated files while migrating a verified legacy cache', async () => {
    const legacy = `file:///cache/wz-update-${update().versionCode}-${update().sha256}.apk`;
    mockFiles.set(legacy, 100);
    mockFiles.set('file:///cache/avatar.png', 20);
    const hook = await checkedUpdate();
    mockNetwork.mockRejectedValue(new Error('offline'));
    await act(() => hook.result.current.startAppUpdateDownload());
    expect(mockReceivedOffsets).toEqual([]);
    expect(mockFiles.has(legacy)).toBe(false);
    expect(mockFiles.get('file:///cache/avatar.png')).toBe(20);
    expect(mockOpen).toHaveBeenCalledTimes(1);
  });

  it('requires a fresh install action after leaving and returning during verification (MORE-04)', async () => {
    const inspected = Promise.withResolvers<AppUpdateInfo>();
    const inspect = jest.mocked(NativeModules.ApkInstallerModule.inspectApk);
    inspect.mockImplementation(async (uri: string) => (uri === target(update(), true) ? inspected.promise : update()));
    const calls = jest.mocked(AppState.addEventListener).mock.calls;
    const start = calls.length;
    const hook = await checkedUpdate();
    const { pending } = await actStart(() => hook.result.current.startAppUpdateDownload());
    try {
      await waitFor(() => expect(inspect).toHaveBeenCalledWith(target(update(), true)));
      for (const next of ['background', 'active'] as const) {
        AppState.currentState = next;
        for (const [event, listener] of calls.slice(start)) if (event === 'change') listener(next);
      }
      await actResolveAndWait(inspected, () => pending, update());
      expect(mockOpen).not.toHaveBeenCalled();
      expect(hook.result.current.artifact?.kind).toBe('verified');
      await act(() => hook.result.current.installAppUpdate());
      expect(mockOpen).toHaveBeenCalledTimes(1);
      expect(mockReceivedOffsets).toEqual([0]);
    } finally {
      inspected.resolve(update());
      await pending;
      await hook.unmount();
    }
  });

  it.each([
    { exit: 'pause', stage: 'inspection' },
    { exit: 'unmount', stage: 'inspection' },
    { exit: 'pause', stage: 'metadata' },
    { exit: 'unmount', stage: 'metadata' }
  ] as const)(
    'keeps the partial APK on $exit during range-retry $stage and waits for explicit resume',
    async ({ exit, stage }) => {
      save();
      mockFiles.set(target(), 32);
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      mockPlans.push(async () => {
        if (stage === 'inspection') {
          jest.mocked(NativeModules.ApkInstallerModule.inspectApk).mockImplementationOnce(async () => {
            reached.resolve();
            await release.promise;
            throw Object.assign(new Error('APK 文件不完整'), { code: 'apk_invalid' });
          });
        } else {
          jest.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
            reached.resolve();
            await release.promise;
            mockStore.set(key, value);
          });
        }
        throw Object.assign(new Error('range'), { code: 'ERR_DOWNLOAD_RANGE' });
      });
      const original = await readyHook();
      let transfer: Promise<void> | undefined;
      let current = original;
      try {
        await act(async () => {
          transfer = original.result.current.resumeAppUpdateDownload();
        });
        await reached.promise;
        if (exit === 'pause') await act(() => original.result.current.pauseAppUpdateDownload());
        else await original.unmount();
        await actResolveAndWait(release, () => transfer);
        expect(mockReceivedOffsets).toEqual([32]);
        expect(mockFiles.get(target())).toBe(32);
        if (exit === 'unmount') current = await readyHook();
        expect(current.result.current.artifact).toMatchObject({ kind: 'partial', downloadedBytes: 32 });
        await act(() => current.result.current.resumeAppUpdateDownload());
        expect(mockReceivedOffsets).toEqual([32, 32]);
        expect(current.result.current.artifact?.kind).toBe('verified');
      } finally {
        release.resolve();
        await transfer;
        if (exit === 'pause' || current !== original) await current.unmount();
      }
    }
  );

  it('restarts once on a rejected range while preserving the same trusted identity', async () => {
    const recordedEvents = captureDiagnosticEvents();
    save();
    mockFiles.set(target(), 40);
    mockPlans.push(async () => {
      throw Object.assign(new Error('range'), { code: 'ERR_DOWNLOAD_RANGE_NOT_SATISFIABLE' });
    });
    const hook = await resumeOnRestart();
    expect(mockReceivedOffsets).toEqual([40, 0]);
    expect(hook.result.current.artifact).toMatchObject({ kind: 'verified', bytes: 100 });
    expect(recordedEvents).toContainEqual(
      expect.objectContaining({
        operation: 'download',
        phase: 'transport',
        state: 'full-download-retry',
        retryCount: 1
      })
    );
  });

  it('drops the discarded byte count before the replacement reports its first progress (MORE-04)', async () => {
    save();
    mockFiles.set(target(), 40);
    const replacement = Promise.withResolvers<null>();
    mockPlans.push(
      async (_uri, progress) => {
        progress({ bytesWritten: 40, totalBytes: 100 });
        throw Object.assign(new Error('range'), { code: 'ERR_DOWNLOAD_RANGE' });
      },
      () => replacement.promise
    );
    const view = await render(<RuntimePanel />);
    try {
      const resume = await view.findByLabelText('继续下载');
      expect(resume.props.accessibilityValue.now).toBe(40);
      await fireEvent.press(resume);
      await waitFor(() => expect(mockReceivedOffsets).toEqual([40, 0]));
      expect(mockFiles.has(target())).toBe(false);
      expect(view.queryByText('40%')).toBeNull();
      const button = view.getByLabelText('暂停下载');
      expect(button.props.accessibilityValue?.now).toBeUndefined();
      expect(button.props.accessibilityValue?.text ?? '').not.toContain('40 B');
    } finally {
      await act(async () => replacement.resolve(null));
    }
  });

  it('ignores callbacks from a replaced native task during the full retry', async () => {
    save();
    mockFiles.set(target(), 40);
    let oldProgress!: (data: DownloadProgress) => void;
    mockPlans.push(async (_uri, progress) => {
      oldProgress = progress;
      throw Object.assign(new Error('range'), { code: 'ERR_DOWNLOAD_RANGE' });
    });
    mockPlans.push(async (uri, progress) => {
      mockFiles.set(uri, 20);
      progress({ bytesWritten: 20, totalBytes: 100 });
      oldProgress({ bytesWritten: 95, totalBytes: 200 });
      throw new Error('offline');
    });
    const hook = await resumeOnRestart();
    expect(hook.result.current.artifact).toMatchObject({ kind: 'partial', totalBytes: 100, downloadedBytes: 20 });
  });

  it('waits for the old writer to stop before a rebuilt runtime recovers the file', async () => {
    const stopped = Promise.withResolvers<void>();
    mockPlans.push(async (uri) => {
      mockFiles.set(uri, 30);
      await stopped.promise;
      mockFiles.set(uri, 40);
      return null;
    });
    mockPause.mockImplementationOnce(async () => {
      await stopped.promise;
    });
    const first = await checkedUpdate();
    const { pending: download } = await actStart(() => first.result.current.startAppUpdateDownload());
    await waitFor(() => expect(mockReceivedOffsets).toEqual([0]));
    await first.unmount();
    const next = await renderHook(() => useAppUpdateRuntime(options));
    expect(next.result.current.phase).toBe('restoring');
    await actResolveAndWait(stopped, () => download);
    await waitFor(() => expect(next.result.current.phase).toBe('idle'));
    expect(next.result.current.artifact).toMatchObject({ kind: 'partial', downloadedBytes: 40 });
    await act(() => next.result.current.resumeAppUpdateDownload());
    expect(mockReceivedOffsets).toEqual([0, 40]);
  });

  it('blocks the transport when proxy preparation fails and preserves the partial file', async () => {
    save();
    mockFiles.set(target(), 40);
    const hook = await readyHook();
    mockNetwork.mockRejectedValueOnce(new Error('代理尚未就绪'));
    await act(() => hook.result.current.resumeAppUpdateDownload());
    expect(mockReceivedOffsets).toEqual([]);
    expect(mockFiles.get(target())).toBe(40);
    expect(hook.result.current.phase).toBe('idle');
    await act(() => hook.result.current.resumeAppUpdateDownload());
    expect(mockReceivedOffsets).toEqual([40]);
  });

  it('does not loop when both the range request and full retry fail', async () => {
    save();
    mockFiles.set(target(), 40);
    for (let i = 0; i < 2; i++)
      mockPlans.push(async () => {
        throw Object.assign(new Error('range'), { code: 'ERR_DOWNLOAD_RANGE_NOT_SATISFIABLE' });
      });
    const hook = await resumeOnRestart();
    expect(mockReceivedOffsets).toEqual([40, 0]);
    expect(mockOpen).not.toHaveBeenCalled();
    expect(hook.result.current.phase).toBe('idle');
  });

  it.each(['ERR_DOWNLOAD_RANGE', 'ERR_DOWNLOAD_RANGE_NOT_SATISFIABLE'])(
    'does not repeat a full request after %s without a range (MORE-04)',
    async (code) => {
      mockPlans.push(async () => {
        throw Object.assign(new Error('unexpected response'), { code });
      });
      const hook = await runDownload();
      expect(mockReceivedOffsets).toEqual([0]);
      expect(mockOpen).not.toHaveBeenCalled();
      expect(hook.result.current.artifact).toMatchObject({ kind: 'partial', downloadedBytes: 0 });
      await act(() => hook.result.current.resumeAppUpdateDownload());
      expect(mockReceivedOffsets).toEqual([0, 0]);
      expect(hook.result.current.artifact?.kind).toBe('verified');
    }
  );

  it.each([true, false])('restarts a digest mismatch only after a real 206 append: %s', async (appendedRange) => {
    mockFiles.set(target(), 89);
    save();
    const inspect = NativeModules.ApkInstallerModule.inspectApk;
    let firstFullArtifact = true;
    NativeModules.ApkInstallerModule.inspectApk = async (uri: string) => {
      const info = await inspect(uri);
      if (!firstFullArtifact) return info;
      firstFullArtifact = false;
      return { ...info, sha256: '0'.repeat(64) };
    };
    mockAppendedRange.push(appendedRange);

    await resumeOnRestart();

    expect(mockReceivedOffsets).toEqual(appendedRange ? [89, 0] : [89]);
    expect(mockFiles.get(target())).toBe(appendedRange ? undefined : 89);
    expect(mockFiles.has(target() + '.replacement')).toBe(false);
    expect(mockOpen).toHaveBeenCalledTimes(appendedRange ? 1 : 0);
  });

  function rejectFirstCompletedDigest() {
    const inspect = jest
      .fn<NonNullable<ApkInstaller['inspectCompletedApk']>>()
      .mockRejectedValueOnce(Object.assign(new Error('APK 文件校验失败。'), { code: 'apk_sha_mismatch' }))
      .mockResolvedValue(update());
    NativeModules.ApkInstallerModule.inspectCompletedApk = inspect;
    return inspect;
  }

  it.each([true, false])(
    'checks the completed transfer digest and retries only a rejected append: %s',
    async (appended) => {
      save();
      mockFiles.set(target(), 40);
      mockAppendedRange.push(appended);
      const inspect = rejectFirstCompletedDigest();
      await resumeOnRestart();
      const expected = [target(), update().sha256];
      expect(inspect.mock.calls).toEqual(
        appended ? [expected, expected] : [[target() + '.replacement', update().sha256]]
      );
      expect(mockReceivedOffsets).toEqual(appended ? [40, 0] : [40]);
      expect(mockFiles.get(target())).toBe(appended ? undefined : 40);
      expect(mockFiles.has(target() + '.replacement')).toBe(false);
      expect(mockOpen).toHaveBeenCalledTimes(appended ? 1 : 0);
    }
  );

  it('verifies an ignored range before removing the original prefix or opening the installer (MORE-04)', async () => {
    save();
    mockFiles.set(target(), 40);
    mockAppendedRange.push(false);
    const checked = jest.fn<NonNullable<ApkInstaller['inspectCompletedApk']>>(async (uri: string) => {
      expect(uri).toBe(target() + '.replacement');
      expect(mockFiles.get(target())).toBe(40);
      expect(mockFiles.get(uri)).toBe(100);
      expect(mockOpen).not.toHaveBeenCalled();
      return update();
    });
    NativeModules.ApkInstallerModule.inspectCompletedApk = checked;
    const hook = await resumeOnRestart();
    expect(checked).toHaveBeenCalledWith(target() + '.replacement', update().sha256);
    expect(hook.result.current.artifact).toMatchObject({ kind: 'verified', bytes: 100 });
    expect([...mockFiles]).toEqual([[target(update(), true), 100]]);
    expect(mockOpen).toHaveBeenCalledWith(target(update(), true));
  });

  it.each([12, 160])(
    'keeps the saved length and resume offset when a %i byte 200 is rejected (MORE-04)',
    async (bytes) => {
      save();
      mockFiles.set(target(), 40);
      mockAppendedRange.push(false);
      mockPlans.push(async (uri, progress) => {
        const file = new File(uri + '.replacement');
        mockFiles.set(file.uri, bytes);
        progress({ bytesWritten: bytes, totalBytes: bytes });
        return file;
      });
      const hook = await resumeOnRestart();
      expect([...mockFiles]).toEqual([[target(), 40]]);
      expect(hook.result.current.artifact).toMatchObject({ kind: 'partial', downloadedBytes: 40, totalBytes: 100 });
      expect(mockOpen).not.toHaveBeenCalled();
      await hook.unmount();
      await resumeOnRestart();
      expect(mockReceivedOffsets).toEqual([40, 40]);
    }
  );

  it.each([12, 100])(
    'recovers a %i byte staged 200 after process death without opening the installer',
    async (bytes) => {
      save();
      mockFiles.set(target(), 40);
      mockFiles.set(target() + '.replacement', bytes);
      const hook = await readyHook();
      expect([...mockFiles]).toEqual(bytes === 100 ? [[target(update(), true), 100]] : [[target(), 40]]);
      expect(hook.result.current.artifact).toMatchObject(
        bytes === 100 ? { kind: 'verified', bytes } : { kind: 'partial', downloadedBytes: 40, totalBytes: 100 }
      );
      expect(mockReceivedOffsets).toEqual([]);
      expect(mockOpen).not.toHaveBeenCalled();
    }
  );

  it('discards a fully transferred invalid APK and retries only on the next user action', async () => {
    mockPlans.push(async (uri) => {
      mockFiles.set(uri, 90);
      return new File(uri);
    });
    const hook = await runDownload();
    expect(mockOpen).not.toHaveBeenCalled();
    expect(mockFiles.has(target())).toBe(false);
    expect(hook.result.current.artifact).toMatchObject({ kind: 'partial', downloadedBytes: 0 });
    await act(() => hook.result.current.resumeAppUpdateDownload());
    expect(mockReceivedOffsets).toEqual([0, 0]);
    expect(hook.result.current.artifact).toMatchObject({ kind: 'verified', bytes: 100 });
  });

  it.each(['directory', 'file', 'metadata'] as const)(
    'keeps an obsolete update usable when %s cleanup fails and retries on the next restore',
    async (stage) => {
      save(update(0));
      const old = target(update(0), true);
      mockFiles.set(old, 100);
      const fail = () => {
        throw new Error('模拟清理暂不可用');
      };
      const cleanup =
        stage === 'directory'
          ? jest.spyOn(Directory.prototype, 'list').mockImplementationOnce(fail)
          : stage === 'file'
            ? jest.spyOn(File.prototype, 'delete').mockImplementationOnce(fail)
            : jest.mocked(AsyncStorage.removeItem).mockRejectedValueOnce(new Error('模拟记录暂时不能删除'));
      try {
        const first = await readyHook();
        expect(first.result.current.restoreFailed).toBe(false);
        expect(first.result.current.artifact).toBeNull();
        expect(mockFiles.has(old)).toBe(stage !== 'metadata');
        expect(mockStore.has('app-update-download')).toBe(true);
        await act(() => first.result.current.checkAppUpdate());
        expect(first.result.current.appUpdateInfo).toMatchObject(update());
        await first.unmount();
        const next = await readyHook();
        expect(next.result.current.restoreFailed).toBe(false);
        expect(mockFiles.has(old)).toBe(false);
        expect(mockStore.has('app-update-download')).toBe(false);
        await next.unmount();
      } finally {
        if (stage !== 'metadata') cleanup.mockRestore();
      }
    }
  );

  it('blocks duplicate actions and downloading the old target during a new check', async () => {
    const hook = await checkedUpdate();
    const check = Promise.withResolvers<AppUpdateInfo | null>();
    mockCheck.mockReturnValueOnce(check.promise);
    let activeCheck!: Promise<void>;
    await act(async () => {
      activeCheck = hook.result.current.checkAppUpdate();
      await hook.result.current.startAppUpdateDownload();
    });
    expect(mockReceivedOffsets).toEqual([]);
    await actResolveAndWait(check, () => activeCheck, update());
    await actAndWait(() =>
      Promise.all([hook.result.current.startAppUpdateDownload(), hook.result.current.startAppUpdateDownload()])
    );
    expect(mockReceivedOffsets).toEqual([0]);
  });

  it('runs the startup check only after local recovery', async () => {
    save();
    mockFiles.set(target(update(), true), 100);
    const recovery = Promise.withResolvers<string | null>();
    jest.mocked(AsyncStorage.getItem).mockReturnValueOnce(recovery.promise);
    const hook = await renderHook(() => useAppUpdateRuntime({ ...options, autoCheck: true }));
    try {
      await waitFor(() => expect(AsyncStorage.getItem).toHaveBeenCalledWith('app-update-download'));
      expect(hook.result.current.phase).toBe('restoring');
      expectNoCalls({ mockNetwork, mockCheck });
    } finally {
      await act(async () => recovery.resolve(mockStore.get('app-update-download')!));
    }
    await waitFor(() => expect(hook.result.current.phase).toBe('idle'));
    expect(mockCheck).toHaveBeenCalledTimes(1);
    expect(hook.result.current.artifact).toMatchObject({ kind: 'verified', bytes: 100 });
  });

  it('reuses a verified package after the installer fails and exposes the retry on screen', async () => {
    mockOpen.mockRejectedValueOnce(new Error('无法打开安装确认'));
    const view = await render(<RuntimePanel />);
    await waitFor(() => expect(view.getByLabelText('检查更新').props.accessibilityState.disabled).toBe(false));
    await fireEvent.press(view.getByLabelText('检查更新'));
    await waitFor(() => expect(view.getByLabelText('下载并安装')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('下载并安装'));
    await waitFor(() => expect(view.getByLabelText('安装').props.accessibilityState.disabled).toBe(false));
    expect(mockFiles.get(target(update(), true))).toBe(100);
    expect(mockNotify).toHaveBeenCalledWith(expect.stringContaining('安装包已保留'));
    await fireEvent.press(view.getByLabelText('安装'));
    await waitFor(() => expect(mockOpen.mock.calls).toEqual([[target(update(), true)], [target(update(), true)]]));
    expect(mockReceivedOffsets).toEqual([0]);
  });

  it('shows verification and installer stages instead of stale downloading progress', async () => {
    const inspected = Promise.withResolvers<AppUpdateInfo>();
    const opened = Promise.withResolvers<boolean>();
    const view = await render(<RuntimePanel />);
    await waitFor(() => expect(view.getByLabelText('检查更新').props.accessibilityState.disabled).toBe(false));
    await fireEvent.press(view.getByLabelText('检查更新'));
    jest.mocked(NativeModules.ApkInstallerModule.inspectApk).mockReturnValueOnce(inspected.promise);
    mockOpen.mockReturnValueOnce(opened.promise);
    const action = view.getByLabelText('下载并安装');
    await fireEvent.press(action);
    await waitFor(() => expect(view.getByRole('button', { name: '正在校验安装包' })).toBeDisabled());
    try {
      expect(view.queryByText(`正在下载 ${update().version}`)).toBeNull();
      expect(view.getByText('正在校验安装包')).toBeTruthy();
      expect(view.getByLabelText('正在校验安装包')).toBe(action);
      expect(within(action).getByText('已下载 100 B')).toBeTruthy();
      expect(within(action).queryByText(/%/)).toBeNull();
      expect(view.getByRole('button', { name: '正在校验安装包' }).props.accessibilityValue.now).toBe(100);
      expect(view.queryByLabelText('暂停下载')).toBeNull();
      expect(view.queryByTestId('more-update-check')).toBeNull();
      await act(async () => inspected.resolve(update()));
      await waitFor(() => expect(view.getByRole('button', { name: '正在打开安装确认' })).toBeDisabled());
      expect(view.getByText('正在打开安装确认')).toBeTruthy();
      expect(view.getByLabelText('正在打开安装确认')).toBe(action);
      expect(view.queryByText(`正在下载 ${update().version}`)).toBeNull();
    } finally {
      await act(async () => {
        inspected.resolve(update());
        opened.resolve(true);
      });
    }
    await waitFor(() => expect(view.getByLabelText('安装').props.accessibilityState.disabled).toBe(false));
    expect(view.getByLabelText('安装')).toBe(action);
    expect(within(action).queryByTestId('more-update-track', { includeHiddenElements: true })).toBeNull();
    expect(view.getByLabelText('安装').props.accessibilityValue?.now).toBe(100);
    expect(mockNotify).toHaveBeenCalledWith('已打开安装确认');
    expect(view.queryByText(/已打开安装确认|本地安装包/)).toBeNull();
    expect(view.queryByText('安装成功')).toBeNull();
  });

  it('keeps local installation beside an explicit action to replace it with the newer version', async () => {
    save();
    mockFiles.set(target(update(), true), 100);
    mockCheck.mockResolvedValue(update(2));
    const view = await render(<RuntimePanel />);
    await waitFor(() => expect(view.getByLabelText('安装').props.accessibilityState.disabled).toBe(false));
    await fireEvent.press(view.getByLabelText('检查更新'));
    expect(view.getByText(`当前版本 ${appConfig.expo.version} → ${update().version}`)).toBeTruthy();
    expect(view.getByText(update(2).version)).toBeTruthy();
    await fireEvent.press(view.getByLabelText('安装'));
    expect(mockReceivedOffsets).toEqual([]);
    expect(mockFiles.has(target(update(), true))).toBe(true);
    await fireEvent.press(view.getByRole('button', { name: `下载 ${update(2).version} 并替换本地包` }));
    await waitFor(() => expect(view.getByRole('button', { name: '安装' })).toBeEnabled());
    expect(view.getByText(`当前版本 ${appConfig.expo.version} → ${update(2).version}`)).toBeTruthy();
    expect(mockFiles.has(target(update(), true))).toBe(false);
    expect(mockReceivedOffsets).toEqual([0]);
  });

  it('shows unknown total bytes and waits for pausing to settle before enabling resume', async () => {
    const stopped = Promise.withResolvers<null>();
    mockPlans.push(async (uri, progress) => {
      mockFiles.set(uri, 40);
      progress({ bytesWritten: 40, totalBytes: -1 });
      return stopped.promise;
    });
    mockPause.mockImplementationOnce(async () => {
      await stopped.promise;
    });
    const view = await render(<RuntimePanel />);
    await waitFor(() => expect(view.getByLabelText('检查更新').props.accessibilityState.disabled).toBe(false));
    await pressLabels(view, '检查更新', '下载并安装');
    await waitFor(() => expect(view.getByRole('button', { name: '暂停下载' })).toBeTruthy());
    try {
      const pause = view.getByRole('button', { name: '暂停下载' });
      expect(pause.props.accessibilityValue).toMatchObject({ text: '已下载 40 B', now: undefined });
      await fireEvent.press(view.getByLabelText('暂停下载'));
      expect(view.getByText('正在暂停')).toBeTruthy();
      expect(view.queryByText('正在暂停下载')).toBeNull();
      const pausing = view.getByRole('button', { name: '正在暂停下载' });
      expect(pausing).toBeDisabled();
      expect(within(pausing).queryByTestId('more-update-sweep', { includeHiddenElements: true })).toBeNull();
      expect(pausing.props.accessibilityValue).toMatchObject({ text: '已下载 40 B', now: undefined });
      expect(view.queryByLabelText('继续下载')).toBeNull();
      expect(view.queryByTestId('more-update-check')).toBeNull();
    } finally {
      await act(async () => stopped.resolve(null));
    }
    await waitFor(() => expect(view.getByLabelText('继续下载').props.accessibilityState.disabled).toBe(false));
    expect(view.queryByText(/下载已暂停|进度已保留/)).toBeNull();
  });

  it.each(['continue', 'restart'] as const)(
    'retains a longer interrupted 206 prefix on %s (MORE-04)',
    async (action) => {
      save(update(), 100);
      mockFiles.set(target(), 40);
      mockPlans.push(async (uri, progress) => {
        mockFiles.set(uri, 120);
        progress({ bytesWritten: 120, totalBytes: 200 });
        throw new Error('interrupted');
      });
      const first = await resumeOnRestart();
      expect(first.result.current.artifact).toMatchObject({ kind: 'partial', downloadedBytes: 120, totalBytes: 200 });
      if (action === 'restart') await first.unmount();
      const next = action === 'restart' ? await readyHook() : first;
      expect(next.result.current.artifact).toMatchObject({ kind: 'partial', downloadedBytes: 120, totalBytes: 200 });
      expect(mockOpen).not.toHaveBeenCalled();
      mockPlans.push(async () => null);
      await act(() => next.result.current.resumeAppUpdateDownload());
      expect(mockReceivedOffsets).toEqual([40, 120]);
      expect(mockFiles.get(target())).toBe(120);
    }
  );

  it.each([90, 120])('resumes %i bytes even when process death left a stale length hint', async (bytes) => {
    save(update(), 90);
    mockFiles.set(target(), bytes);
    const hook = await readyHook();
    expect(hook.result.current.artifact).toMatchObject({ kind: 'partial', downloadedBytes: bytes, totalBytes: null });
    mockPlans.push(async () => null);
    await act(() => hook.result.current.resumeAppUpdateDownload());
    expect(mockReceivedOffsets).toEqual([bytes]);
    expect(mockOpen).not.toHaveBeenCalled();
  });

  it('never resumes a partial file identified as the wrong APK', async () => {
    save(update(), 90);
    mockFiles.set(target(), 90);
    jest.mocked(NativeModules.ApkInstallerModule.inspectApk).mockResolvedValueOnce(update(2));
    const hook = await readyHook();
    expect(hook.result.current.artifact).toMatchObject({ kind: 'partial', downloadedBytes: 0 });
    await act(() => hook.result.current.resumeAppUpdateDownload());
    expect(mockReceivedOffsets).toEqual([0]);
  });
});

import AsyncStorage from '@react-native-async-storage/async-storage';
import { Directory, DownloadTask, File, Paths, type DownloadProgress } from 'expo-file-system';
import { NativeModules } from 'react-native';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import {
  type ApkInstaller,
  type AppUpdateInfo,
  isInvalidApk,
  parseSavedAppUpdate,
  verifyDownloadedApk
} from './appUpdate';

const STORAGE_KEY = 'app-update-download';
const UPDATE_FILE = /^wz-update-\d+-[a-f0-9]{64}\.(apk|part(?:\.replacement)?)$/i;

export type AppUpdateArtifact = { update: AppUpdateInfo } & (
  { kind: 'partial'; totalBytes: number | null; downloadedBytes: number } | { kind: 'verified'; bytes: number }
);

function updateDirectory() {
  return new Directory(Paths.document, 'wz-update');
}

export function appUpdateFile(update: AppUpdateInfo, complete = false) {
  return new File(updateDirectory(), `wz-update-${update.versionCode}-${update.sha256}.${complete ? 'apk' : 'part'}`);
}

// Android DownloadTask stages a full 200 received for a nonzero Range beside the untouched prefix.
export function appUpdateFiles(partial: File, complete: File) {
  return { partial, complete, replacement: new File(partial.uri + '.replacement') };
}

function releaseFiles(update: AppUpdateInfo) {
  return appUpdateFiles(appUpdateFile(update), appUpdateFile(update, true));
}

async function acceptVerifiedFile(
  file: File,
  update: AppUpdateInfo,
  { partial, complete, replacement }: ReturnType<typeof appUpdateFiles>,
  trace?: DiagnosticTrace
): Promise<AppUpdateArtifact> {
  // move() changes the source URI. Keep the named handles stable for cleanup and the next operation.
  if (file.uri !== complete.uri) await new File(file.uri).move(complete);
  try {
    for (const stale of [partial, replacement]) if (stale.exists) stale.delete();
  } catch {
    if (trace) markDiagnosticStage(trace, 'persist', { state: 'cleanup-pending', reason: 'storage_error' });
  }
  return { kind: 'verified', update, bytes: complete.size };
}

export async function verifyAppUpdateFile(
  file: File,
  update: AppUpdateInfo,
  trace?: DiagnosticTrace,
  completedTransfer = false
) {
  if (trace) markDiagnosticStage(trace, 'parse', { state: 'package-verification', versionCode: update.versionCode });
  try {
    await verifyDownloadedApk(
      NativeModules.ApkInstallerModule as ApkInstaller | undefined,
      file.uri,
      update,
      completedTransfer
    );
    if (trace) markDiagnosticStage(trace, 'parse', { state: 'verified' });
  } catch (error) {
    if (trace)
      markDiagnosticStage(trace, 'parse', {
        state: 'failure',
        reason: isInvalidApk(error) ? 'invalid_response' : normalizeDiagnosticReason(error)
      });
    throw error;
  }
}

function pruneUpdateFiles(keep?: AppUpdateInfo) {
  const folder = updateDirectory();
  const keepUris = keep ? [appUpdateFile(keep).uri, appUpdateFile(keep, true).uri] : [];
  if (folder.exists) {
    for (const file of folder.list()) {
      if (file instanceof File && UPDATE_FILE.test(file.name) && !keepUris.includes(file.uri)) file.delete();
    }
  }
  for (const folder of [Paths.cache, Paths.document]) {
    for (const file of folder.list()) {
      if (file instanceof File && (file.name === 'wz-update.apk' || UPDATE_FILE.test(file.name))) file.delete();
    }
  }
}

export async function saveAppUpdateArtifact(artifact: AppUpdateArtifact) {
  await AsyncStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({
      format: 1,
      update: artifact.update,
      totalBytes: artifact.kind === 'verified' ? artifact.bytes : artifact.totalBytes
    })
  );
}

export function measureAppUpdatePrefix(
  artifact: AppUpdateArtifact,
  partial: File,
  observedTotal?: number | null
): Extract<AppUpdateArtifact, { kind: 'partial' }> {
  const downloadedBytes = partial.exists ? partial.size : 0;
  const previous = artifact.kind === 'verified' ? artifact.bytes : artifact.totalBytes;
  // Only the original destination growing proves that this progress belongs to it, not a staged 200.
  const total =
    artifact.kind === 'partial' && downloadedBytes > artifact.downloadedBytes ? (observedTotal ?? previous) : previous;
  return {
    kind: 'partial',
    update: artifact.update,
    downloadedBytes,
    totalBytes: total !== null && total > downloadedBytes ? total : null
  };
}

export async function inspectAppUpdateArtifact(
  artifact: AppUpdateArtifact,
  trace?: DiagnosticTrace,
  files = releaseFiles(artifact.update)
): Promise<AppUpdateArtifact> {
  const { partial, complete, replacement } = files;
  for (const file of [complete, replacement, partial]) {
    if (!file.exists) continue;
    try {
      await verifyAppUpdateFile(file, artifact.update, trace, file === replacement);
      return await acceptVerifiedFile(file, artifact.update, files, trace);
    } catch (error) {
      if (!isInvalidApk(error)) throw error;
      // A prior response's length cannot prove completion. Only an unparseable prefix is resumable.
      if (file === partial && error && typeof error === 'object' && 'code' in error && error.code === 'apk_invalid')
        continue;
      if (file.exists) file.delete();
    }
  }
  return measureAppUpdatePrefix(artifact, partial);
}

export async function restoreAppUpdateArtifact(): Promise<AppUpdateArtifact | null> {
  const trace = beginDiagnosticTrace('update', 'restore');
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    if (!raw) {
      finishDiagnosticTrace(trace, 'noop', { state: 'missing' });
      return null;
    }
    let artifact: AppUpdateArtifact;
    try {
      const saved: unknown = JSON.parse(raw);
      if (
        !saved ||
        typeof saved !== 'object' ||
        !('format' in saved) ||
        saved.format !== 1 ||
        !('update' in saved) ||
        !('totalBytes' in saved)
      )
        throw new Error('更新记录格式不正确。');
      const update = parseSavedAppUpdate(saved.update);
      const totalBytes = saved.totalBytes;
      if (
        totalBytes !== null &&
        (typeof totalBytes !== 'number' || !Number.isSafeInteger(totalBytes) || totalBytes <= 0)
      ) {
        throw new Error('更新记录大小不正确。');
      }
      artifact = { kind: 'partial', update, totalBytes, downloadedBytes: 0 };
    } catch {
      markDiagnosticStage(trace, 'parse', { state: 'invalid', reason: 'invalid_response' });
      try {
        pruneUpdateFiles();
        await AsyncStorage.removeItem(STORAGE_KEY);
      } catch {
        // Keep the obsolete record so the next restore can retry its cleanup.
        finishDiagnosticTrace(trace, 'partial', { state: 'cleanup-pending', reason: 'storage_error' });
        return null;
      }
      finishDiagnosticTrace(trace, 'partial', { state: 'cleared', reason: 'invalid_response' });
      return null;
    }
    const restored = await inspectAppUpdateArtifact(artifact, trace);
    finishDiagnosticTrace(trace, 'success', {
      state: restored.kind === 'verified' ? 'verified' : 'restored',
      versionCode: restored.update.versionCode,
      downloadedBytes: restored.kind === 'verified' ? restored.bytes : restored.downloadedBytes
    });
    return restored;
  } catch (error) {
    finishDiagnosticTrace(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
    throw error;
  }
}

export async function prepareAppUpdateArtifact(
  update: AppUpdateInfo,
  trace?: DiagnosticTrace
): Promise<AppUpdateArtifact> {
  const trusted = parseSavedAppUpdate(update);
  const folder = updateDirectory();
  folder.create({ idempotent: true, intermediates: true });
  const complete = appUpdateFile(trusted, true);
  if (!complete.exists) {
    for (const folder of [Paths.cache, Paths.document]) {
      const legacy = new File(folder, complete.name);
      if (!legacy.exists) continue;
      try {
        await verifyAppUpdateFile(legacy, trusted, trace);
        await legacy.move(complete);
        break;
      } catch (error) {
        if (!isInvalidApk(error)) throw error;
      }
    }
  }
  const artifact = await inspectAppUpdateArtifact(
    { kind: 'partial', update: trusted, totalBytes: null, downloadedBytes: 0 },
    trace
  );
  // Keep the previous target usable until the replacement is ready and its identity is durable.
  if (trace) markDiagnosticStage(trace, 'persist', { state: 'started', versionCode: trusted.versionCode });
  await saveAppUpdateArtifact(artifact);
  if (trace) markDiagnosticStage(trace, 'persist', { state: 'persisted' });
  try {
    pruneUpdateFiles(trusted);
  } catch {
    if (trace) markDiagnosticStage(trace, 'persist', { state: 'cleanup-pending', reason: 'storage_error' });
  }
  return artifact;
}

export async function finishAppUpdateDownload(
  artifact: AppUpdateArtifact,
  file: File,
  trace?: DiagnosticTrace,
  files = releaseFiles(artifact.update)
): Promise<AppUpdateArtifact> {
  const { partial, replacement } = files;
  if (file.uri !== partial.uri && file.uri !== replacement.uri) throw new Error('下载文件路径不符。');
  try {
    await verifyAppUpdateFile(file, artifact.update, trace, true);
    return await acceptVerifiedFile(file, artifact.update, files, trace);
  } catch (error) {
    if (replacement.exists) replacement.delete();
    if (file.uri === partial.uri && isInvalidApk(error) && partial.exists) partial.delete();
    throw error;
  }
}

export function createAppUpdateDownload(
  artifact: AppUpdateArtifact,
  onProgress: (progress: DownloadProgress) => void,
  file = appUpdateFile(artifact.update)
) {
  const offset = file.exists ? file.size : 0;
  const options = { headers: { 'Accept-Encoding': 'identity' }, onProgress };
  // Android resumes by byte offset; revalidate the native contract when upgrading Expo.
  const task =
    offset > 0
      ? DownloadTask.fromSavable(
          { url: artifact.update.apkUrl, fileUri: file.uri, isDirectory: false, resumeData: String(offset) },
          options
        )
      : File.createDownloadTask(artifact.update.apkUrl, file, options);
  return { task, offset };
}

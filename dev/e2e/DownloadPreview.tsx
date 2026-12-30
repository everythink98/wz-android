import { useEffect, useState } from 'react';
import { ScrollView, StatusBar, Text, View } from 'react-native';
import type { DownloadProgress } from 'expo-file-system';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { MoreUpdatePanel, type MoreUpdateCapabilities } from '@/features/more/components/MoreUpdatePanel';
import { createMoreScreenStyles } from '@/features/more/styles';
import { formatAppUpdateDownloadProgress, type AppUpdateInfo } from '@/platform/update/appUpdate';
import { createAppUpdateProgress } from '@/platform/update/appUpdateOperation';
import { AppButton } from '@/ui/controls/ButtonControls';
import { wrappedRow } from '@/ui/theme/layout';
import { ReaderStyleProvider, useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createTheme, resolveReaderStyleSettings } from '@/ui/theme/tokens';

const update: AppUpdateInfo = {
  version: '1.4.0',
  versionName: '1.4.0',
  versionCode: 140,
  apkUrl: 'https://updates.visual.invalid/app.apk',
  packageName: 'visual.invalid',
  sha256: '0'.repeat(64),
  signerSha256: '1'.repeat(64),
  notes: ''
};
const newer = { ...update, version: '1.4.1', versionName: '1.4.1', versionCode: 141, sha256: '2'.repeat(64) };
const size = 80_000_000;
const initial = { bytesWritten: 34_000_000, totalBytes: size };
const complete = { bytesWritten: size, totalBytes: size };
const controls = wrappedRow(8);

function sample(
  phase: MoreUpdateCapabilities['phase'],
  transfer: DownloadProgress = initial,
  target = update,
  info = target,
  message = ''
) {
  const format = ({ bytesWritten, totalBytes }: DownloadProgress) =>
    formatAppUpdateDownloadProgress(target.version, bytesWritten, totalBytes);
  const snapshot = format(transfer);
  const { downloadedBytes, totalBytes } = snapshot;
  const progress = createAppUpdateProgress(phase === 'idle' ? null : snapshot);
  return {
    runtime: {
      phase,
      progress,
      restoreFailed: false,
      artifact:
        phase === 'installing'
          ? { kind: 'verified' as const, update: target, bytes: size }
          : { kind: 'partial' as const, update: target, downloadedBytes, totalBytes },
      info,
      message
    },
    current: () => ({ ...transfer, bytesWritten: progress.getSnapshot()?.downloadedBytes ?? downloadedBytes }),
    onProgress: (data: DownloadProgress) => progress.set(format(data))
  };
}

function Panel({ toggleTheme }: { toggleTheme: () => void }) {
  const { styles, theme } = useReaderThemeStyles(createMoreScreenStyles);
  const [preview, show] = useState(() => sample('downloading'));
  const { runtime, current, onProgress } = preview;
  const { info, artifact } = runtime;
  useEffect(() => {
    if (runtime.phase === 'pausing') {
      const timer = setTimeout(() => show(sample('idle', current(), runtime.artifact.update, runtime.info)), 900);
      return () => clearTimeout(timer);
    }
    if (runtime.phase !== 'downloading' || current().bytesWritten >= size) return;
    const timer = setInterval(() => {
      const { bytesWritten, totalBytes } = current();
      const next = Math.min(size, bytesWritten + size / 100);
      onProgress({ bytesWritten: next, totalBytes });
      if (next === size) clearInterval(timer);
    }, 500);
    return () => clearInterval(timer);
  }, [runtime, current, onProgress]);

  const check = () => show(sample('idle', current(), update, newer));
  const install = () => show(sample('installing', complete, artifact.update));
  return (
    <ScrollView testID="download-preview" style={styles.content} contentContainerStyle={styles.moreContentInner}>
      <StatusBar barStyle={theme.dark ? 'light-content' : 'dark-content'} />
      <View style={[styles.stack, theme.dark && { maxWidth: 288, alignSelf: 'center' }]}>
        <MoreUpdatePanel
          runtime={{
            ...runtime,
            check,
            install,
            start: () => show(sample('downloading', { bytesWritten: 0, totalBytes: size }, info)),
            pause: () => show(sample('pausing', current(), artifact.update, info)),
            resume: () => show(sample('downloading', current(), artifact.update, info)),
            openReleaseNoteLink: () => undefined
          }}
        />
        <Text style={styles.meta}>离线预览，仅模拟进度和安装状态。</Text>
        <View style={controls}>
          {[0, 99, 100].map((percent) => (
            <AppButton
              compact
              key={percent}
              label={percent ? percent + '%' : '从零开始'}
              onPress={() => show(sample('downloading', { bytesWritten: size * (percent / 100), totalBytes: size }))}
            />
          ))}
          <AppButton
            compact
            label="未知大小"
            onPress={() => show(sample('downloading', { ...initial, totalBytes: -1 }))}
          />
          <AppButton compact label="校验" onPress={() => show(sample('verifying', complete, artifact.update))} />
          <AppButton compact label="安装确认" onPress={install} />
          <AppButton
            compact
            label="模拟失败"
            onPress={() => show(sample('idle', current(), artifact.update, info, '网络已断开，进度已保留，可继续下载'))}
          />
          <AppButton compact label="发现新版" onPress={check} />
          <AppButton compact label={theme.dark ? '浅色常规' : '深色大字'} onPress={toggleTheme} />
        </View>
      </View>
    </ScrollView>
  );
}

export function DownloadPreview() {
  const [dark, setDark] = useState(false);
  const settings = resolveReaderStyleSettings({
    ...createEmptyReaderData().settings,
    theme: dark ? 'dark' : 'light',
    fontScale: dark ? 1.4 : 1,
    uiFontScale: dark ? 1.4 : 1
  });
  return (
    <ReaderStyleProvider value={{ settings, theme: createTheme(settings) }}>
      <Panel toggleTheme={() => setDark((value) => !value)} />
    </ReaderStyleProvider>
  );
}

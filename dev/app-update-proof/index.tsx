import 'expo-dev-client';
import { registerRootComponent } from 'expo';
import { Directory, type DownloadTask, File, Paths } from 'expo-file-system';
import { useEffect, useRef, useState } from 'react';
import { Button, NativeModules, ScrollView, Text, View } from 'react-native';
import { applyNetworkProxy } from '@/platform/network/networkProxy';
import {
  type ApkInstaller,
  type AppUpdateInfo,
  openApkInstaller,
  verifyDownloadedApk
} from '@/platform/update/appUpdate';
import {
  type AppUpdateArtifact,
  appUpdateFiles,
  createAppUpdateDownload,
  finishAppUpdateDownload,
  inspectAppUpdateArtifact
} from '@/platform/update/appUpdateDownload';

// Separate Metro entry. No production imports this file, and no production URL/signer policy is changed.
// Only this fixture directory is written; proxy changes are in-memory and normal bootstrap restores the saved profile.
const folder = new Directory(Paths.document, 'wz-update-proof');
const files = appUpdateFiles(new File(folder, 'fixture.part'), new File(folder, 'fixture.apk'));
const { partial, complete, replacement } = files;
const metadata = new File(folder, 'fixture.json');
const installer = NativeModules.ApkInstallerModule as ApkInstaller | undefined;
type Fixture = AppUpdateInfo & { size: number };

function proofArtifact(update: Fixture): AppUpdateArtifact {
  return { kind: 'partial', update, totalBytes: update.size, downloadedBytes: partial.exists ? partial.size : 0 };
}

function UpdateDownloadProof() {
  const [fixture, setFixture] = useState<Fixture | null>(null);
  const [message, setMessage] = useState('恢复测试文件');
  const [bytes, setBytes] = useState(0);
  const [phase, setPhase] = useState<'idle' | 'busy' | 'transferring' | 'pausing'>('idle');
  const busy = phase !== 'idle';
  const task = useRef<DownloadTask | null>(null);
  const running = useRef(false);

  useEffect(() => {
    void run(async () => {
      folder.create({ intermediates: true, idempotent: true });
      if (metadata.exists) {
        const saved: Fixture = JSON.parse(metadata.textSync());
        await inspectAppUpdateArtifact(proofArtifact(saved), undefined, files);
        setFixture(saved);
      } else if (replacement.exists) replacement.delete();
      setMessage('测试文件已恢复；先启用测试代理再传输，已有完整包可离线安装');
    });
  }, []);

  async function run(action: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setPhase('busy');
    const failures: unknown[] = [];
    try {
      try {
        await action();
      } catch (error) {
        failures.push(error);
      }
      try {
        setBytes(complete.exists ? complete.size : partial.exists ? partial.size : 0);
      } catch (error) {
        failures.push(error);
      }
    } finally {
      running.current = false;
      setPhase('idle');
    }
    if (failures.length)
      setMessage(
        failures
          .map((error) => {
            const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'ERROR';
            return `测试操作失败：${code} ${error instanceof Error ? error.message : failures.length > 1 ? String(error) : ''}`;
          })
          .join('\n')
      );
  }

  async function loadFixture() {
    const response = await fetch('http://127.0.0.1:39081/manifest');
    if (!response.ok) throw new Error('Fixture service unavailable');
    const value: Fixture = await response.json();
    if (fixture && fixture.sha256 !== value.sha256 && (partial.exists || complete.exists))
      throw new Error('Clear the old proof files before changing fixture');
    await metadata.write(JSON.stringify(value));
    setFixture(value);
    setMessage(`测试 APK ${value.version} / ${value.size} 字节`);
  }

  async function transfer(route: string) {
    if (!fixture || complete.exists) return;
    const url = `http://update-proof.invalid/${route}`;
    const artifact = proofArtifact({ ...fixture, apkUrl: url });
    const { task: active, offset } = createAppUpdateDownload(
      artifact,
      (progress) => setBytes(progress.bytesWritten),
      partial
    );
    task.current = active;
    setPhase('transferring');
    setMessage(`请求偏移 ${offset}`);
    let result;
    try {
      result = await (offset > 0 ? active.resumeAsync() : active.downloadAsync());
    } finally {
      task.current = null;
      setPhase('busy');
      active.release();
    }
    if (!result) {
      setMessage(`已暂停，磁盘偏移 ${partial.size}`);
      return;
    }
    await finishAppUpdateDownload(artifact, result, undefined, files);
    setMessage(`SHA-256 校验通过 ${fixture.sha256}`);
  }

  async function pause() {
    const active = task.current;
    if (!active || phase !== 'transferring') return;
    setPhase('pausing');
    try {
      await active.pauseAsync();
    } catch (error) {
      if (task.current !== active) return;
      setMessage(`暂停失败：${error instanceof Error ? error.message : String(error)}`);
      setPhase('transferring');
    }
  }

  return (
    <ScrollView contentContainerStyle={{ padding: 24, paddingTop: 50, gap: 12 }}>
      <Text accessibilityRole="header">MORE-04 Android 下载证据</Text>
      <Text selectable>{message}</Text>
      <Text testID="update-proof-bytes">磁盘/传输字节：{bytes}</Text>
      <Button title="载入测试 APK" disabled={busy} onPress={() => void run(loadFixture)} />
      <Button
        title="启用测试代理"
        disabled={busy}
        onPress={() =>
          void run(async () => {
            await applyNetworkProxy({
              id: 'update-proof',
              name: 'Update proof',
              protocol: 'http',
              host: '10.0.2.2',
              port: 39081
            });
            setMessage('已启用本机测试代理；公网下载只会到达受控服务');
          })
        }
      />
      <Button
        title="阻断测试代理"
        disabled={busy}
        onPress={() =>
          void run(async () => {
            await applyNetworkProxy({
              id: 'update-proof-blocked',
              name: 'Update proof blocked',
              protocol: 'http',
              host: '10.0.2.2',
              port: 1
            });
            setMessage('测试代理已阻断；下一次下载必须失败且服务端零新增传输');
          })
        }
      />
      {['apk', '200', '416', 'wrong-range', 'disconnect'].map((route) => (
        <View key={route}>
          <Button
            title={`下载/续传 ${route}`}
            disabled={busy || !fixture || complete.exists}
            onPress={() => void run(() => transfer(route))}
          />
        </View>
      ))}
      <Button title="暂停" disabled={phase !== 'transferring'} onPress={() => void pause()} />
      <Button
        title="校验并打开安装确认"
        disabled={busy || !fixture || !complete.exists}
        onPress={() =>
          void run(async () => {
            await verifyDownloadedApk(installer, complete.uri, fixture!);
            await openApkInstaller(installer, complete.uri);
            setMessage('已打开安装确认；返回或取消后文件保持完整');
          })
        }
      />
      <Button
        title="清理本测试文件"
        disabled={busy}
        onPress={() =>
          void run(async () => {
            for (const file of [partial, replacement, complete, metadata]) if (file.exists) file.delete();
            setFixture(null);
            setMessage('仅清理 wz-update-proof 测试文件');
          })
        }
      />
    </ScrollView>
  );
}

registerRootComponent(UpdateDownloadProof);

// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { apkDigest, androidInputs, checkAndroidArtifact, finishAndroidBuild } from '../../scripts/android-artifact.mjs';
import { writeAndroidStartupFixture } from './androidStartupFixture.mjs';
import { temporaryDirectory } from './temporaryDirectory';

async function runVisualFixture(installation?: { uid: string; firstInstallTime: string }, reinstalled = false) {
  const directory = temporaryDirectory('visual-apk-');
  const apk = path.join(directory, 'gallery.apk');
  const entry = 'dev/e2e/index.tsx';
  writeFileSync(apk, 'checked gallery');
  writeAndroidStartupFixture(directory);
  finishAndroidBuild(directory, apk, androidInputs(directory, entry, 'proof'), 'fixture', 'proof', {});
  const commands: string[] = [];
  const adb = (...args: string[]) => {
    commands.push(args.join(' '));
    switch (args.at(-1)) {
      case 'name':
        return 'WZ_Pixel_API_35';
      case 'ro.build.version.sdk':
        return '35';
      case 'com.wz.reader':
      case 'com.wz.reader.e2e':
        if (args[2] === 'path') return 'package:/data/app/' + args.at(-1) + '/base.apk';
        return (
          'appId=' +
          (args.at(-1) === 'com.wz.reader' ? '10122' : '10123') +
          '\nfirstInstallTime=2026-01-03 00:00:00\nUser 0: installed=true'
        );
      case '/data/app/com.wz.reader/base.apk':
      case '/data/app/com.wz.reader.e2e/base.apk':
        return apkDigest(apk);
      case 'size':
        return 'Physical size: 1080x2400';
      case 'density':
        return 'Physical density: 420';
      case 'font_scale':
        return '1';
      case 'persist.sys.locale':
        return 'en-US';
      default:
        return 'fixture';
    }
  };
  const capture = vi.fn();
  vi.resetModules();
  vi.doMock('node:fs', async (original) => {
    const fs = await original<typeof import('node:fs')>();
    return {
      ...fs,
      mkdtempSync: (prefix: string) => (path.basename(prefix) === 'capture-' ? directory : fs.mkdtempSync(prefix))
    };
  });
  vi.doMock('../../scripts/android-artifact.mjs', async (original) => ({
    ...(await original<typeof import('../../scripts/android-artifact.mjs')>()),
    checkAndroidArtifact: (_root: string, file: string, options: { entry: string }) =>
      checkAndroidArtifact(directory, file, options)
  }));
  vi.doMock('../../scripts/agent-device-runtime.mjs', () => ({
    assertAgentDeviceVersion: () => 'fixture',
    withAndroidGestures: capture,
    runAgentDevice: capture
  }));
  vi.doMock('node:child_process', async (original) => ({
    ...(await original<typeof import('node:child_process')>()),
    execFileSync: (command: string, args: string[]) => {
      if (command !== 'adb') throw Error('Unexpected device command');
      if (!installation) writeFileSync(apk, 'different gallery with the same signer');
      return adb(...args.slice(2));
    }
  }));
  vi.doMock('../../scripts/offline-device.mjs', async (original) => {
    const impl = await original<typeof import('../../scripts/offline-device.mjs')>();
    return {
      ...impl,
      offlineDevice: (serial: string) => {
        const device = impl.offlineDevice(serial);
        return installation ? { ...device, prepare: () => ({ ...installation, apkSha256: apkDigest(apk) }) } : device;
      },
      replayOffline: reinstalled ? impl.replayOffline : capture.mockResolvedValue([{ name: 'fixture.png' }])
    };
  });
  try {
    const { runVisualDevice } = await import('../../scripts/run-visual-device.mjs');
    const proof = runVisualDevice(['--serial', 'emulator-5554', '--capture-baseline', '--apk', apk]);
    const completed = installation && !reinstalled;
    if (completed) await proof;
    else await expect(proof).rejects.toThrow(/Visual suite failed/);
    const report = JSON.parse(readFileSync(path.join(directory, completed ? 'candidate.json' : 'result.json'), 'utf8'));
    return { commands, capture, report };
  } finally {
    vi.doUnmock('node:fs');
    vi.doUnmock('../../scripts/android-artifact.mjs');
    vi.doUnmock('../../scripts/agent-device-runtime.mjs');
    vi.doUnmock('../../scripts/offline-device.mjs');
    vi.doUnmock('node:child_process');
    vi.resetModules();
  }
}

it('refuses a same-path visual APK replacement before install, capture or a successful report', async () => {
  const { commands, capture, report } = await runVisualFixture();
  expect(commands.some((command) => command.startsWith('install ') || command.startsWith('shell am '))).toBe(false);
  expect(capture).not.toHaveBeenCalled();
  expect(report).toMatchObject({ status: 'FAIL', passed: false, error: expect.stringMatching(/APK 已变化/) });
});

it('stops before the first gesture if the same APK was reinstalled after installation checks', async () => {
  const { capture, report } = await runVisualFixture({ uid: '10123', firstInstallTime: '2026-01-01 00:00:00' }, true);
  expect(capture).not.toHaveBeenCalled();
  expect(report).toMatchObject({ status: 'FAIL', error: expect.stringMatching(/Installation identity changed/) });
});

it('changes visual run evidence on reinstall without changing the pixel comparison environment', async () => {
  const { report: first } = await runVisualFixture({ uid: '10123', firstInstallTime: '2026-01-01 00:00:00' });
  const { report: next } = await runVisualFixture({ uid: '10123', firstInstallTime: '2026-01-02 00:00:00' });
  expect(next.inputs.environment).toEqual(first.inputs.environment);
  expect(next.inputs.installation).not.toEqual(first.inputs.installation);
});

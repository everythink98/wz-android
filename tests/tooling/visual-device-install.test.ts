// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { androidInputs, checkAndroidArtifact, finishAndroidBuild } from '../../scripts/android-artifact.mjs';
import { writeAndroidStartupFixture } from './androidStartupFixture.mjs';
import { temporaryDirectory } from './temporaryDirectory';

async function runVisualFixture(installation?: { uid: string; firstInstallTime: string }) {
  const directory = temporaryDirectory('visual-apk-');
  const apk = path.join(directory, 'gallery.apk');
  const entry = 'dev/visual-gallery/index.ts';
  writeFileSync(apk, 'checked gallery');
  writeAndroidStartupFixture(directory);
  finishAndroidBuild(directory, apk, androidInputs(directory, entry, 'proof'), 'fixture', 'proof', {});
  const commands: string[] = [];
  const adb = (...args: string[]) => {
    commands.push(args.join(' '));
    switch (args.at(-1)) {
      case 'ro.build.version.sdk':
        return '35';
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
    runAgentDevice: capture
  }));
  vi.doMock('../../scripts/review-proof-checkpoint.mjs', () => ({
    proofDeviceForSerial: () => {
      if (!installation) writeFileSync(apk, 'different gallery with the same signer');
      return { adb, package: 'com.wz.reader.probe', avd: 'fixture', identity: () => installation ?? {} };
    },
    withProofCheckpoint: async ({ prepare, run }: { prepare: () => unknown; run: () => unknown }) => {
      if (installation) return { result: { frames: [{ name: 'fixture.png' }] }, checkpoint: { phase: 'restored' } };
      await prepare();
      return run();
    }
  }));
  try {
    const { runVisualDevice } = await import('../../scripts/run-visual-device.mjs');
    const proof = runVisualDevice(['--serial', 'fixture', '--capture-baseline', '--apk', apk]);
    if (installation) await proof;
    else await expect(proof).rejects.toThrow(/Visual suite failed/);
    const report = JSON.parse(
      readFileSync(path.join(directory, installation ? 'candidate.json' : 'result.json'), 'utf8')
    );
    return { commands, capture, report };
  } finally {
    vi.doUnmock('node:fs');
    vi.doUnmock('../../scripts/android-artifact.mjs');
    vi.doUnmock('../../scripts/agent-device-runtime.mjs');
    vi.doUnmock('../../scripts/review-proof-checkpoint.mjs');
    vi.resetModules();
  }
}

it('refuses a same-path visual APK replacement before install, capture or a successful report', async () => {
  const { commands, capture, report } = await runVisualFixture();
  expect(commands.some((command) => command.startsWith('install ') || command.startsWith('shell am '))).toBe(false);
  expect(capture).not.toHaveBeenCalled();
  expect(report).toMatchObject({ status: 'FAIL', passed: false, error: expect.stringMatching(/APK 已变化/) });
});

it('changes visual run evidence on reinstall without changing the pixel comparison environment', async () => {
  const { report: first } = await runVisualFixture({ uid: '10123', firstInstallTime: '2026-01-01 00:00:00' });
  const { report: next } = await runVisualFixture({ uid: '10123', firstInstallTime: '2026-01-02 00:00:00' });
  expect(next.inputs.environment).toEqual(first.inputs.environment);
  expect(next.inputs.installation).not.toEqual(first.inputs.installation);
});

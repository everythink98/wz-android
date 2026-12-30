import { describe, expect, it, vi } from 'vitest';
import {
  CURRENT_ANDROID_PACKAGE,
  checkGithubAppUpdate,
  getAppUpdateFromRelease,
  getReleaseManifestUrlFromRelease,
  verifyDownloadedApk,
  openApkInstaller,
  parseSavedAppUpdate
} from './appUpdate';
import appConfig from '../../../app.json';

const apkName = 'app-arm64-v8a-release.apk';
const manifestName = 'release-manifest.json';
const apkSha256 = 'a'.repeat(64);
const signerSha256 = appConfig.expo.extra.releaseSignerSha256;
const [major, minor, patch] = appConfig.expo.version.split('.').map(Number);
const newerVersion = `${major}.${minor}.${patch + 1}`;
const newerTag = `v${newerVersion}`;
const newerVersionCode = appConfig.expo.android.versionCode + 1;

function releaseAssetUrl(tagName: string, assetName: string) {
  return `https://github.com/everythink98/wz-android/releases/download/${tagName}/${assetName}`;
}

function releaseApkUrl(tagName: string) {
  return releaseAssetUrl(tagName, apkName);
}

function releaseManifestUrl(tagName: string) {
  return releaseAssetUrl(tagName, manifestName);
}

function release(
  tagName: string,
  assets = [
    { name: apkName, browser_download_url: releaseApkUrl(tagName) },
    { name: manifestName, browser_download_url: releaseManifestUrl(tagName) }
  ]
) {
  return {
    tag_name: tagName,
    body: '修复问题',
    assets
  };
}

function manifest(versionName = newerVersion) {
  return {
    apkName,
    sha256: apkSha256,
    packageName: CURRENT_ANDROID_PACKAGE,
    versionName,
    versionCode: newerVersionCode,
    signerSha256
  };
}

describe('app update release parsing', () => {
  it('restores only trusted update metadata newer than this installation', () => {
    const info = getAppUpdateFromRelease('1.3.6', release(newerTag), manifest())!;
    expect(parseSavedAppUpdate(info)).toEqual(info);
    for (const fields of [
      { apkUrl: 'https://untrusted.invalid/app.apk' },
      { signerSha256: 'f'.repeat(64) },
      { versionCode: appConfig.expo.android.versionCode },
      { sha256: '../escape' },
      { version: 'bad' }
    ]) {
      expect(() => parseSavedAppUpdate({ ...info, ...fields })).toThrow();
    }
  });

  it('uses the Android versionCode range for new releases and saved download targets', () => {
    const valid = { ...manifest(), versionCode: 2_147_483_647 };
    const target = getAppUpdateFromRelease('1.3.6', release(newerTag), valid)!;
    expect(parseSavedAppUpdate(target).versionCode).toBe(2_147_483_647);
    const overflow = 2_147_483_648;
    expect(() => getAppUpdateFromRelease('1.3.6', release(newerTag), { ...valid, versionCode: overflow })).toThrow(
      'Release manifest 内容不可信。'
    );
    expect(() => parseSavedAppUpdate({ ...target, versionCode: overflow })).toThrow('Release manifest 内容不可信。');
  });

  it.each([
    [apkName, `http://github.com/everythink98/wz-android/releases/download/${newerTag}/app-arm64-v8a-release.apk`],
    [manifestName, `https://github.com/other/wz-android/releases/download/${newerTag}/release-manifest.json`],
    [apkName, `https://github.com/everythink98/wz-android/releases/download/${newerTag}/app-release.apk`]
  ] as const)('rejects an untrusted %s URL %s', (name, url) => {
    const candidate = release(newerTag);
    candidate.assets.find((asset) => asset.name === name)!.browser_download_url = url;
    const check = () =>
      name === manifestName
        ? getReleaseManifestUrlFromRelease('1.3.6', candidate)
        : getAppUpdateFromRelease('1.3.6', candidate, manifest());
    expect(check).toThrow('GitHub Release 下载地址不可信。');
  });

  it.each([
    { packageName: 'evil.package' },
    { versionName: '1.3.23' },
    { signerSha256: 'not-a-sha' },
    { signerSha256: 'b'.repeat(64) }
  ])('rejects an untrusted release manifest field %j', (fields) => {
    expect(() => getAppUpdateFromRelease('1.3.6', release(newerTag), { ...manifest(), ...fields })).toThrow(
      'Release manifest 内容不可信。'
    );
  });

  it.each(['v01.3.7', 'v9007199254740993.0.0'])(
    'rejects a non-canonical release tag before requesting its manifest: %s',
    (tag) => {
      expect(() => getReleaseManifestUrlFromRelease('1.3.6', release(tag))).toThrow('GitHub Release 版本格式不正确。');
    }
  );

  it('loads the latest GitHub release with the pinned API version', async () => {
    const latest = 'https://api.github.com/repos/everythink98/wz-android/releases/latest';
    const fetcher = vi.fn(async (url: string) => {
      if (url === latest) return Response.json(release(newerTag));
      if (url === releaseManifestUrl(newerTag)) return Response.json(manifest());
      throw new Error('Unexpected release URL');
    });

    expect(await checkGithubAppUpdate(fetcher, '1.3.6')).toMatchObject({
      version: newerVersion,
      apkUrl: releaseApkUrl(newerTag),
      sha256: apkSha256
    });
    expect(fetcher).toHaveBeenCalledWith(
      latest,
      expect.objectContaining({
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28'
        },
        signal: expect.any(AbortSignal)
      })
    );
    expect(fetcher).toHaveBeenCalledWith(
      releaseManifestUrl(newerTag),
      expect.objectContaining({
        headers: {
          Accept: 'application/json'
        },
        signal: expect.any(AbortSignal)
      })
    );
  });

  it('does not install a downloaded APK when inspection does not match the manifest', async () => {
    const installer = {
      inspectApk: vi.fn(async () => ({
        ...manifest(),
        sha256: 'c'.repeat(64)
      })),
      installApk: vi.fn()
    };
    const update = getAppUpdateFromRelease('1.3.6', release(newerTag), manifest());

    await expect(verifyDownloadedApk(installer, 'file:///cache/wz.apk', update!)).rejects.toThrow('APK 文件校验失败');

    expect(installer.installApk).not.toHaveBeenCalled();
  });

  it('checks the downloaded file without starting installation until explicitly requested', async () => {
    const installer = {
      inspectApk: vi.fn(async () => ({ ...manifest(), versionCode: String(newerVersionCode) })),
      installApk: vi.fn(async () => true)
    };
    const update = getAppUpdateFromRelease('1.3.6', release(newerTag), manifest());

    await verifyDownloadedApk(installer, 'file:///cache/wz.apk', update!);
    expect(installer.inspectApk).toHaveBeenCalledExactlyOnceWith('file:///cache/wz.apk');
    expect(installer.installApk).not.toHaveBeenCalled();

    await expect(openApkInstaller(installer, 'file:///cache/wz.apk')).resolves.toBe(true);
    expect(installer.installApk).toHaveBeenCalledExactlyOnceWith('file:///cache/wz.apk');
  });

  it('rejects when Android does not open the install confirmation', async () => {
    const installer = { installApk: async () => false };
    await expect(openApkInstaller(installer, 'file:///cache/wz.apk')).rejects.toThrow('无法打开安装确认');
  });
});

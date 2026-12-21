import { describe, expect, it, vi } from 'vitest';
import {
  CURRENT_ANDROID_PACKAGE,
  GITHUB_LATEST_RELEASE_URL,
  UPDATE_APK_NAME,
  UPDATE_MANIFEST_NAME,
  checkGithubAppUpdate,
  compareAppVersions,
  getAppUpdateFromRelease,
  getReleaseManifestUrlFromRelease,
  formatAppUpdateDownloadProgress,
  verifyDownloadedApk,
  openApkInstaller,
  parseSavedAppUpdate
} from './appUpdate';
import appConfig from '../../../app.json';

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
  return releaseAssetUrl(tagName, UPDATE_APK_NAME);
}

function releaseManifestUrl(tagName: string) {
  return releaseAssetUrl(tagName, UPDATE_MANIFEST_NAME);
}

function release(
  tagName: string,
  assets = [
    { name: UPDATE_APK_NAME, browser_download_url: releaseApkUrl(tagName) },
    { name: UPDATE_MANIFEST_NAME, browser_download_url: releaseManifestUrl(tagName) }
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
    apkName: UPDATE_APK_NAME,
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
  it('finds a newer APK asset from GitHub release manifest', () => {
    expect(getAppUpdateFromRelease('1.3.6', release(newerTag), manifest())).toEqual({
      version: newerVersion,
      apkUrl: releaseApkUrl(newerTag),
      notes: '修复问题',
      sha256: apkSha256,
      packageName: CURRENT_ANDROID_PACKAGE,
      versionName: newerVersion,
      versionCode: newerVersionCode,
      signerSha256
    });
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

  it('does not offer current or older releases', () => {
    expect(getReleaseManifestUrlFromRelease('1.3.6', release('v1.3.6'))).toBeNull();
    expect(getAppUpdateFromRelease('1.3.6', release('v1.3.6'), manifest('1.3.6'))).toBeNull();
    expect(getAppUpdateFromRelease('1.3.6', release('v1.3.5'), manifest('1.3.5'))).toBeNull();
  });

  it('rejects newer releases without the fixed APK asset', () => {
    const onlyManifest = release(newerTag).assets.filter((asset) => asset.name === UPDATE_MANIFEST_NAME);
    expect(() => getAppUpdateFromRelease('1.3.6', release(newerTag, onlyManifest), manifest())).toThrow(
      'GitHub Release 未找到 app-arm64-v8a-release.apk。'
    );
  });

  it.each([
    [
      UPDATE_APK_NAME,
      `http://github.com/everythink98/wz-android/releases/download/${newerTag}/app-arm64-v8a-release.apk`
    ],
    [UPDATE_MANIFEST_NAME, `https://github.com/other/wz-android/releases/download/${newerTag}/release-manifest.json`],
    [UPDATE_APK_NAME, `https://github.com/everythink98/wz-android/releases/download/${newerTag}/app-release.apk`]
  ] as const)('rejects an untrusted %s URL %s', (name, url) => {
    const candidate = release(newerTag);
    candidate.assets.find((asset) => asset.name === name)!.browser_download_url = url;
    const check = () =>
      name === UPDATE_MANIFEST_NAME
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

  it.each(['latest', '1.3.7'])('rejects invalid release tag %s', (tag) => {
    expect(() => getAppUpdateFromRelease('1.3.6', release(tag), manifest())).toThrow('GitHub Release 版本格式不正确。');
  });

  it.each(['v01.3.7', 'v9007199254740993.0.0'])(
    'rejects a non-canonical release tag before requesting its manifest: %s',
    (tag) => {
      expect(() => getReleaseManifestUrlFromRelease('1.3.6', release(tag))).toThrow('GitHub Release 版本格式不正确。');
    }
  );

  it('compares multi-digit versions numerically', () => {
    expect(compareAppVersions('1.10.0', '1.9.9')).toBeGreaterThan(0);
    expect(compareAppVersions('2.0.0', '10.0.0')).toBeLessThan(0);
  });

  const mib = 1024 * 1024;
  it.each([
    [
      12.3 * mib,
      29 * mib,
      { title: '正在下载 1.3.26', percent: 42, percentLabel: '42%', sizeLabel: '12.3 MB / 29.0 MB' }
    ],
    [12.3 * mib, -1, { title: '正在下载 1.3.26', percent: null, percentLabel: '', sizeLabel: '已下载 12.3 MB' }],
    [120, 100, { percent: 100, percentLabel: '100%' }]
  ] as const)('formats download progress for %i bytes and total %i', (downloaded, total, expected) => {
    expect(formatAppUpdateDownloadProgress('1.3.26', downloaded, total)).toMatchObject(expected);
  });

  it('loads the latest GitHub release with the pinned API version', async () => {
    const fetcher = vi.fn(
      async (url: string) =>
        new Response(JSON.stringify(url === GITHUB_LATEST_RELEASE_URL ? release(newerTag) : manifest()))
    );

    expect(await checkGithubAppUpdate(fetcher as unknown as typeof fetch, '1.3.6')).toMatchObject({
      version: newerVersion,
      apkUrl: releaseApkUrl(newerTag),
      sha256: apkSha256
    });
    expect(fetcher).toHaveBeenCalledWith(
      GITHUB_LATEST_RELEASE_URL,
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

  it('installs a downloaded APK only after inspection matches the manifest', async () => {
    const installer = {
      inspectApk: vi.fn(async () => manifest()),
      installApk: vi.fn(async () => true)
    };
    const update = getAppUpdateFromRelease('1.3.6', release(newerTag), manifest());

    await verifyDownloadedApk(installer, 'file:///cache/wz.apk', update!);
    await expect(openApkInstaller(installer, 'file:///cache/wz.apk')).resolves.toBe(true);

    expect(installer.installApk).toHaveBeenCalledWith('file:///cache/wz.apk');
  });

  it('rejects when Android does not open the install confirmation', async () => {
    const installer = {
      inspectApk: vi.fn(async () => manifest()),
      installApk: vi.fn(async () => false)
    };
    await expect(openApkInstaller(installer, 'file:///cache/wz.apk')).rejects.toThrow('无法打开安装确认');
  });
});

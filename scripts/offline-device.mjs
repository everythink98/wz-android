import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as waitFor } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { PNG } from 'pngjs';
import { apkDigest, checkAndroidArtifact, withCandidate } from './android-artifact.mjs';
import { readAndroidAppConfig } from './adb-runtime.mjs';
import { buildDeviceProof, offlineEntry, offlinePackage } from './device-proof-build.mjs';
import { aapt2FromApkSigner, findApkSignerJar, parseApkBadging } from './device-apk-signer.mjs';
import {
  assertSameInstalledApk,
  installDeviceApk,
  readInstalledDeviceApk,
  readIsolatedDeviceApk
} from './device-apk-install.mjs';
import { unsignedReleaseChildEnv } from './release-environment.mjs';
import { withAndroidGestures } from './agent-device-runtime.mjs';
import { captureVisualFrames } from './visual-frames.mjs';

const main = 'WZ_Pixel_API_35';
const reader = 'com.wz.reader';
const activity = reader + '.MainActivity';
const root = path.resolve(import.meta.dirname, '..');

export function assertOfflineApk(badging, manifest) {
  const expected = readAndroidAppConfig(root);
  const apk = parseApkBadging(badging);
  // Manifest queries describe apps we can see. Only the application section registers handlers.
  const app = manifest.split(/^\s*E: application\b/mu);
  if (
    apk?.package !== offlinePackage ||
    apk.versionCode !== expected.versionCode ||
    apk.versionName !== expected.versionName ||
    badging.includes('android.permission.INTERNET') ||
    !badging.includes(`launchable-activity: name='${activity}'`) ||
    !manifest.includes(`package="${offlinePackage}"`) ||
    app.length !== 2 ||
    /android\.permission\.INTERNET|android:sharedUserId/u.test(manifest) ||
    /android\.intent\.action\.VIEW|android:scheme/u.test(app[1])
  )
    throw new Error('拒绝安装：离线包身份、网络权限或链接入口不符合要求');
}

function checkDevice(serial, adb) {
  if (
    !/^emulator-\d+$/.test(serial) ||
    adb('emu', 'avd', 'name').split(/[\r\n]/u)[0] !== main ||
    adb('shell', 'getprop', 'ro.build.version.sdk').trim() !== '35'
  )
    throw new Error('仅允许在主模拟器 WZ_Pixel_API_35 验收');
}

export function installOffline({ serial, apk, firstInstall, adb, install = installDeviceApk }) {
  checkDevice(serial, adb);
  const daily = readInstalledDeviceApk(adb, reader);
  const old = readIsolatedDeviceApk(adb, offlinePackage);
  if (!old && !firstInstall) throw new Error('独立测试包首次安装需要明确授权');
  if (old?.uid === daily.uid) throw new Error('应用身份未隔离');
  try {
    const result = install({
      adb,
      pkg: offlinePackage,
      apk: apk.path,
      candidateSha256: apk.sha256,
      expected: old,
      allowNew: !old && firstInstall,
      install() {
        checkDevice(serial, adb);
        adb('install', '-r', apk.path);
      }
    });
    if (result.uid === daily.uid) throw new Error('应用身份未隔离');
    return result;
  } finally {
    assertSameInstalledApk(readInstalledDeviceApk(adb, reader), daily, reader);
  }
}

function foreground(adb) {
  const activities = adb('shell', 'dumpsys', 'activity', 'activities');
  const rows = activities.split(/[\r\n]+/u).filter((line) => line.includes('topResumedActivity='));
  return rows.length === 1 ? rows[0] : '';
}

export function requireOfflineFocus(adb) {
  if (!foreground(adb).includes(' ' + offlinePackage + '/' + activity + ' '))
    throw new Error('独立包未独占前台，停止操作');
}

export const offlineCapabilities = {
  guest: { ids: ['FEED-01', 'TOPIC-01'], checks: 'V2EX 游客从未读主题进入详情，查看回复后返回已读' },
  download: {
    ids: ['MORE-04'],
    checks: '使用离线进度检查下载、暂停、续传和校验的操作区域，以及深色大字下的状态切换',
    explicit: true
  },
  'ns-floors': {
    ids: ['TOPIC-03'],
    checks: 'NodeSeek 从第一页楼层菜单直达第四页的第 32 楼',
    explicit: true
  },
  'image-preview': {
    ids: ['TOPIC-02'],
    checks:
      '用四张本地图片检查三个槽位的复用，逐页核对页码和画面颜色，反向翻页并下拉关闭后核对显示回调与原生图片换源回执',
    explicit: true
  },
  'new-topics': {
    ids: ['FEED-02', 'FEED-04'],
    checks: 'linux.do 退后台续听，返回后累计 55 个新帖，点击一次插入最新 30 个并结清横幅',
    explicit: true
  },
  'edit-upload': {
    ids: ['WRITE-04', 'WRITE-05'],
    checks: '富文本和源码全选后插图，对照等待期间替换与保留选区，撤销后核对正文',
    explicit: true
  },
  'notification-open': {
    ids: ['NOTIFY-03', 'NAV-03'],
    checks: '回复中点击模拟通知，离场被拦截后草稿仍在，收起回复并再次点击才抵达消息列表',
    explicit: true
  },
  private: { ids: ['NOTIFY-02', 'WRITE-01'], checks: 'linux.do 已有私信的回复回执未知，切到主题取消重发' },
  gallery: { ids: ['WRITE-04'], checks: '深色 140% 上传确认框的取消和重新打开' },
  upload: { ids: ['WRITE-04'], checks: '系统选图后回执丢失，取消后保留草稿且不自动重传' }
};
export function offlineChecks(scenario) {
  if (scenario === undefined)
    return Object.keys(offlineCapabilities).filter((key) => !offlineCapabilities[key].explicit);
  if (scenario === 'frames') return [scenario];
  if (!Object.hasOwn(offlineCapabilities, scenario)) throw new Error('未知离线场景');
  return [scenario];
}

export function checkGuestRow(rows, state) {
  const cards = rows.filter((row) => row.identifier === 'feed-topic-first');
  if (cards.length !== 1 || !cards[0].label?.startsWith(`V2EX latest，${state}，`))
    throw new Error('游客主题应显示' + state);
}

// Use the system picker on the primary API 35 image. Never choose a file by position.
function pickSample({ serial, adb, run, press }) {
  const name = 'wz-' + randomUUID().slice(0, 13) + '.png';
  const file = '/sdcard/Download/' + name;
  const sample = path.join(root, 'assets/notification-icon.png');
  const sha = apkDigest(sample);
  const verifyFile = () => {
    checkDevice(serial, adb);
    if (adb('shell', 'sha256sum', file).split(/\s+/u)[0] !== sha) throw new Error('测试图片已变化，禁止继续');
  };
  const awaitWindow = (matches) => {
    const end = Date.now() + 4000;
    do {
      checkDevice(serial, adb);
      if (matches(foreground(adb))) return;
    } while (Date.now() < end);
    throw new Error('独立包与系统选图器交接超时');
  };
  const picker = (...args) => {
    awaitWindow((line) => / com\.google\.android\.(?:providers\.media\.module|documentsui)\//u.test(line));
    return run(...args);
  };
  checkDevice(serial, adb);
  requireOfflineFocus(adb);
  adb('shell', 'test', '!', '-e', file);
  adb('push', sample, file);
  try {
    verifyFile();
    press('图片');
    for (const entry of ['More options', 'Browse…', 'Show roots']) {
      const label = 'label="' + entry + '"';
      picker('wait', label, '6000');
      picker('press', label);
    }
    const snapshot = () => JSON.parse(picker('snapshot')).data.nodes;
    picker('wait', 'label="Downloads"', '6000');
    const drawer = snapshot();
    const downloads = drawer.filter((n) => {
      if (n.label !== 'Downloads') return false;
      for (let parent = drawer[n.parentIndex]; parent; parent = drawer[parent.parentIndex])
        if (parent.identifier === 'com.google.android.documentsui:id/roots_list') return true;
      return false;
    });
    if (downloads.length !== 1) throw new Error('系统选图器缺少下载目录入口');
    picker('press', '@' + downloads[0].ref);
    let rows;
    const end = Date.now() + 6000;
    do {
      const nodes = snapshot();
      rows = nodes.filter((n) => n.label?.startsWith(name + ',') || n.label === name);
    } while (!rows.length && Date.now() < end);
    if (rows.length !== 1) throw new Error('下载目录中没有唯一匹配的测试图');
    verifyFile();
    picker('press', '@' + rows[0].ref);
    // The editor must have finished copying the file before cleanup.
    awaitWindow((line) => line.includes(' ' + offlinePackage + '/' + activity + ' '));
    const timeout = Date.now() + 10000;
    do {
      requireOfflineFocus(adb);
      const nodes = JSON.parse(run('snapshot')).data.nodes;
      if (nodes.some((n) => n.label?.startsWith('上传结果未知，请先核对，勿重复上传'))) return;
    } while (Date.now() < timeout);
    throw new Error('编辑器未提示核对上传结果');
  } finally {
    verifyFile();
    adb('shell', 'rm', '--', file);
  }
}

export function buildOfflineApk() {
  return buildDeviceProof(root, { name: 'reader-e2e', entryFile: offlineEntry, scheme: '' }).apk;
}

export function offlineDevice(serial) {
  const run = (command, ...args) =>
    execFileSync(command, args, {
      encoding: 'utf8',
      windowsHide: true,
      env: unsignedReleaseChildEnv(process.env, {})
    });
  const adb = (...args) => run('adb', '-s', serial, ...args);

  checkDevice(serial, adb);
  return {
    adb,
    avd: main,
    prepare(apk, sha256, action, firstInstall = false) {
      return withCandidate(root, apk, sha256, (candidate) => {
        const signer = findApkSignerJar();
        if (!signer) throw new Error('找不到 Android 构建工具');
        const aapt = aapt2FromApkSigner(signer);
        assertOfflineApk(
          run(aapt, 'dump', 'badging', candidate),
          run(aapt, 'dump', 'xmltree', candidate, '--file', 'AndroidManifest.xml')
        );
        if (action === 'install')
          return installOffline({ apk: { path: candidate, sha256 }, serial, firstInstall, adb });
      });
    }
  };
}

export async function replayOffline({ serial, adb, sha256, scenario, visual }) {
  let frames;
  const selected = offlineChecks(scenario);
  checkDevice(serial, adb);
  const daily = readInstalledDeviceApk(adb, reader);
  const isolated = readInstalledDeviceApk(adb, offlinePackage);
  if (visual) assertSameInstalledApk(isolated, visual.installation, offlinePackage);
  if (isolated.uid === daily.uid || isolated.apkSha256 !== sha256)
    throw new Error('设备上的独立包与已核验的构建不一致');
  if (process.env.AGENT_DEVICE_SESSION?.trim()) throw new Error('此验收需要单独的手势会话');
  try {
    await withAndroidGestures(serial, async ({ run }) => {
      const step = (...args) => {
        checkDevice(serial, adb);
        if (args[0] !== 'open') requireOfflineFocus(adb);
        return run(...args);
      };
      const wait = (selector) => step('wait', selector, '10000');
      const label = (text) => 'label="' + text + '"';
      const waitForControl = async (description, matches) => {
        const deadline = Date.now() + 10000;
        do {
          const nodes = JSON.parse(step('snapshot')).data.nodes.filter((row) => row.rect && matches(row));
          if (nodes.length === 1) return nodes[0];
          await waitFor(120);
        } while (Date.now() < deadline);
        throw new Error('未找到唯一的操作区域 ' + description);
      };
      const press = (text) => {
        wait(label(text));
        step('press', label(text));
      };
      const draft = () => {
        wait(label('输入回复内容…'));
        step('type', 'offline42');
        wait(label('offline42'));
      };
      const submit = () => {
        draft();
        press('发送回复');
      };
      const openOffline = () => {
        assertSameInstalledApk(readInstalledDeviceApk(adb, offlinePackage), isolated);
        step('open', offlinePackage, '--relaunch', '--no-test-ime', '--no-record');
      };
      for (const name of selected) {
        if (name === 'edit-upload') {
          const result = (text) =>
            waitForControl('结果：' + text, (row) => row.label?.replace(/[\r\n]/gu, '') === '结果：' + text);
          for (const mode of ['富文本', '源码']) {
            for (const replace of [false, true]) {
              console.log(name, mode, replace ? '替换选区' : '保留选区');
              openOffline();
              press('插图' + mode);
              wait(label('模式：' + mode));
              step('type', 'abc');
              await result('abc');
              checkDevice(serial, adb);
              requireOfflineFocus(adb);
              adb('shell', 'input', 'keycombination', 'KEYCODE_CTRL_LEFT', 'KEYCODE_A');
              press('开始插图');
              if (replace) {
                wait(label('完成插图'));
                step('type', 'x');
                await result('x');
              }
              press('完成插图');
              await result(replace ? 'x[图]' : '[图]');
              press('撤销');
              await result(replace ? 'x' : 'abc');
              requireOfflineFocus(adb);
            }
          }
          continue;
        }
        openOffline();
        if (name === 'private') {
          press('私信与主题');
          press('回复私信');
          submit();
          wait(label('原站未确认发送成功，请刷新会话后确认。'));
          press('取消');
          const oneReply = label('本机接收回复 1 次，上传 0 次');
          wait(oneReply);
          press('清除测试读取缓存并打开主题');
          wait(label('本机已有会话'));
          press('写回复');
          submit();
          wait(label('上次回复可能已发送'));
          press('取消');
          wait(label('offline42'));
          press('收起回复');
          wait(oneReply);
        } else if (name === 'notification-open') {
          press('私信与主题');
          press('通知抵达');
          wait(label('本机已有会话'));
          press('写回复');
          draft();
          press('点击通知');
          wait(label('拦截 1 次，抵达 0 次'));
          wait(label('offline42'));
          press('收起回复');
          wait(label('写回复'));
          press('点击通知');
          wait(label('拦截 1 次，抵达 1 次'));
          wait('id="notification-outcome-data-linuxdo"');
          press('离线私信');
          press('回复私信');
          draft();
          press('点击通知');
          wait(label('拦截 2 次，抵达 1 次'));
          wait(label('offline42'));
          press('取消');
          press('继续编辑私信草稿');
          wait(label('offline42'));
          press('取消');
          wait(label('继续编辑私信草稿'));
        } else if (name === 'upload') {
          const cancelRetry = () => {
            press('图片');
            wait(label('核对上次上传结果'));
            wait(label('已核对，重新上传'));
            press('取消');
            wait(label('offline42'));
            wait(label('上传结果未知，请先核对，勿重复上传'));
          };
          const oneImage = label('本机接收回复 0 次，上传 1 次');
          press('私信与主题');
          press('回复私信');
          draft();
          pickSample({ serial, adb, run, press });
          cancelRetry();
          press('取消');
          wait(oneImage);
          press('清除测试读取缓存并打开主题');
          wait(label('本机已有会话'));
          press('写回复');
          draft();
          wait(label('上传结果未知，请先核对，勿重复上传'));
          cancelRetry();
          press('收起回复');
          wait(oneImage);
        } else if (name === 'frames') {
          frames = captureVisualFrames(
            { step, wait, press },
            visual ?? {
              directory: mkdtempSync(path.join(root, '.codex-tmp', 'offline-frames-')),
              rounds: 3
            }
          );
        } else if (name === 'gallery') {
          press('视觉画廊');
          press('深色');
          press('140%');
          step('press', 'id="visual-gallery-search"');
          step('type', 'write.up');
          wait(label('已核对，重新上传'));
          wait(label('改用备用图床'));
          press('取消');
          press('全屏预览');
          wait('id="visual-frame-write.upload.retry-dialog-dark-1.4-full"');
          press('再次预览上传确认框');
          wait(label('已核对，重新上传'));
          press('取消');
          wait(label('再次预览上传确认框'));
        } else if (name === 'download') {
          press('更新预览');
          wait('id="download-preview"');
          const control = 'id="more-update-action"';
          wait(control);
          const actionRect = async (status) => {
            const button = await waitForControl(
              status,
              (row) => row.identifier === 'more-update-action' && row.label?.includes(status)
            );
            return button.rect;
          };
          const initial = await actionRect('暂停下载');
          const checkPosition = async (status) => {
            const rect = await actionRect(status);
            if (['x', 'y', 'width', 'height'].some((key) => Math.abs(rect[key] - initial[key]) > 1))
              throw new Error('更新操作区域在切换时发生跳动 ' + status);
          };
          step('press', control);
          await checkPosition('继续下载');
          step('press', control);
          await checkPosition('暂停下载');
          press('未知大小');
          await checkPosition('暂停下载');
          press('校验');
          await checkPosition('正在校验安装包');
          press('深色大字');
          wait(label('浅色常规'));
          await actionRect('正在校验安装包');
          press('模拟失败');
          await actionRect('继续下载');
        } else if (name === 'image-preview') {
          press('图片预览');
          const { rect } = await waitForControl('图片预览区域', (row) => row.label?.startsWith('图片预览，第 '));
          const x = (fraction) => String(Math.round(rect.x + rect.width * fraction));
          const y = (fraction) => String(Math.round(rect.y + rect.height * fraction));
          // The counter and the display callback can both be correct while a recycled view shows the wrong image.
          const expectPage = async (page, rgb) => {
            wait(label(page + '/4'));
            const deadline = Date.now() + 10000;
            do {
              checkDevice(serial, adb);
              requireOfflineFocus(adb);
              const frame = execFileSync('adb', ['-s', serial, 'exec-out', 'screencap', '-p'], {
                windowsHide: true,
                maxBuffer: 16 * 1024 * 1024,
                env: unsignedReleaseChildEnv(process.env, {})
              });
              const { width, height, data } = PNG.sync.read(frame);
              const center = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
              if (rgb.every((value, i) => Math.abs(value - data[center + i]) <= 4)) return;
              await waitFor(120);
            } while (Date.now() < deadline);
            throw new Error('图片预览画面与页码不符，第 ' + page + ' 张');
          };
          const colors = [
            [0, 118, 116],
            [23, 34, 168],
            [136, 41, 155],
            [178, 28, 44]
          ];
          for (const [index, color] of colors.entries()) {
            if (index > 0) step('swipe', x(0.8), y(0.5), x(0.2), y(0.5));
            await expectPage(index + 1, color);
          }
          step('swipe', x(0.2), y(0.5), x(0.8), y(0.5));
          await expectPage(3, colors[2]);
          step('swipe', x(0.5), y(0.28), x(0.5), y(0.78));
          wait(label('已显示 1 → 2 → 3 → 4 → 3'));
          wait(label('图片加载回执 1 → 2'));
        } else if (name === 'ns-floors') {
          press('多页楼层');
          wait('id="topic-screen-nodeseek-42"');
          wait('id="topic-detail-loaded"');
          // Android appends the currently visible floor to the accessibility label.
          const trigger = await waitForControl('跳到楼层', (row) => row.label?.startsWith('跳到楼层'));
          step('press', label(trigger.label));
          wait('id="topic-reply-floor-menu"');
          const picker = await waitForControl(
            '选择楼层',
            (row) => row.label?.startsWith('选择楼层') && row.label.includes('可选至第 32 楼')
          );
          const { x, y, width, height } = picker.rect;
          const center = String(Math.round(x + width / 2));
          step(
            'swipe',
            center,
            String(Math.round(y + height * 0.8)),
            center,
            String(Math.max(1, Math.round(y - height * 1.3))),
            '--count',
            '3',
            '--pause-ms',
            '400'
          );
          press('第 32 楼');
          wait(label('#32'));
        } else if (name === 'new-topics') {
          press('新帖累计');
          wait('id="linuxdo-new-ready"');
          requireOfflineFocus(adb);
          const home = adb(
            'shell',
            'cmd',
            'package',
            'resolve-activity',
            '--brief',
            '-a',
            'android.intent.action.MAIN',
            '-c',
            'android.intent.category.HOME'
          )
            .trim()
            .split(/\r?\n/u)
            .at(-1)
            ?.split('/')[0];
          if (!home || !/^[\w.]+$/u.test(home)) throw new Error('无法确认模拟器桌面');
          adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
          // The fixture only delivers its first events while this activity is stopped.
          await waitFor(3000);
          checkDevice(serial, adb);
          if (!foreground(adb).includes(' ' + home + '/')) throw new Error('模拟器未停留在桌面，停止恢复');
          assertSameInstalledApk(readInstalledDeviceApk(adb, offlinePackage), isolated);
          adb(
            'shell',
            'am',
            'start',
            '-W',
            '-a',
            'android.intent.action.MAIN',
            '-c',
            'android.intent.category.LAUNCHER',
            '-n',
            offlinePackage + '/' + activity
          );
          wait('id="linuxdo-new-banner"');
          step('press', 'id="linuxdo-new-banner"');
          wait('id="linuxdo-new-pass"');
        } else if (name === 'guest') {
          press('游客首页');
          wait(label('V2EX latest'));
          checkGuestRow(JSON.parse(step('snapshot')).data.nodes, '未读');
          press('V2EX latest');
          wait(label('V2EX detail'));
          wait(label('detail'));
          wait(label('bob'));
          wait(label('reply'));
          press('返回');
          wait(label('V2EX latest'));
          checkGuestRow(JSON.parse(step('snapshot')).data.nodes, '已读');
        } else throw new Error('场景尚未执行');
        requireOfflineFocus(adb);
      }
    });
  } finally {
    assertSameInstalledApk(readInstalledDeviceApk(adb, reader), daily, reader);
    assertSameInstalledApk(readInstalledDeviceApk(adb, offlinePackage), isolated, offlinePackage);
  }
  if (!visual) for (const name of selected) console.log(name === 'frames' ? 'REPEATABLE_ONLY' : 'PASS', name);
  return frames;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    options: { serial: { type: 'string' }, 'first-install': { type: 'boolean' }, scenario: { type: 'string' } },
    allowPositionals: true
  });
  if (positionals.length === 1 && positionals[0] === 'build' && !Object.keys(values).length) {
    console.log(buildOfflineApk());
  } else {
    const [action, file] = positionals;
    const serial = values.serial;
    if (
      !['install', 'check'].includes(action) ||
      !serial ||
      !file ||
      positionals.length !== 2 ||
      (action === 'check' ? values['first-install'] : values.scenario)
    )
      throw new Error(
        'offline-device.mjs build | install <apk> --serial <serial> [--first-install] | check <apk> --serial <serial> [--scenario <name>]'
      );
    const apk = path.resolve(file);
    const { sha256 } = checkAndroidArtifact(root, apk, { entry: offlineEntry });
    const { adb, prepare } = offlineDevice(serial);
    prepare(apk, sha256, action, !!values['first-install']);
    if (action === 'check') await replayOffline({ serial, adb, sha256, scenario: values.scenario });
    else console.log('独立测试包已安装，日常版身份与安装包摘要未变');
  }
}

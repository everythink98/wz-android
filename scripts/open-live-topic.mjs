import { execFileSync } from 'node:child_process';
import { unsignedReleaseChildEnv } from './release-environment.mjs';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { forumTopicIdentity } from '../src/domain/forum/topicLinkIdentity.cjs';
import { withAndroidGestures } from './agent-device-runtime.mjs';
import { probeSelectorVisibility } from './sensitive-replay.mjs';

const component = 'com.wz.reader/.MainActivity';
const hosts = { 'yaohuo.me': 'yaohuo', 'nodeseek.com': 'nodeseek', 'linux.do': 'linuxdo', 'v2ex.com': 'v2ex' };

export function liveReadingPage(value, view) {
  if (!URL.canParse(value) || !['native', 'original'].includes(view)) return null;
  const url = new URL(value);
  const domain = url.hostname.replace(/^www\./, '');
  const site = hosts[domain];
  if (url.protocol !== 'https:' || !site || url.port || url.username || url.password) return null;
  const topic = forumTopicIdentity(url);
  if (topic) {
    if (site === 'linuxdo' && !/^\/t\/(?:[^/]+\/)?[1-9]\d*(?:\/[1-9]\d*)?\/?$/.test(url.pathname)) return null;
    const fields = site === 'yaohuo' ? ['id', 'classid', 'page', 'tofloor'] : site === 'v2ex' ? ['p'] : [];
    const seen = new Set();
    for (const [key, field] of url.searchParams) {
      const name = key.toLowerCase();
      if (!fields.includes(name) || seen.has(name) || !/^[1-9]\d*$/.test(field)) return null;
      seen.add(name);
    }
  } else if (!(
    site === 'nodeseek' &&
    view === 'original' &&
    /^\/(?:categories\/[\w-]+(?:\/page-[1-9]\d*)?|page-[1-9]\d*)?\/?$/.test(url.pathname) &&
    [...url.searchParams].every(([key, field]) => key === 'sortBy' && ['postTime', 'replyTime'].includes(field)) &&
    url.searchParams.size <= 1
  ))
    return null;
  if (view === 'original' && site === 'v2ex') return null;
  url.hostname = site === 'linuxdo' ? domain : 'www.' + domain;
  return { site, url };
}

async function navigateVisibleWebView(adb, url) {
  const pid = adb('shell', 'pidof', 'com.wz.reader');
  if (!/^\d+$/.test(pid)) throw new Error('找不到阅坛进程');
  const port = adb('forward', 'tcp:0', 'localabstract:webview_devtools_remote_' + pid);
  let socket;
  try {
    const pages = async () =>
      (
        await (await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(3000) })).json()
      ).filter((page) => {
        const bounds = JSON.parse(page.description || '{}');
        return (
          page.type === 'page' &&
          bounds.attached &&
          bounds.visible &&
          URL.canParse(page.url) &&
          new URL(page.url).hostname.replace(/^www\./, '') === url.hostname.replace(/^www\./, '')
        );
      });
    const deadline = Date.now() + 20000;
    let targets = await pages();
    while (targets.length === 0 && Date.now() < deadline) {
      await delay(250);
      targets = await pages();
    }
    if (targets.length !== 1) throw new Error('无法确定该站可见的 WebView，请核对模拟器的网页调试连接');
    const target = targets[0];
    if (target.url === url.href) return;
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await once(socket, 'open', { signal: AbortSignal.timeout(8000) });
    socket.send(JSON.stringify({ id: 1, method: 'Page.navigate', params: { url: url.href } }));
    for (let attempt = 0; attempt < 80; attempt++) {
      if ((await pages()).some((page) => page.id === target.id && page.url === url.href)) return;
      await delay(250);
    }
    throw new Error('网页重定向或仍在加载，请在模拟器中核对');
  } finally {
    socket?.close();
    adb('forward', '--remove', 'tcp:' + port);
  }
}

export function openOriginalWebView(site, run) {
  function visible(selector) {
    const result = probeSelectorVisibility(() => run('is', 'visible', selector, '--json'));
    if (result.kind === 'unknown') throw new Error('无法核对当前页面：' + result.code);
    return result.kind === 'visible';
  }
  if (visible('id="unified-login-site-webview"')) return;
  run('press', 'id="main-tab-more"');
  run('press', 'id="account-site-' + site + '"');
  const login = 'role=button label="登录" || role=button label="继续登录" || role=button label="重新登录"';
  if (!visible(login) && !visible('id="account-site-settings"')) run('press', 'role=button label="站点设置"');
  run('press', login);
  if (!visible('id="login-method-site-webview"')) run('scroll', 'bottom');
  run('press', 'id="login-method-site-webview"');
  run('wait', 'id="unified-login-site-webview"', '20000');
}

async function openLivePage() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { view: { type: 'string' }, cold: { type: 'boolean' }, serial: { type: 'string' } }
  });
  const target = positionals.length === 1 && liveReadingPage(positionals[0], values.view);
  if (!target) throw new Error('请指定 --view native|original 和支持的 HTTPS 阅读链接');
  const env = unsignedReleaseChildEnv(process.env, {});
  const devices = execFileSync('adb', ['devices'], { env, encoding: 'utf8' })
    .split(/\r?\n/)
    .flatMap((line) => line.match(/^(\S+)\s+device$/)?.[1] ?? []);
  const serial = values.serial || (devices.length === 1 && devices[0]);
  if (!serial || !devices.includes(serial)) throw new Error('请选择一台已连接的设备（--serial）');
  const adb = (...args) => execFileSync('adb', ['-s', serial, ...args], { env, encoding: 'utf8' }).trim();
  if (values.cold || values.view === 'original') {
    await withAndroidGestures(serial, async ({ run }) => {
      if (values.cold) {
        adb(
          'shell',
          'am',
          'start',
          '-S',
          '-W',
          '-a',
          'android.intent.action.MAIN',
          '-c',
          'android.intent.category.LAUNCHER',
          '-n',
          component
        );
        run('wait', 'id="main-tab-feed"', '25000');
      }
      if (values.view === 'original') {
        openOriginalWebView(target.site, run);
        await navigateVisibleWebView(adb, target.url);
      }
    });
  }
  if (values.view === 'native') {
    const link = 'exp+wz-android://open-topic?url=' + encodeURIComponent(target.url.href).replaceAll("'", '%27');
    const receipt = adb(
      'shell',
      'am',
      'start',
      '-W',
      '-a',
      'android.intent.action.VIEW',
      '-n',
      component,
      '-d',
      "'" + link + "'"
    );
    if (!receipt.split(/\r?\n/u).some((line) => line.trim() === 'Status: ok'))
      throw new Error('Android 未确认接收原生帖子打开请求。');
  }
  console.log(
    values.view === 'original'
      ? '已在阅坛现有 WebView 打开原网页。'
      : '已发送原生帖子打开请求，请在设备上核对标题和楼层。'
  );
}

if (import.meta.main)
  openLivePage().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });

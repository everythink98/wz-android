import assert from 'node:assert/strict';
import { test } from 'node:test';
import { liveReadingPage, openOriginalWebView } from './open-live-topic.mjs';

test('reuses an existing original WebView without opening an account panel', () => {
  const actions = [];
  openOriginalWebView('linuxdo', (...args) => {
    actions.push(args);
    return JSON.stringify({ success: true, data: { pass: true } });
  });
  assert.deepEqual(actions, [['is', 'visible', 'id="unified-login-legacy-webview"', '--json']]);
});

for (const [primary, initiallyExpanded] of [
  ['登录', false],
  ['继续登录', false],
  ['重新登录', true],
  ['查看主页', false],
  ['查看主页', true]
]) {
  test(`opens the original WebView with primary action ${primary} and settings expanded=${initiallyExpanded}`, () => {
    let settingsExpanded = initiallyExpanded;
    let page = 'home';
    let toggles = 0;
    function visible(selector) {
      const controls =
        page === 'home'
          ? ['id="main-tab-more"']
          : page === 'account'
            ? [
                'id="account-site-nodeseek"',
                'role=button label="站点设置"',
                `role=button label="${primary}"`,
                ...(settingsExpanded ? ['id="account-site-settings"'] : []),
                ...(settingsExpanded && primary === '查看主页' ? ['role=button label="重新登录"'] : [])
              ]
            : page === 'form'
              ? ['id="login-method-legacy-webview"']
              : ['id="unified-login-legacy-webview"'];
      return selector.split(' || ').some((choice) => controls.includes(choice));
    }
    openOriginalWebView('nodeseek', (action, selector, expr) => {
      if (action === 'is') return JSON.stringify({ success: true, data: { pass: visible(expr) } });
      assert.ok(visible(selector), `${action}: ${selector} on ${page}`);
      if (action === 'wait') return;
      assert.equal(action, 'press');
      if (selector === 'id="main-tab-more"') page = 'account';
      else if (selector === 'role=button label="站点设置"') {
        settingsExpanded = !settingsExpanded;
        toggles++;
      } else if (selector === 'id="login-method-legacy-webview"') page = 'webview';
      else if (selector !== 'id="account-site-nodeseek"') page = 'form';
    });
    assert.equal(page, 'webview');
    assert.equal(toggles, primary === '查看主页' && !initiallyExpanded ? 1 : 0);
  });
}

test('preserves read-only destinations and floor parameters for the device comparison', () => {
  const floor = 'https://www.yaohuo.me/bbs/book_re.aspx?id=321&classid=177&tofloor=5';
  const list = 'https://www.nodeseek.com/categories/tech/page-2?sortBy=postTime';
  assert.equal(liveReadingPage(floor, 'original').url.href, floor);
  assert.equal(liveReadingPage(list, 'original').url.href, list);
  assert.equal(
    liveReadingPage('https://nodeseek.com/post-123-2#15', 'native').url.href,
    'https://www.nodeseek.com/post-123-2#15'
  );
  assert.equal(liveReadingPage('https://linux.do/t/456/9', 'original').site, 'linuxdo');
  for (const url of [
    floor + '&action=go',
    floor + '&id=2',
    'https://login.example@linux.do/t/1',
    'https://linux.do/t/123/4/edit',
    'https://www.nodeseek.com/?action=write'
  ]) {
    assert.equal(liveReadingPage(url, 'original'), null);
  }
  assert.equal(liveReadingPage(list, 'native'), null);
});

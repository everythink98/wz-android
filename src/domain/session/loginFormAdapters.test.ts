// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LOGIN_FORM_ADAPTERS,
  isTrustedLoginFormMessageSource,
  parseLoginFormMessage,
  type LoginFormAdapter,
  type LoginFormMessage
} from './loginFormAdapters';
import { expectCalledOnce } from '../../../tests/unit/checks';

const siteCases = [
  {
    adapter: LOGIN_FORM_ADAPTERS.nodeseek,
    html: '<form><input id="stacked-email"><input id="stacked-password" type="password"></form>'
  },
  {
    adapter: LOGIN_FORM_ADAPTERS.linuxdo,
    html: '<form><input id="login-account-name"><input id="login-account-password" type="password"></form>'
  },
  {
    adapter: LOGIN_FORM_ADAPTERS.yaohuo,
    html: '<form name="login" method="post"><input id="logname" name="logname"><input id="password" name="logpass" type="password"></form>'
  }
] as const;

function createPage(adapter: LoginFormAdapter, html: string, url = adapter.loginUrl) {
  const pageDocument = document.implementation.createHTMLDocument();
  pageDocument.body.innerHTML = html;
  const postMessage = vi.fn();
  const message = (index = 0) => parseLoginFormMessage(postMessage.mock.calls.at(index)?.[0]);
  const events = new EventTarget();
  const pageWindow = {
    ReactNativeWebView: { postMessage },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events)
  };
  return { pageDocument, pageWindow, postMessage, url, message };
}

function evaluateScript(page: ReturnType<typeof createPage>, script: string) {
  const run = new Function('window', 'document', 'location', 'HTMLInputElement', 'Event', 'URL', script);
  run(page.pageWindow, page.pageDocument, { href: page.url }, HTMLInputElement, Event, URL);
}

function probe(adapter: LoginFormAdapter, html: string, url = adapter.loginUrl) {
  const page = createPage(adapter, html, url);
  evaluateScript(page, adapter.probeScript(1));
  return page.message();
}

function success(adapter: LoginFormAdapter, type: LoginFormMessage['type']): LoginFormMessage {
  return { type, site: adapter.site, attempt: 1, ok: true, url: adapter.loginUrl };
}

function pendingNodeSeekProbe(attempt: number) {
  const { adapter } = siteCases[0];
  const page = createPage(adapter, '<div id="nsk-body-left-block"></div>');
  evaluateScript(page, adapter.probeScript(attempt));
  return page;
}

describe('login form adapters', () => {
  afterEach(() => {
    if (vi.isFakeTimers()) vi.useRealTimers();
  });
  it.each(siteCases)('probes the trusted $adapter.site form without credentials', ({ adapter, html }) => {
    expect(probe(adapter, html)).toEqual(success(adapter, 'login-form-probe'));
  });

  it.each(siteCases)('fills $adapter.site with native input events and never submits', ({ adapter, html }) => {
    const accountValue = 'a"b\\c</script>&>\u2028账号';
    const passwordValue = "p'\\\\n</script>&>\u2029密码";
    const page = createPage(adapter, html);
    const form = page.pageDocument.querySelector('form') as HTMLFormElement;
    const account = form.querySelector('input:not([type="password"])') as HTMLInputElement;
    const password = form.querySelector('input[type="password"]') as HTMLInputElement;
    const accountInput = vi.fn();
    const accountChange = vi.fn();
    const passwordInput = vi.fn();
    const passwordChange = vi.fn();
    const submit = vi.fn();
    account.addEventListener('input', accountInput);
    account.addEventListener('change', accountChange);
    password.addEventListener('input', passwordInput);
    password.addEventListener('change', passwordChange);
    form.addEventListener('submit', submit);
    Object.defineProperty(form, 'submit', { configurable: true, value: submit });
    Object.defineProperty(form, 'requestSubmit', { configurable: true, value: submit });

    const script = adapter.fillScript({ account: accountValue, password: passwordValue }, 1);
    expect(script).not.toContain('</script>');
    evaluateScript(page, adapter.probeScript(1));
    evaluateScript(page, script);

    expect(account.value).toBe(accountValue);
    expect(password.value).toBe(passwordValue);
    expectCalledOnce({ accountInput, accountChange, passwordInput, passwordChange });
    expect(submit).not.toHaveBeenCalled();
    expect(page.message(-1)).toEqual(success(adapter, 'login-form-fill'));
  });

  it('restricts a document-bound fill to the form and attempt that were probed', () => {
    const { adapter, html } = siteCases[0];
    const original = createPage(adapter, html);
    const reloaded = createPage(adapter, html);
    const credential = { account: 'fixture-account', password: 'fixture-password' };
    const fill = adapter.fillScript(credential, 1);
    evaluateScript(original, adapter.probeScript(1));
    evaluateScript(reloaded, fill);
    expect(reloaded.message(-1)?.ok).toBe(false);
    expect(Array.from(reloaded.pageDocument.querySelectorAll('input')).some((input) => input.value)).toBe(false);

    evaluateScript(original, adapter.fillScript(credential, 2));
    expect(original.message(-1)?.ok).toBe(false);
    evaluateScript(original, fill);
    expect(original.message(-1)?.ok).toBe(true);
    evaluateScript(original, fill);
    expect(original.message(-1)?.ok).toBe(false);

    evaluateScript(reloaded, adapter.probeScript(2));
    reloaded.pageDocument.body.innerHTML = html;
    evaluateScript(reloaded, adapter.fillScript(credential, 2));
    expect(reloaded.message(-1)?.ok).toBe(false);
    expect(Array.from(reloaded.pageDocument.querySelectorAll('input')).some((input) => input.value)).toBe(false);
  });

  it.each([
    ['wrong origin', 'https://evil.example/signIn.html'],
    ['wrong path', 'https://www.nodeseek.com/login'],
    ['unexpected query', 'https://www.nodeseek.com/signIn.html?next=%2F']
  ])('rejects NodeSeek on %s', (_label, url) => {
    const { adapter, html } = siteCases[0];
    expect(probe(adapter, html, url)).toMatchObject({ ok: false, reason: 'untrusted-page', url });
    expect(adapter.matchesUrl(url)).toBe(false);
  });

  it('supports the queryless Yaohuo login form linked from the original homepage', () => {
    const { adapter, html } = siteCases[2];
    const url = 'https://www.yaohuo.me/waplogin.aspx';
    const page = createPage(adapter, html, url);
    evaluateScript(page, adapter.probeScript(1));
    evaluateScript(page, adapter.fillScript({ account: 'fixture-user', password: 'fixture-password' }, 1));
    expect(adapter.matchesUrl(url)).toBe(true);
    expect(page.message(1)).toMatchObject({
      type: 'login-form-fill',
      ok: true,
      url
    });
  });

  it.each([
    'https://www.yaohuo.me/waplogin.aspx?siteid=999',
    'https://www.yaohuo.me/waplogin.aspx?siteid=1000&next=home'
  ])('rejects a Yaohuo page with an unsupported site query: %s', (url) => {
    const { adapter, html } = siteCases[2];
    expect(probe(adapter, html, url)).toMatchObject({ ok: false, reason: 'untrusted-page' });
  });

  it.each([
    ['linuxdo', 'missing-fields', '<form><input id="login-account-name"></form>'],
    [
      'nodeseek',
      'invalid-form',
      '<form><input id="stacked-email"></form><form><input id="stacked-password" type="password"></form>'
    ],
    [
      'yaohuo',
      'invalid-form',
      '<form name="other" method="get"><input id="logname" name="logname"><input id="password" name="logpass" type="password"></form>'
    ],
    ['nodeseek', 'invalid-form', '<form><input id="stacked-email"><input id="stacked-password" type="text"></form>']
  ] as const)('rejects malformed %s login fields as %s (#%#)', (site, reason, html) => {
    expect(probe(LOGIN_FORM_ADAPTERS[site], html)).toMatchObject({ ok: false, reason });
  });

  it('does not write credentials after navigation leaves the trusted page', () => {
    const adapter = LOGIN_FORM_ADAPTERS.nodeseek;
    const page = createPage(adapter, siteCases[0].html, 'https://evil.example/signIn.html');
    const inputs = page.pageDocument.querySelectorAll('input');

    evaluateScript(page, adapter.fillScript({ account: 'private-account', password: 'private-password' }, 1));

    expect(Array.from(inputs, (input) => input.value)).toEqual(['', '']);
    expect(page.message()).toMatchObject({
      type: 'login-form-fill',
      site: 'nodeseek',
      ok: false,
      reason: 'untrusted-page'
    });
  });

  it('observes async Vue hydration of NodeSeek /signIn.html inputs and fills once mounted (#24)', async () => {
    vi.useFakeTimers();
    const adapter = LOGIN_FORM_ADAPTERS.nodeseek;
    const page = pendingNodeSeekProbe(1);
    expect(page.postMessage).not.toHaveBeenCalled();

    const mount = page.pageDocument.getElementById('nsk-body-left-block')!;
    mount.innerHTML =
      '<form class="pure-form pure-form-stacked"><input id="stacked-email" type="text"><input id="stacked-password" type="password"></form>';
    await Promise.resolve();
    await Promise.resolve();

    expect(page.postMessage).toHaveBeenCalledTimes(1);
    expect(page.message()).toEqual(success(adapter, 'login-form-probe'));

    evaluateScript(page, adapter.fillScript({ account: 'u', password: 'p' }, 1));
    expect((page.pageDocument.getElementById('stacked-email') as HTMLInputElement).value).toBe('u');
    expect((page.pageDocument.getElementById('stacked-password') as HTMLInputElement).value).toBe('p');
    expect(page.message(-1)).toMatchObject({
      type: 'login-form-fill',
      ok: true
    });
  });

  it('reports missing-fields after bounded deadline and tears down cleanly on supersede or pagehide (#24)', async () => {
    vi.useFakeTimers();
    const adapter = LOGIN_FORM_ADAPTERS.nodeseek;
    const timeoutPage = pendingNodeSeekProbe(1);
    expect(timeoutPage.postMessage).not.toHaveBeenCalled();
    vi.advanceTimersByTime(6000);
    expect(timeoutPage.postMessage).toHaveBeenCalledTimes(1);
    expect(timeoutPage.message()).toMatchObject({
      type: 'login-form-probe',
      ok: false,
      reason: 'missing-fields'
    });

    const supersededPage = pendingNodeSeekProbe(2);
    evaluateScript(supersededPage, adapter.probeScript(3));
    supersededPage.pageDocument.getElementById('nsk-body-left-block')!.innerHTML = siteCases[0].html;
    await Promise.resolve();
    await Promise.resolve();
    expect(supersededPage.postMessage).toHaveBeenCalledTimes(1);
    expect(supersededPage.message()).toMatchObject({
      type: 'login-form-probe',
      attempt: 3,
      ok: true
    });

    const navigatedPage = pendingNodeSeekProbe(4);
    navigatedPage.pageWindow.dispatchEvent(new Event('pagehide'));
    navigatedPage.pageDocument.getElementById('nsk-body-left-block')!.innerHTML = siteCases[0].html;
    await Promise.resolve();
    vi.advanceTimersByTime(6000);
    expect(navigatedPage.postMessage).not.toHaveBeenCalled();
  });
});

describe('parseLoginFormMessage', () => {
  it('accepts only complete messages and trusted successful URLs', () => {
    expect(parseLoginFormMessage('{')).toBeNull();
    const incomplete = { type: 'login-form-probe', site: 'nodeseek', ok: true };
    const fill = {
      type: 'login-form-fill',
      site: 'linuxdo',
      ok: false,
      url: 'https://linux.do/login',
      reason: 'other'
    };
    expect(parseLoginFormMessage(incomplete)).toBeNull();
    for (const message of [{ ...incomplete, url: 'https://evil.example/signIn.html' }, fill]) {
      expect(parseLoginFormMessage(message)).toBeNull();
      expect(parseLoginFormMessage({ ...message, attempt: 1 })).toBeNull();
    }
  });

  it('requires the native WebView source to match before trusting a successful probe', () => {
    const message = parseLoginFormMessage(success(LOGIN_FORM_ADAPTERS.linuxdo, 'login-form-probe'));
    if (!message) throw new Error('Expected the valid login probe to parse');

    expect(isTrustedLoginFormMessageSource(message, 'https://evil.example/login')).toBe(false);
    expect(isTrustedLoginFormMessageSource(message, LOGIN_FORM_ADAPTERS.linuxdo.loginUrl)).toBe(true);
    expect(isTrustedLoginFormMessageSource(message, 'https://linux.do')).toBe(true);
    expect(isTrustedLoginFormMessageSource(message, 'https://linux.do/')).toBe(true);
    expect(isTrustedLoginFormMessageSource(message, 'https://linux.do/latest')).toBe(false);
  });
});

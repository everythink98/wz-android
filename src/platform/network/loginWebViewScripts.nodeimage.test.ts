// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://www.nodeseek.com/connect?target=NodeImage"}
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { nodeSeekNodeImageAuthScript } from '@/sources/loginWebViewScripts';
import { expectCalledOnce, expectNoCalls } from '../../../tests/unit/checks';

const AUTH_NONCE = '00112233445566778899aabbccddeeff';
const RETRY_NONCE = 'ffeeddccbbaa99887766554433221100';
const NAVIGATION_NONCE = '0123456789abcdef0123456789abcdef';

function grant(nonce: string, Event = MessageEvent) {
  return new Event('message', { data: JSON.stringify({ type: 'nodeimage-connect-start', nonce }) });
}

function openConnect(
  nonce: string,
  request = async () => Response.json({ success: true, data: 'auth-data', wtf: 'auth-wtf', sign: 'auth-sign' })
) {
  const fetchMock = vi.fn(request);
  const postMessage = vi.fn();
  vi.stubGlobal('ReactNativeWebView', { postMessage });
  vi.stubGlobal('fetch', fetchMock);
  window.eval(nodeSeekNodeImageAuthScript(nonce));
  return { fetchMock, postMessage };
}

describe('NodeImage auth WebView script on NodeSeek Connect', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    window.history.replaceState(null, '', '/connect?target=NodeImage');
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('retries only the ready handshake and still calls cAuth once', async () => {
    vi.useFakeTimers();
    const { fetchMock, postMessage } = openConnect(RETRY_NONCE);
    expect(postMessage).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(postMessage).toHaveBeenCalledTimes(3);
    expect(postMessage.mock.calls.map(([message]) => JSON.parse(message))).toEqual(
      Array.from({ length: 3 }, () => ({
        documentUrl: 'https://www.nodeseek.com/connect?target=NodeImage',
        nonce: RETRY_NONCE,
        type: 'nodeimage-connect-ready'
      }))
    );
    expect(fetchMock).not.toHaveBeenCalled();

    const start = grant(RETRY_NONCE);
    window.dispatchEvent(start);
    document.dispatchEvent(start);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledTimes(4);
    expect(JSON.parse(postMessage.mock.calls[3]?.[0] || '{}')).toMatchObject({
      documentUrl: 'https://www.nodeseek.com/connect?target=NodeImage',
      nonce: RETRY_NONCE,
      type: 'nodeimage-auth-data'
    });
  });

  it('consumes both grant listeners before cAuth settles and never retries a failed request', async () => {
    vi.useFakeTimers();
    const response = Promise.withResolvers<Response>();
    const { fetchMock, postMessage } = openConnect(RETRY_NONCE, () => response.promise);
    const start = new MessageEvent('message', {
      data: { type: 'nodeimage-connect-start', nonce: RETRY_NONCE }
    });

    document.dispatchEvent(start);
    window.dispatchEvent(start);
    await vi.advanceTimersByTimeAsync(1_000);
    expectCalledOnce({ fetchMock, postMessage });

    response.reject(new Error('cAuth unavailable'));
    await vi.advanceTimersByTimeAsync(0);
    window.dispatchEvent(start);
    document.dispatchEvent(start);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(JSON.parse(postMessage.mock.calls[1]?.[0] || '{}')).toMatchObject({
      type: 'nodeimage-auth-error',
      nonce: RETRY_NONCE,
      error: 'cAuth unavailable'
    });
  });

  it('rechecks the live document before ready or cAuth', async ({ onTestFinished }) => {
    vi.useFakeTimers();
    // A rejected grant leaves both message listeners waiting on the original document.
    const { window: page } = new JSDOM('', { url: window.location.href, runScripts: 'outside-only' });
    onTestFinished(() => page.close());
    const fetchMock = vi.fn();
    const postMessage = vi.fn();
    Object.assign(page, { fetch: fetchMock, ReactNativeWebView: { postMessage } });
    page.eval(nodeSeekNodeImageAuthScript(NAVIGATION_NONCE));
    expect(postMessage).toHaveBeenCalledTimes(1);

    page.history.pushState(null, '', '/connect?target=Other');
    await vi.advanceTimersByTimeAsync(1_000);
    page.dispatchEvent(grant(NAVIGATION_NONCE, page.MessageEvent));
    await vi.advanceTimersByTimeAsync(0);

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requests official NodeSeek auth data only after the native one-shot grant', async () => {
    const { fetchMock, postMessage } = openConnect(AUTH_NONCE);

    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
    expect(JSON.parse(postMessage.mock.calls[0]?.[0] || '{}')).toEqual({
      documentUrl: 'https://www.nodeseek.com/connect?target=NodeImage',
      type: 'nodeimage-connect-ready',
      nonce: AUTH_NONCE
    });
    expect(fetchMock).not.toHaveBeenCalled();

    window.dispatchEvent(grant(RETRY_NONCE));
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();

    window.dispatchEvent(grant(AUTH_NONCE));
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(2));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/cAuth?target=NodeImage',
      expect.objectContaining({
        credentials: 'include'
      })
    );
    expect(JSON.parse(postMessage.mock.calls[1]?.[0] || '{}')).toEqual({
      documentUrl: 'https://www.nodeseek.com/connect?target=NodeImage',
      type: 'nodeimage-auth-data',
      nonce: AUTH_NONCE,
      data: 'auth-data',
      wtf: 'auth-wtf',
      sign: 'auth-sign'
    });
  });

  it('does nothing outside the exact top-level NodeSeek authorization URL', async () => {
    window.history.pushState(null, '', '/connect?target=NodeImage&next=/');
    const { fetchMock, postMessage } = openConnect(AUTH_NONCE);
    await Promise.resolve();

    expectNoCalls({ fetchMock, postMessage });
  });

  it('keeps phase state lexical and never writes browser storage', async () => {
    window.history.pushState(null, '', '/connect?target=NodeImage');
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { setItem });
    vi.stubGlobal('sessionStorage', { setItem });
    const globals = new Set(Object.getOwnPropertyNames(window));
    globals.add('ReactNativeWebView');
    const { fetchMock, postMessage } = openConnect(AUTH_NONCE, async () =>
      Response.json({ success: false, message: 'denied' }, { status: 403 })
    );
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));

    const startMessage = grant(AUTH_NONCE);
    window.dispatchEvent(startMessage);
    document.dispatchEvent(startMessage);
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(2));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(postMessage.mock.calls[1]?.[0] || '{}')).toMatchObject({
      type: 'nodeimage-auth-error',
      nonce: AUTH_NONCE
    });
    expect(setItem).not.toHaveBeenCalled();
    expect(Object.getOwnPropertyNames(window).filter((key) => !globals.has(key))).toEqual([]);
  });
});

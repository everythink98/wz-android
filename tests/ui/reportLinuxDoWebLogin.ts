import { runInNewContext } from 'node:vm';
import { expect, jest } from '@jest/globals';
import { fireEvent } from '@testing-library/react-native';

export function runLinuxDoLoginProbe(
  script: string,
  url: string,
  status: 'logged-in' | 'logged-out',
  initialized: boolean,
  userAgent = ''
) {
  const postMessage = jest.fn<(data: string) => void>();
  const browser = {
    top: undefined as unknown,
    ReactNativeWebView: { postMessage },
    __WZ_LINUXDO_SESSION_INITIALIZED__: initialized,
    addEventListener: jest.fn()
  };
  browser.top = browser;
  const marker = status === 'logged-in' ? '#current-user' : 'button.login-button';
  runInNewContext(script, {
    window: browser,
    location: new URL(url),
    navigator: { userAgent },
    performance: { timeOrigin: 1234 },
    MutationObserver: jest.fn(() => ({ observe: jest.fn() })),
    document: {
      documentElement: {},
      querySelector: (selector: string) =>
        selector.includes(marker) ? { getBoundingClientRect: () => ({ width: 0 }) } : null,
      querySelectorAll: () => []
    },
    getComputedStyle: () => ({})
  });
  expect(postMessage).toHaveBeenCalledTimes(1);
  const page = JSON.parse(postMessage.mock.calls[0]![0]) as Record<string, unknown>;
  expect(page).toMatchObject({ type: 'linuxdo-webview', probeId: expect.any(Number), status });
  return page;
}

export async function reportLinuxDoWebLogin(
  page: Parameters<typeof fireEvent.press>[0],
  scripts: [string][],
  userAgent = 'Saved fixture browser UA'
) {
  const url = 'https://linux.do/latest';
  const first = scripts.length;
  await fireEvent(page, 'mainFrameLoadStart', { nativeEvent: { url } });
  await fireEvent(page, 'loadEnd', { nativeEvent: { url } });
  expect(scripts).toHaveLength(first + 1);
  const data = runLinuxDoLoginProbe(scripts[first]![0], url, 'logged-in', true, userAgent);
  await fireEvent(page, 'message', { nativeEvent: { url, data: JSON.stringify(data) } });
}

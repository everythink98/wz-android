import { describe, expect, it, jest } from '@jest/globals';
import { act, renderHook } from '@testing-library/react-native';
import type { WebViewMessageEvent } from 'react-native-webview';
import { useHiddenBrowserFetchController } from '@/features/account/useHiddenBrowserFetchController';

function browserMessage(sourceUrl: string, data: Record<string, unknown>) {
  return {
    nativeEvent: {
      canGoBack: false,
      canGoForward: false,
      data: JSON.stringify(data),
      loading: false,
      target: 1,
      title: '',
      url: sourceUrl
    }
  } as unknown as WebViewMessageEvent;
}

describe('hidden browser fetch controller', () => {
  it.each([
    {
      type: 'nodeseek-browser-fetch',
      payloadUrl: 'https://www.nodeseek.com/post-1-1',
      selectHandler: (controller: ReturnType<typeof useHiddenBrowserFetchController>) =>
        controller.handleNodeSeekBrowserFetchMessage,
      selectCompletion: (_linuxDo: jest.Mock, nodeSeek: jest.Mock) => nodeSeek
    },
    {
      type: 'linuxdo-browser-fetch',
      payloadUrl: 'https://linux.do/latest.json',
      selectHandler: (controller: ReturnType<typeof useHiddenBrowserFetchController>) =>
        controller.handleLinuxDoBrowserFetchMessage,
      selectCompletion: (linuxDo: jest.Mock, _nodeSeek: jest.Mock) => linuxDo
    }
  ])(
    'accepts only the expected $type message from the same HTTPS origin',
    async ({ payloadUrl, selectCompletion, selectHandler, type }) => {
      const completeLinuxDoBrowserFetch = jest.fn();
      const completeNodeSeekBrowserFetch = jest.fn();
      const hook = await renderHook(() =>
        useHiddenBrowserFetchController({
          completeLinuxDoBrowserFetch,
          completeNodeSeekBrowserFetch
        })
      );

      const handle = selectHandler(hook.result.current);
      const payload = { type, id: 1, url: payloadUrl };
      const origin = new URL(payloadUrl).origin;
      const insecureUrl = payloadUrl.replace('https:', 'http:');
      const otherType = type === 'nodeseek-browser-fetch' ? 'linuxdo-browser-fetch' : 'nodeseek-browser-fetch';
      await act(() => {
        handle(browserMessage('https://evil.example/frame', payload));
        handle(browserMessage(insecureUrl, { ...payload, url: insecureUrl }));
        handle(browserMessage(origin, { ...payload, type: otherType }));
        handle(browserMessage(origin, { ...payload, url: 'not-a-url' }));
      });

      expect(completeLinuxDoBrowserFetch).not.toHaveBeenCalled();
      expect(completeNodeSeekBrowserFetch).not.toHaveBeenCalled();
      await act(() => handle(browserMessage(origin, payload)));
      expect(selectCompletion(completeLinuxDoBrowserFetch, completeNodeSeekBrowserFetch).mock.calls).toEqual([
        [payload]
      ]);
    }
  );
});

import { useCallback } from 'react';
import type { WebViewMessageEvent } from 'react-native-webview';
import type { LinuxDoHiddenBrowserFailureReason } from '@/sources/browserReadGateway';

type BrowserMessage = {
  type?: string;
  id?: number;
  url?: string;
  userAgent?: string;
  challenge?: boolean;
  error?: string;
  httpErrorStatus?: number;
};

export type BrowserMessages = {
  'nodeseek-browser-fetch': BrowserMessage & { html?: string };
  'linuxdo-browser-fetch': BrowserMessage & {
    body?: string;
    failureReason?: LinuxDoHiddenBrowserFailureReason;
  };
};

function useBrowserMessage<Type extends keyof BrowserMessages>(
  type: Type,
  complete: (message: BrowserMessages[Type]) => void
) {
  return useCallback(
    (event: WebViewMessageEvent) => {
      try {
        const data = JSON.parse(event.nativeEvent.data) as BrowserMessages[Type];
        if (data.type !== type) return;
        const source = new URL(String(event.nativeEvent.url || ''));
        const payload = new URL(String(data.url || ''));
        if (source.protocol === 'https:' && source.origin === payload.origin) complete(data);
      } catch {
        // Ignore unrelated messages from the page.
      }
    },
    [complete, type]
  );
}

export function useHiddenBrowserFetchController({
  completeLinuxDoBrowserFetch,
  completeNodeSeekBrowserFetch
}: {
  completeLinuxDoBrowserFetch: (data: BrowserMessages['linuxdo-browser-fetch']) => void;
  completeNodeSeekBrowserFetch: (data: BrowserMessages['nodeseek-browser-fetch']) => void;
}) {
  const handleNodeSeekBrowserFetchMessage = useBrowserMessage('nodeseek-browser-fetch', completeNodeSeekBrowserFetch);
  const handleLinuxDoBrowserFetchMessage = useBrowserMessage('linuxdo-browser-fetch', completeLinuxDoBrowserFetch);
  return { handleLinuxDoBrowserFetchMessage, handleNodeSeekBrowserFetchMessage };
}

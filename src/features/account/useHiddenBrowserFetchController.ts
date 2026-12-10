import { useCallback } from 'react';
import type { WebViewMessageEvent } from 'react-native-webview';

function hasTrustedBrowserFetchMessageOrigin(sourceUrl: string | undefined, payloadUrl: string | undefined) {
  try {
    const source = new URL(String(sourceUrl || ''));
    const payload = new URL(String(payloadUrl || ''));
    return source.protocol === 'https:' && source.origin === payload.origin;
  } catch {
    return false;
  }
}

export function useHiddenBrowserFetchController({
  completeLinuxDoBrowserFetch,
  completeNodeSeekBrowserFetch
}: {
  completeLinuxDoBrowserFetch: (data: {
    type?: string;
    id?: number;
    url?: string;
    body?: string;
    userAgent?: string;
    challenge?: boolean;
    error?: string;
    failureReason?: 'content-too-large' | 'unreadable' | 'script-error' | 'network' | 'renderer' | 'canceled' | 'stale';
    httpErrorStatus?: number;
  }) => void;
  completeNodeSeekBrowserFetch: (data: {
    type?: string;
    id?: number;
    url?: string;
    html?: string;
    userAgent?: string;
    challenge?: boolean;
    error?: string;
  }) => void;
}) {
  const handleNodeSeekBrowserFetchMessage = useCallback(
    (event: WebViewMessageEvent) => {
      try {
        const data = JSON.parse(event.nativeEvent.data) as {
          type?: string;
          id?: number;
          url?: string;
          html?: string;
          userAgent?: string;
          challenge?: boolean;
          error?: string;
          failureReason?:
            'content-too-large' | 'unreadable' | 'script-error' | 'network' | 'renderer' | 'canceled' | 'stale';
          httpErrorStatus?: number;
        };
        if (
          data.type === 'nodeseek-browser-fetch' &&
          hasTrustedBrowserFetchMessageOrigin(event.nativeEvent.url, data.url)
        ) {
          completeNodeSeekBrowserFetch(data);
        }
      } catch {
        // Ignore unrelated messages from the page.
      }
    },
    [completeNodeSeekBrowserFetch]
  );

  const handleLinuxDoBrowserFetchMessage = useCallback(
    (event: WebViewMessageEvent) => {
      try {
        const data = JSON.parse(event.nativeEvent.data) as {
          type?: string;
          id?: number;
          url?: string;
          body?: string;
          userAgent?: string;
          challenge?: boolean;
          error?: string;
        };
        if (
          data.type === 'linuxdo-browser-fetch' &&
          hasTrustedBrowserFetchMessageOrigin(event.nativeEvent.url, data.url)
        ) {
          completeLinuxDoBrowserFetch(data);
        }
      } catch {
        // Ignore unrelated messages from the page.
      }
    },
    [completeLinuxDoBrowserFetch]
  );

  return {
    handleLinuxDoBrowserFetchMessage,
    handleNodeSeekBrowserFetchMessage
  };
}

import type { WebViewMessageEvent } from 'react-native-webview';

export function linuxDoWebViewMessage(url: string, fields: Record<string, unknown>) {
  return { nativeEvent: { url, data: JSON.stringify({ type: 'linuxdo-webview', ...fields }) } } as WebViewMessageEvent;
}

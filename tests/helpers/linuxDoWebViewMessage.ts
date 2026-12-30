import type { WebViewMessageEvent } from 'react-native-webview';

export function linuxDoWebViewMessage(url: string, fields: Record<string, unknown>) {
  return { nativeEvent: { url, data: JSON.stringify({ type: 'linuxdo-webview', ...fields }) } } as WebViewMessageEvent;
}

// The initial observation requests a fresh sample from the current main frame.
export function cdkReadyMessages(documentKey: string) {
  return [undefined, 1].map((verificationId) =>
    linuxDoWebViewMessage('https://cdk.linux.do', {
      documentKey,
      verificationId,
      status: 'logged-out',
      hasChallengeMarker: false
    })
  );
}

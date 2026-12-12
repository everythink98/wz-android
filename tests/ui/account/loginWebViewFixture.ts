import type { jest } from '@jest/globals';

type MockWebViewRecord = {
  props: Record<string, unknown>;
  injectJavaScript: jest.Mock<(script: string) => void>;
};

export function createLoginWebViewFixture() {
  const views = new Map<string, MockWebViewRecord>();

  function mount(testID: string, record: MockWebViewRecord) {
    views.set(testID, record);
    return () => {
      if (views.get(testID) === record) views.delete(testID);
    };
  }

  function emitWebViewMessage(
    testID: string,
    url: string,
    payload: Record<string, unknown>,
    record = views.get(testID)
  ) {
    if (!record) {
      throw new Error(`Expected mounted WebView "${testID}", mounted: [${[...views.keys()].join(', ')}]`);
    }
    const onMessage = record.props.onMessage as
      ((event: { nativeEvent: { data: string; url: string } }) => void) | undefined;
    if (!onMessage) {
      throw new Error(`WebView "${testID}" has no onMessage prop`);
    }
    onMessage({ nativeEvent: { url, data: JSON.stringify(payload) } });
  }

  function extractStage1Nonce(testID: string): string {
    const record = views.get(testID);
    if (!record) throw new Error(`Missing Stage 1 WebView ${testID}`);
    const html = String((record.props.source as { html?: string })?.html || '');
    const match = /const nonce = ("[^"]+")/.exec(html);
    if (!match) throw new Error(`Could not extract nonce from ${testID}`);
    return JSON.parse(match[1]) as string;
  }

  function extractStage2AttemptId(testID = 'stage2-clean-submit-webview'): string {
    const record = views.get(testID);
    if (!record) throw new Error(`Missing Stage 2 WebView ${testID}`);
    const html = String((record.props.source as { html?: string })?.html || '');
    const match = /attemptId:\s*("[^"]+")/.exec(html);
    if (!match) throw new Error(`Could not extract attemptId from ${testID}`);
    return JSON.parse(match[1]) as string;
  }

  return { views, mount, emitWebViewMessage, extractStage1Nonce, extractStage2AttemptId };
}

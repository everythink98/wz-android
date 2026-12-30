import type { WebViewMountRecord } from '../webViewMock';
import { act, fireEvent, type render } from '@testing-library/react-native';
import { LOGIN_FORM_ADAPTERS } from '../../../src/features/account/loginFormAdapters';
import type { SessionSite } from '@/domain/session/siteSessionState';

export function createLoginWebViewFixture() {
  const views = new Map<string, WebViewMountRecord>();

  function mount(testID: string, record: WebViewMountRecord) {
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

  async function submitFixtureCredentials(
    site: SessionSite,
    view: Awaited<ReturnType<typeof render>>,
    account: string
  ) {
    const origin = new URL(LOGIN_FORM_ADAPTERS[site].loginUrl).origin;
    await fireEvent.changeText(await view.findByTestId('custom-login-account-input'), account);
    await fireEvent.changeText(view.getByTestId('custom-login-secret-input'), 'fixture');
    if (site === 'linuxdo') await fireEvent.press(view.getByTestId('custom-login-submit-button'));
    const widget = site === 'linuxdo' ? 'popup-stage1-webview-hcaptcha' : 'inline-turnstile-webview';
    const nonce = extractStage1Nonce(widget);
    await act(async () =>
      emitWebViewMessage(widget, origin, {
        type: 'stage1-token',
        site,
        provider: site === 'linuxdo' ? 'hcaptcha' : 'turnstile',
        nonce,
        token: 'fixture',
        obtainedAt: Date.now()
      })
    );
    if (site !== 'linuxdo') await fireEvent.press(view.getByTestId('custom-login-submit-button'));
    await view.findByTestId('stage2-clean-submit-webview', { includeHiddenElements: true });
    const attemptId = extractStage2AttemptId();
    return async (result: Record<string, unknown>) =>
      act(async () =>
        emitWebViewMessage('stage2-clean-submit-webview', origin, {
          type: 'stage2-result',
          site,
          attemptId,
          writeSent: true,
          ...result
        })
      );
  }

  return { views, mount, emitWebViewMessage, extractStage1Nonce, extractStage2AttemptId, submitFixtureCredentials };
}

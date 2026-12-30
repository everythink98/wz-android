import type { render } from './render';
import type { ComposerHostMessage } from '@/ui/composer/structuredComposerBridge';

type Rendered = Awaited<ReturnType<typeof render>>;

export function initialDocumentJson(webView: ReturnType<Rendered['getByTestId']>) {
  const serialized = String(webView.props.source?.html ?? '').match(
    /id="composer-initial-document">([\s\S]*?)<\/script>/
  )?.[1];
  return { serialized, parsed: serialized ? JSON.parse(serialized) : null };
}

export function postedMessages(webView: ReturnType<Rendered['getByTestId']>) {
  return webView.props.postMessageMock.mock.calls.map(([raw]: [string]) => JSON.parse(raw));
}

export function composerHostMessages(view: Rendered): ComposerHostMessage[] {
  return postedMessages(view.getByTestId('structured-composer-webview', { includeHiddenElements: true }));
}

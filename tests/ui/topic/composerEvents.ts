import { expect, jest } from '@jest/globals';
import { UIManager } from 'react-native';
import { webViewMessage } from '../../helpers/nativeEvents';
import { act, fireEvent, waitFor, type render } from '../render';
import { composerHostMessages } from '../composerHostMessages';
import { nonEmptyRichSnapshot } from './replySnapshot';

type Rendered = Awaited<ReturnType<typeof render>>;

export function sendEditorMessage(webView: Parameters<typeof fireEvent>[0], type: string, payload: unknown) {
  return fireEvent(webView, 'message', webViewMessage({ type, payload }));
}

export async function bridge(view: Rendered, type: string, payload: unknown) {
  const documentEpoch = composerHostMessages(view).findLast((message) => message.type === 'INIT')?.payload
    .documentEpoch;
  await sendEditorMessage(view.getByTestId('structured-composer-webview', { includeHiddenElements: true }), type, {
    documentEpoch,
    ...(payload as object)
  });
}
export async function readyEditor(view: Rendered) {
  await fireEvent(view.getByTestId('structured-composer-webview', { includeHiddenElements: true }), 'loadEnd');
  await waitFor(() => expect(composerHostMessages(view).some((message) => message.type === 'INIT')).toBe(true));
  await bridge(view, 'READY', { revision: 0 });
}
export function snapshotRequest(view: Rendered) {
  const request = composerHostMessages(view).findLast((message) => message.type === 'REQUEST_SNAPSHOT');
  expect(request).toBeDefined();
  return request!;
}

export async function answerEditorSnapshot(
  view: Rendered,
  markdown: string,
  revision = 1,
  validationIssues: { code: string; message: string }[] = []
) {
  const request = snapshotRequest(view);
  await bridge(view, 'SNAPSHOT', {
    requestId: request.payload.requestId,
    snapshot: { ...nonEmptyRichSnapshot(revision, markdown), isEmpty: !markdown.trim(), validationIssues }
  });
}

// Capture every native callback before the first press can update the controls.
export function pressTogether(...controls: Parameters<typeof fireEvent>[0][]) {
  const clicks = controls.map((control) => control.props.onClick);
  return act(() => {
    const press = { target: 1, currentTarget: 1, nativeEvent: {} };
    for (const click of clicks) click(press);
  });
}

export function hostCommand(name: string, payload: Record<string, unknown> = {}) {
  return { type: 'COMMAND', payload: { name, ...payload } };
}

// The native completion must echo the original request ID.
export function latestKeyboardHide() {
  const command = jest
    .mocked(UIManager.dispatchViewManagerCommand)
    .mock.calls.findLast(([, name]) => name === 'hideKeyboard');
  if (!command) throw new Error('Expected an Android keyboard hide command.');
  const [tag, , args] = command;
  const requestId = args?.[0];
  if (
    typeof tag !== 'number' ||
    args?.length !== 1 ||
    typeof requestId !== 'number' ||
    !Number.isSafeInteger(requestId) ||
    requestId < 0
  )
    throw new Error('Invalid Android keyboard hide command.');
  return { tag, requestId };
}

import { webViewMessage } from '../../helpers/nativeEvents';
import { act, fireEvent } from '../render';

export function sendEditorMessage(webView: Parameters<typeof fireEvent>[0], type: string, payload: unknown) {
  return fireEvent(webView, 'message', webViewMessage({ type, payload }));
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

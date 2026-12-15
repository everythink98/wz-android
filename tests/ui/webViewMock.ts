import type { jest as JestGlobals } from '@jest/globals';
import type React from 'react';

type WebViewProps = Record<string, unknown>;
type InjectScript = (script: string) => void;
export type WebViewMountRecord = {
  injectJavaScript: JestGlobals.Mock<InjectScript>;
  props: WebViewProps;
};

export type WebViewMockHandle = {
  injectJavaScript?: InjectScript;
  postMessage?: (...args: unknown[]) => unknown;
  reload?: () => unknown;
  requestFocus?: () => unknown;
  stopLoading?: () => unknown;
};

export type WebViewMockOptions = {
  assignToken?: () => number;
  defaultTestID?: string;
  exposeMethodProps?: boolean;
  forwardProps?: boolean;
  handle?:
    | false
    | ((context: {
        injectJavaScript: JestGlobals.Mock<InjectScript>;
        testID: string | undefined;
      }) => WebViewMockHandle);
  onInjectJavaScript?: (script: string, testID: string) => void;
  onLayoutSync?: (testID: string, record: WebViewMountRecord) => void | (() => void);
  onMount?: (props: WebViewProps, testID: string | undefined) => void | (() => void);
  onMountLayout?: (testID: string) => void | (() => void);
  onRender?: (props: WebViewProps) => void;
  testID?: string;
};

export function createWebViewMock(options: WebViewMockOptions = {}) {
  const ReactModule = require('react') as typeof React;
  const { View } = require('react-native') as typeof import('react-native');
  const forwardProps = options.forwardProps ?? true;

  const WebView = ReactModule.forwardRef(function MockWebView(props: WebViewProps, ref: React.ForwardedRef<unknown>) {
    const resolvedTestID =
      options.testID ?? (typeof props.testID === 'string' && props.testID ? props.testID : options.defaultTestID);
    const stableTestID = resolvedTestID ?? '';

    const injectJavaScript = ReactModule.useMemo(
      () =>
        jest.fn((script: string) => {
          options.onInjectJavaScript?.(script, stableTestID);
        }) as unknown as JestGlobals.Mock<InjectScript>,
      [stableTestID]
    );
    const postMessage = ReactModule.useMemo(() => jest.fn(), []);
    const requestFocus = ReactModule.useMemo(() => jest.fn(), []);
    const reload = ReactModule.useMemo(() => jest.fn(), []);
    const stopLoading = ReactModule.useMemo(() => jest.fn(), []);

    const handle = ReactModule.useMemo<WebViewMockHandle | null>(
      () =>
        options.handle === false
          ? null
          : options.handle
            ? options.handle({ injectJavaScript, testID: resolvedTestID })
            : { injectJavaScript, postMessage, reload, requestFocus, stopLoading },
      [injectJavaScript, postMessage, reload, requestFocus, resolvedTestID, stopLoading]
    );
    ReactModule.useImperativeHandle(options.handle === false ? null : ref, () => handle, [handle]);

    const tokenRef = ReactModule.useRef(0);
    if (options.assignToken && tokenRef.current === 0) {
      tokenRef.current = options.assignToken();
    }

    options.onRender?.(props);

    ReactModule.useLayoutEffect(() => options.onMountLayout?.(stableTestID), [stableTestID]);
    ReactModule.useLayoutEffect(
      () => options.onLayoutSync?.(stableTestID, { injectJavaScript, props }),
      [injectJavaScript, props, stableTestID]
    );
    ReactModule.useEffect(() => options.onMount?.(props, resolvedTestID), []);

    const viewProps: WebViewProps = forwardProps ? { ...props } : {};
    if (resolvedTestID !== undefined) viewProps.testID = resolvedTestID;
    if (options.assignToken) viewProps.mockWebViewToken = tokenRef.current;
    if (options.exposeMethodProps) {
      viewProps.postMessageMock = postMessage;
      viewProps.requestFocusMock = requestFocus;
      viewProps.reloadMock = reload;
    }
    return ReactModule.createElement(View as React.ComponentType<WebViewProps>, viewProps);
  });

  return { WebView };
}

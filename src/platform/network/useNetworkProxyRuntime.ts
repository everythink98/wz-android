import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Platform } from 'react-native';
import { withNativeDiagnosticRequest } from '@/platform/diagnostics/diagnostics';
import { setDefaultAvatarFetcher } from '@/platform/media/avatarImages';
import { withNativeForumReadIntent } from './browserFetchIntent';
import { createNetworkProxySession } from './networkProxySession';
import {
  cancelRequestTimeoutForFallback,
  prepareDeferredRequestToSend,
  prepareRequestToSend,
  requestTimeoutMs,
  uploadTransportFromInit,
  type Fetcher
} from './request';
import { sendUploadViaXhr } from './uploadTransport';

export type { CurrentNetworkProxyStatus, NetworkReads } from './networkProxySession';

export function useNetworkProxyRuntime({
  notify,
  baseFetcher,
  decorateTransport
}: {
  notify: (message: string) => void;
  /** An isolated transport handles uploads too. Never escape it through a native XHR. */
  baseFetcher?: Fetcher;
  decorateTransport?: (transport: Fetcher) => Fetcher;
}) {
  const notifyRef = useRef(notify);
  const [session] = useState(() => createNetworkProxySession((message) => notifyRef.current(message)));
  const view = useSyncExternalStore(session.subscribe, session.getSnapshot);
  useEffect(() => {
    notifyRef.current = notify;
  }, [notify]);
  useLayoutEffect(() => session.start(), [session]);

  const transport = baseFetcher ?? fetch;
  const defaultTransport = useMemo(() => decorateTransport?.(transport) ?? transport, [transport, decorateTransport]);

  const networkProxyFetcher: Fetcher = useCallback(
    (input, init) => {
      const queuedAt = Date.now();
      return session.withReadyConnection((assertActive) => {
        const requestInit =
          Platform.OS === 'android'
            ? withNativeDiagnosticRequest(init, {
                networkType: session.actions.readCurrentNetworkProxyStatus().networkType,
                latencyMs: Math.max(0, Date.now() - queuedAt),
                timeoutMs: requestTimeoutMs(init)
              })
            : init;
        const withReadIntent = withNativeForumReadIntent(input, requestInit);
        const uploadSpec = baseFetcher ? undefined : uploadTransportFromInit(withReadIntent);
        if (uploadSpec) {
          const prepared = prepareDeferredRequestToSend(withReadIntent);
          const uploadTransport: Fetcher = (url, transportInit) =>
            sendUploadViaXhr(url, transportInit, uploadSpec, undefined, {
              onBeforeSend: () => {
                assertActive();
                prepared.commitBeforeSend();
                cancelRequestTimeoutForFallback(withReadIntent);
              }
            });
          const dispatch = decorateTransport ? decorateTransport(uploadTransport) : uploadTransport;
          return dispatch(input, prepared.init);
        }
        const preparedInit = prepareRequestToSend(withReadIntent);
        return defaultTransport(input, preparedInit);
      });
    },
    [baseFetcher, decorateTransport, defaultTransport, session]
  );

  useLayoutEffect(() => setDefaultAvatarFetcher(networkProxyFetcher), [networkProxyFetcher]);

  return { ...view, ...session.actions, networkProxyFetcher };
}

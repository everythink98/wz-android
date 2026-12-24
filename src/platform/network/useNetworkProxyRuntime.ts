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
  uploadTransportFromInit,
  type Fetcher
} from './request';
import { sendUploadViaXhr } from './uploadTransport';

export type { CurrentNetworkProxyStatus, NetworkReads } from './networkProxySession';

export function useNetworkProxyRuntime({
  notify,
  baseFetcher = fetch,
  decorateTransport
}: {
  notify: (message: string) => void;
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

  const defaultTransport = useMemo(
    () => (baseFetcher === fetch && decorateTransport ? decorateTransport(baseFetcher) : baseFetcher),
    [baseFetcher, decorateTransport]
  );

  const networkProxyFetcher: Fetcher = useCallback(
    async (input, init) => {
      const assertActive = session.captureRequestGuard();
      await session.actions.ensureNetworkProxyReady();
      assertActive();
      const requestInit = Platform.OS === 'android' ? withNativeDiagnosticRequest(init) : init;
      const withReadIntent = withNativeForumReadIntent(input, requestInit);
      const uploadSpec = baseFetcher === fetch ? uploadTransportFromInit(withReadIntent) : undefined;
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
    },
    [baseFetcher, decorateTransport, defaultTransport, session]
  );

  useEffect(() => setDefaultAvatarFetcher(networkProxyFetcher), [networkProxyFetcher]);

  return { ...view, ...session.actions, networkProxyFetcher };
}

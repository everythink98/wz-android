import { testAccountNavigation } from './testAccountNavigation';
import { expect, jest } from '@jest/globals';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import type { SessionSite } from '@/domain/session/siteSessionState';
import { useAccountRuntime } from '@/features/account/useAccountRuntime';
import type { CurrentNetworkProxyStatus } from '@/platform/network/useNetworkProxyRuntime';
import type { Fetcher } from '@/platform/network/request';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { createTheme, resolveReaderStyleSettings } from '@/ui/theme/tokens';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { render, waitFor } from '../render';
import { settleLocalIdentityRestore } from '../settleLocalIdentityRestore';

type RuntimeOptions = Parameters<typeof useAccountRuntime>[0];
type LoginOptions = Partial<
  Omit<
    RuntimeOptions,
    | 'fetcher'
    | 'notify'
    | 'openUser'
    | 'readerDataLoaded'
    | 'moreSectionActive'
    | 'loginNavigation'
    | 'nodeSeekRecoveryThreshold'
  >
>;

export const emptyJsonFetcher: Fetcher = async () => Response.json({});
export const systemProxy = {
  beforeRequest: async () => undefined,
  proxyEnabled: false,
  readCurrentNetworkProxyStatus: (): CurrentNetworkProxyStatus => ({
    mode: 'system',
    applyKind: 'applied',
    blockMessage: ''
  })
} satisfies Pick<RuntimeOptions, 'beforeRequest' | 'proxyEnabled' | 'readCurrentNetworkProxyStatus'>;

export function loginRuntimeDefaults() {
  return {
    ...systemProxy,
    ...testAccountNavigation,
    appActive: true,
    initialAuthDeepLinkSettled: true,
    loginNavigation: { linuxdo: () => true, nodeseek: () => true, yaohuo: () => true, nodeimage: () => true },
    nodeSeekRecoveryThreshold: 1,
    openUser: async () => undefined,
    readerDataLoaded: true,
    hasCommittedSourceSettings: true,
    webViewBlockMessage: ''
  } satisfies Partial<RuntimeOptions>;
}

export async function renderUnifiedRuntime(
  site: SessionSite,
  fetcher: Fetcher = emptyJsonFetcher,
  initialProps: LoginOptions = {},
  legacy?: { mode: 'light' | 'dark' }
) {
  const notify = jest.fn();
  let runtime!: ReturnType<typeof useAccountRuntime>;
  const visibleContentSources = initialProps.visibleContentSources ?? [site];
  // Legacy page controls read the latest proxy state through the same callback across rerenders.
  let latest = initialProps;
  const readLiveProxy = (): CurrentNetworkProxyStatus => ({
    mode: latest.proxyEnabled ? 'proxy' : 'system',
    applyKind: latest.webViewBlockMessage ? 'loading' : 'applied',
    blockMessage: latest.webViewBlockMessage ?? ''
  });
  function Harness(props: LoginOptions) {
    latest = props;
    runtime = useAccountRuntime({
      ...loginRuntimeDefaults(),
      ...props,
      appActive: props.appActive ?? true,
      visibleContentSources: props.visibleContentSources ?? visibleContentSources,
      fetcher,
      initialAuthDeepLinkSettled: props.initialAuthDeepLinkSettled ?? true,
      notify,
      beforeRequest: props.beforeRequest ?? systemProxy.beforeRequest,
      readCurrentNetworkProxyStatus: props.readCurrentNetworkProxyStatus ?? readLiveProxy,
      moreSectionActive: true,
      webViewBlockMessage: props.webViewBlockMessage ?? ''
    });
    if (!legacy) return runtime.hosts.element;
    const settings = resolveReaderStyleSettings({ ...createEmptyReaderData().settings, theme: legacy.mode });
    const theme = createTheme({ theme: legacy.mode });
    return <ReaderStyleProvider value={{ settings, theme }}>{runtime.hosts.element}</ReaderStyleProvider>;
  }
  const view = await settleLocalIdentityRestore(site, () =>
    render(<Harness {...initialProps} />, { wrapper: QueryTestWrapper })
  );
  await waitFor(() => expect(runtime.read.sessionsReady).toBe(true));
  return {
    view,
    runtime: () => runtime,
    notify,
    rerender: (nextProps: LoginOptions) => view.rerender(<Harness {...initialProps} {...nextProps} />)
  };
}

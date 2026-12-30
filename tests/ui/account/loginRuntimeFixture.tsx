import { testAccountNavigation } from './testAccountNavigation';
import { expect, jest } from '@jest/globals';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import type { SessionSite } from '@/domain/session/siteSessionState';
import { useAccountRuntime } from '@/features/account/useAccountRuntime';
import type { CurrentNetworkProxyStatus } from '@/platform/network/useNetworkProxyRuntime';
import type { Fetcher } from '@/platform/network/request';
import * as accountRead from '@/sources/accountRead';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { createTheme, resolveReaderStyleSettings } from '@/ui/theme/tokens';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { checkedAccountSnapshot } from '../../helpers/accountSessions';
import { act, render, waitFor } from '../render';
import { settleLocalIdentityRestore } from '../settleLocalIdentityRestore';

type RuntimeOptions = Parameters<typeof useAccountRuntime>[0];
type LoginOptions = Partial<
  Omit<
    RuntimeOptions,
    | 'fetcher'
    | 'notify'
    | 'openUser'
    | 'readerDataLoaded'
    | 'isMoreSectionActive'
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

export function linuxDoSnapshot(username = 'alice') {
  return checkedAccountSnapshot('linuxdo', {
    source: 'linuxdo',
    id: username,
    username,
    url: 'https://linux.do/u/' + username
  });
}

// Deliver a new identity through account reconciliation, including invalidation of in-flight reads.
export async function switchLinuxDoAccount(runtime: ReturnType<typeof useAccountRuntime>, username: string) {
  const read = jest
    .spyOn(accountRead, 'readAccountStatus')
    .mockResolvedValueOnce({ session: linuxDoSnapshot(username) });
  try {
    const status = runtime.hosts.element.props.status;
    await status.probeAccountStatus('linuxdo');
    expect(status.readAccountSessionSnapshot('linuxdo').currentUser?.username).toBe(username);
  } finally {
    read.mockRestore();
  }
}

// Signed-in scenarios start after the current session has verified the seeded user.
export async function confirmFixtureAccounts(
  runtime: () => ReturnType<typeof useAccountRuntime>,
  ...sites: SessionSite[]
) {
  for (const site of sites) {
    const { currentUser } = runtime().read.accountSessionViewModels[site];
    if (!currentUser) throw new Error(`Expected a restored ${site} user`);
    const read = jest.spyOn(accountRead, 'readAccountStatus').mockResolvedValueOnce({
      session: checkedAccountSnapshot(site, currentUser)
    });
    try {
      await act(async () => {
        await expect(runtime().read.checkRestoredAccount(site)).resolves.toMatchObject({ status: 'same' });
      });
      await waitFor(() => expect(runtime().read.accountSessionViewModels[site].hasConfirmedAccount).toBe(true));
    } finally {
      read.mockRestore();
    }
  }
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
      isMoreSectionActive: () => true,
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

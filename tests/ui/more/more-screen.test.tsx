import { nativeHostMocks } from '../nativeHostMocks';
import { plansFor } from '../../helpers/readPlans';
import {
  createLoggedInSession,
  authenticatedReadPlan,
  confirmedSessionSnapshot,
  projectTestAccountSessions,
  createSiteSessionStates
} from '../../helpers/accountSessions';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { pressLabels, pressTestIds, act, fireEvent, render, waitFor, within } from '../render';
import { hideAndroidKeyboard, showAndroidKeyboard } from '../androidKeyboard';
import { actAndWait } from '../../helpers/actAndWait';

import { useDiagnosticLogController } from '@/features/more/useDiagnosticLogController';
import { useReaderRuntime } from '@/app/useReaderRuntime';
import * as diagnosticFileStore from '@/platform/diagnostics/diagnosticFileStore';
import * as journal from '@/platform/diagnostics/nativeDiagnosticJournal';
import React, { type ComponentProps, Profiler, useLayoutEffect, useState } from 'react';
import { createRoot } from 'test-renderer';
import { DeviceEventEmitter, Keyboard, Linking, NativeModules, StyleSheet, Text } from 'react-native';
import { AppDialog } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import * as SecureStore from 'expo-secure-store';
import * as Clipboard from 'expo-clipboard';
import { emptyCredentialSummaries } from '@/platform/storage/credentialVault';
import { clearNodeImageApiKey, NODEIMAGE_API_KEY_STORAGE_KEY } from '@/platform/storage/nodeImageCredentials';
import * as networkProxy from '@/platform/network/networkProxy';
import type { DohOptions, DohService } from '@/platform/network/dohSettings';
import { useNetworkProxyRuntime } from '@/platform/network/useNetworkProxyRuntime';
import { morePanelFixture } from './morePanelFixture';
import { MoreScreen as MoreScreenView } from '@/features/more/MoreScreen';
import { AccountOverviewPanel } from '@/features/more/components/AccountOverviewPanel';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';
import { QueryClientProvider } from '@tanstack/react-query';
import { createAppQueryClient } from '@/platform/query/serverState';
import { resolveForumReadPlan } from '@/domain/forum/readPlan';
import type { NodeSeekAccountOverview, NodeSeekAttendanceBoard } from '@/domain/forum/accountData';
import { LinuxDoCreditError } from '@/domain/forum/linuxDoCredit';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { buildDiscourseLevelProfileFromSummary } from '@/sources/discourse/level';
import { parseLinuxDoConnectProgress } from '@/sources/linuxdo/connectLevel';
import { linuxDoConnectHtml } from '../../fixtures/linuxDoConnectEvidence';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';

import {
  createEmptyReaderState,
  projectReaderCommand,
  type ReaderChange,
  type ReaderCommand
} from '@/domain/reader/readerRecordState';
import { NavigationContainer } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import type { MainTabParamList, RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { navigationRef } from '@/app/appNavigation';
import { useAppDeepLinkNavigation } from '@/app/useAppDeepLinkNavigation';
import { MoreRoute } from '@/features/more/MoreRoute';
import * as nodeSeekPanels from '@/features/more/components/NodeSeekServicesPanel';

import { ReadingSettingsRoute } from '@/features/more/ReadingSettingsRoute';
import { MoreRouteRuntimeProvider, type MoreRouteRuntimeValue } from '@/features/more/MoreRouteRuntime';
import type { LocalReaderFont } from '@/domain/reader/readerFonts';
import { downloadableReaderFonts } from '@/platform/storage/readerFonts';
import { localReaderFontRegistration } from '@/ui/theme/useReaderFonts';
import { NetworkSettingsRoute } from '@/features/more/NetworkSettingsRoute';
import { useNodeSeekCheckInController } from '@/features/account/useNodeSeekCheckInController';
import { prepareRequestToSend, type Fetcher } from '@/platform/network/request';
import { CURRENT_APP_VERSION, CURRENT_ANDROID_VERSION_CODE, appUpdateProgress } from '@/platform/update/appUpdate';
import { createAppUpdateProgress } from '@/platform/update/appUpdateOperation';
import { capturePress, layoutEvent } from '../../helpers/nativeEvents';
import {
  ancestor,
  expectCalledOnce,
  expectLabels,
  expectNoCalls,
  expectNoLabels,
  expectNoTexts,
  expectTexts
} from '../checks';
import { createTestTopic } from '../../helpers/topicFixtures';

const mockLoadSourceSettings = jest.fn<() => Promise<ReturnType<typeof createEmptyReaderState>>>();
const mockCommitSourceSettings = jest.fn<(command: ReaderCommand) => Promise<ReaderChange>>();
jest.mock('@/platform/storage/readerDataStore', () => ({
  loadReaderState: () => mockLoadSourceSettings(),
  subscribeReaderStorageFreeze: () => jest.fn(),
  commitReaderCommand: (command: ReaderCommand) => mockCommitSourceSettings(command)
}));

const mockSaveBackupDocument =
  jest.fn<(name: string, json: string) => Promise<{ status: 'saved'; byteCount: number }>>();
const mockReadBackupDocument = jest.fn<(uri: string, maxBytes: number) => Promise<string>>();
const mockChooseBackupDocument = jest.fn<() => Promise<{ canceled: false; assets: { uri: string; size: number }[] }>>();
const mockInstallFont = jest.fn<() => Promise<LocalReaderFont>>();
const moreQueryClients = new Set<ReturnType<typeof createAppQueryClient>>();
const pendingCleanups: (() => void)[] = [];

function createMoreTestQueryClient() {
  const client = createAppQueryClient();
  moreQueryClients.add(client);
  return client;
}

function onCleanup(callback: () => void) {
  pendingCleanups.push(callback);
}

function spyAlert() {
  return jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
}

function findAlertAction(
  alertSpy: jest.SpiedFunction<typeof AppDialog.show>,
  match: (button: NonNullable<Parameters<typeof AppDialog.show>[2]>[number]) => boolean
): (() => void) | undefined {
  const onPress = alertSpy.mock.calls.at(-1)?.[2]?.find(match)?.onPress;
  return onPress ? () => onPress() : undefined;
}

function spyMeasureInWindow(x: number, y: number, width: number, height: number) {
  return jest.spyOn(nativeHostMocks.view, 'measureInWindow').mockImplementation((callback) => {
    callback(x, y, width, height);
  });
}

afterEach(() => {
  while (pendingCleanups.length > 0) pendingCleanups.pop()?.();
  for (const client of moreQueryClients) client.clear();
  moreQueryClients.clear();
  mockInstallFont.mockReset();
  jest.restoreAllMocks();
});

jest.mock('@/platform/storage/readerFonts', () => ({
  ...jest.requireActual<typeof import('@/platform/storage/readerFonts')>('@/platform/storage/readerFonts'),
  listLocalReaderFonts: async () => [],
  downloadReaderFont: () => mockInstallFont()
}));
jest.mock('expo', () => {
  const actual = jest.requireActual<typeof import('expo')>('expo');
  return {
    ...actual,
    requireOptionalNativeModule: (name: string) =>
      name === 'BackupExport'
        ? { saveBackupDocument: mockSaveBackupDocument, readBackupDocument: mockReadBackupDocument }
        : actual.requireOptionalNativeModule(name)
  };
});
jest.mock('expo-document-picker', () => ({ getDocumentAsync: () => mockChooseBackupDocument() }));

describe('diagnostic export observation lifetime', () => {
  const diagnosticOptions = (notify: (message: string) => void) => ({
    getCurrentScreen: () => 'more' as const,
    metadata: { appVersion: 'fixture', versionCode: 1 },
    notify
  });

  it.each(['success', 'failure'] as const)(
    'keeps one real diagnostic job through StrictMode and settles its current %s observation',
    async (outcome) => {
      const pending = Promise.withResolvers<void>();
      const exported = jest.spyOn(diagnosticFileStore, 'exportDiagnosticLog').mockReturnValue(pending.promise);
      const notify = jest.fn();
      const latestNotify = jest.fn();
      let controller!: ReturnType<typeof useDiagnosticLogController>;
      let result!: Promise<void>;
      let setups = 0;
      function Harness({ notice }: { notice: (message: string) => void }) {
        const value = useDiagnosticLogController(diagnosticOptions(notice));
        useLayoutEffect(() => {
          controller = value;
        });
        useLayoutEffect(() => {
          setups += 1;
          if (setups === 1) result = controller.exportDiagnosticLogFile();
        }, []);
        return null;
      }
      const root = createRoot({ isStrictMode: true });
      try {
        await act(async () => root.render(<Harness notice={notify} />));
        expect(setups).toBe(2);
        expect(controller.diagnosticBusy).toBe(true);
        await actAndWait(() => controller.exportDiagnosticLogFile());
        expect(exported).toHaveBeenCalledTimes(1);
        await act(async () => root.render(<Harness notice={latestNotify} />));
        await act(async () => {
          if (outcome === 'success') pending.resolve();
          else pending.reject(new Error('current diagnostic failure'));
          await result;
        });
        expect(exported).toHaveBeenCalledWith({ appVersion: 'fixture', versionCode: 1, currentScreen: 'more' });
        expect(latestNotify).toHaveBeenCalledTimes(1);
        expect(latestNotify).toHaveBeenCalledWith(
          outcome === 'success' ? '诊断日志已生成' : 'current diagnostic failure'
        );
        expect(notify).not.toHaveBeenCalled();
        expect(controller.diagnosticBusy).toBe(false);
      } finally {
        pending.resolve();
        await act(async () => root.unmount());
      }
    }
  );
});

let mockDeferScheduleOnRN = false;
let mockDeferredRNCalls: (() => unknown)[] = [];
let mockScreenReaderChangeListener: ((enabled: boolean) => void) | undefined;
let mockScreenReaderInitialState: boolean | null | 'reject' = false;
const mockScheduleOnRN = jest.fn((callback: (...args: unknown[]) => unknown, ...args: unknown[]) => callback(...args));
const mockAccessibilitySubscriptionRemove = jest.fn();
const mockIsScreenReaderEnabled = jest.fn(() => {
  if (mockScreenReaderInitialState === null) return new Promise<boolean>(() => undefined);
  if (mockScreenReaderInitialState === 'reject') return Promise.reject(new Error('AccessibilityInfo unavailable'));
  return Promise.resolve(mockScreenReaderInitialState);
});
const mockAccessibilityAddEventListener = jest.fn((event: string, listener: (enabled: boolean) => void) => {
  if (event === 'screenReaderChanged') mockScreenReaderChangeListener = listener;
  return { remove: mockAccessibilitySubscriptionRemove };
});

beforeEach(() => {
  mockDeferScheduleOnRN = false;
  mockDeferredRNCalls = [];
  mockScreenReaderChangeListener = undefined;
  mockScreenReaderInitialState = false;
  mockScheduleOnRN.mockClear();
  mockAccessibilitySubscriptionRemove.mockClear();
  mockIsScreenReaderEnabled.mockClear();
  mockAccessibilityAddEventListener.mockClear();
});

jest.mock('react-native', () => {
  const actual = jest.requireActual('react-native') as typeof import('react-native');
  const accessibilityInfo = {
    ...actual.AccessibilityInfo,
    addEventListener: (event: string, listener: (enabled: boolean) => void) =>
      mockAccessibilityAddEventListener(event, listener),
    isScreenReaderEnabled: () => mockIsScreenReaderEnabled()
  };
  return new Proxy(actual, {
    get(target, property, receiver) {
      return property === 'AccessibilityInfo' ? accessibilityInfo : Reflect.get(target, property, receiver);
    }
  });
});

jest.mock('react-native-reanimated', () =>
  require('../reanimatedMock').createReanimatedMock({
    base: 'mock',
    sharedValue: 'setter'
  })
);

jest.mock('react-native-gesture-handler', () => {
  const ReactModule = require('react') as typeof React;
  return {
    usePanGesture: (config: Record<string, unknown>) => ({
      handlers: {
        gestureEnabled: config.enabled,
        gestureRunsOnJS: config.runOnJS === true,
        onGestureFinalize: config.onFinalize,
        onGestureStart: config.onActivate,
        onGestureUpdate: config.onUpdate
      }
    }),
    GestureDetector: ({
      children,
      gesture
    }: {
      children: React.ReactElement<Record<string, unknown>>;
      gesture: { handlers?: Record<string, unknown> };
    }) => ReactModule.cloneElement(children, gesture.handlers || {}),
    ScrollView: require('react-native').ScrollView
  };
});

jest.mock('react-native-worklets', () => ({
  ...(jest.requireActual('react-native-worklets') as Record<string, unknown>),
  scheduleOnRN: (callback: (...args: unknown[]) => unknown, ...args: unknown[]) =>
    mockScheduleOnRN(() => {
      if (mockDeferScheduleOnRN) {
        mockDeferredRNCalls.push(() => callback(...args));
        return;
      }
      return callback(...args);
    })
}));

type MoreRenderView = Awaited<ReturnType<typeof render>>;
type SessionStates = ReturnType<typeof createSiteSessionStates>;
type SessionSite = keyof SessionStates;
type LoggedInUsers = { [K in SessionSite]?: NonNullable<SessionStates[K]['currentUser']> };

const { readerData, styles: defaultMoreStyles } = morePanelFixture();
const sessionViewModels = projectTestAccountSessions(createSiteSessionStates());

function linuxDoUser(
  id = 'alice',
  extra: Omit<Partial<NonNullable<SessionStates['linuxdo']['currentUser']>>, 'source'> = {}
) {
  return { source: 'linuxdo' as const, id, username: id, url: `https://linux.do/u/${id}`, ...extra };
}

function nodeSeekUser(
  id = '42',
  extra: Omit<Partial<NonNullable<SessionStates['nodeseek']['currentUser']>>, 'source'> = {}
) {
  return {
    source: 'nodeseek' as const,
    id,
    username: 'alice',
    url: `https://www.nodeseek.com/space/${id}`,
    ...extra
  };
}

function loggedInSiteSession<S extends SessionSite>(
  site: S,
  currentUser: NonNullable<SessionStates[S]['currentUser']>
): SessionStates[S] {
  return createLoggedInSession(site, { currentUser }) as SessionStates[S];
}

function loggedInSessions(users: LoggedInUsers) {
  return projectTestAccountSessions(
    createSiteSessionStates({
      ...(users.nodeseek ? { nodeseek: loggedInSiteSession('nodeseek', users.nodeseek) } : {}),
      ...(users.linuxdo ? { linuxdo: loggedInSiteSession('linuxdo', users.linuxdo) } : {}),
      ...(users.yaohuo ? { yaohuo: loggedInSiteSession('yaohuo', users.yaohuo) } : {})
    })
  );
}

const authorizedLinuxDoSessions = loggedInSessions({ linuxdo: linuxDoUser('alice', { displayName: 'Alice' }) });

function MoreScreen(props: ComponentProps<typeof MoreScreenView>) {
  const [contentSourcesExpanded, setContentSourcesExpanded] = useState(props.contentSourcesExpanded);
  const [queryClient] = useState(createMoreTestQueryClient);
  return (
    <QueryClientProvider client={queryClient}>
      <MoreScreenView
        {...props}
        contentSourcesExpanded={contentSourcesExpanded}
        onContentSourcesExpandedChange={setContentSourcesExpanded}
      />
    </QueryClientProvider>
  );
}

const INITIAL_SOURCE_ORDER = ['v2ex', 'linuxdo', 'nodeseek', 'yaohuo'] as const;
const ROTATED_SOURCE_ORDER = ['linuxdo', 'nodeseek', 'yaohuo', 'v2ex'] as const;
const SOURCE_DISPLAY_NAMES = { v2ex: 'V2EX', linuxdo: 'linux.do', nodeseek: 'NodeSeek', yaohuo: '妖火' } as const;
type SourceOrderKey = (typeof INITIAL_SOURCE_ORDER)[number];

function dropV2ex(target: SourceOrderKey, order: readonly SourceOrderKey[] = INITIAL_SOURCE_ORDER) {
  return { kind: 'drop-source', source: 'v2ex', target, fromOrder: [...order] };
}

function sourceSwitchLabels(order: readonly SourceOrderKey[] = INITIAL_SOURCE_ORDER) {
  return order.map((source) => `${SOURCE_DISPLAY_NAMES[source]} 内容源开关`);
}

function sourceDragHandleLabels(order: readonly SourceOrderKey[]) {
  return order.map(
    (source, index) => `拖动排序：${SOURCE_DISPLAY_NAMES[source]}，第 ${index + 1} 项，共 ${order.length} 项`
  );
}

function contentSourcesFor(order: readonly SourceOrderKey[], enabled = true) {
  return order.map((source) => ({ source, enabled }));
}

function measureSourceRow(view: MoreRenderView, source: string, index: number) {
  return fireEvent(view.getByTestId(`content-source-row-${source}`), 'layout', layoutEvent(300, 56, index * 56));
}

async function measureSourceRows(view: MoreRenderView, sources: readonly string[] = INITIAL_SOURCE_ORDER) {
  for (const [index, source] of sources.entries()) await measureSourceRow(view, source, index);
}

async function renderMeasuredContentSources(
  options: {
    expanded?: boolean;
    flush?: boolean;
  } = {}
) {
  const updateSettings = jest.fn();
  const expanded = options.expanded ?? true;
  const view = await render(contentSourceScreen(updateSettings, { expanded }));
  if (!expanded) await fireEvent.press(view.getByLabelText('展开内容源'));
  if (options.flush) await act(async () => undefined);
  await measureSourceRows(view);
  function showOrder(order: readonly SourceOrderKey[]) {
    return view.rerender(contentSourceScreen(updateSettings, { expanded, contentSources: contentSourcesFor(order) }));
  }
  return { view, updateSettings, showOrder };
}

async function flushDeferredRNCalls() {
  mockDeferScheduleOnRN = false;
  await act(async () => {
    for (const run of mockDeferredRNCalls.splice(0)) run();
  });
}

async function dragHandle(
  handle: ReturnType<MoreRenderView['getByLabelText']>,
  translationY: number,
  { canceled = false, finalize = true }: { canceled?: boolean; finalize?: boolean } = {}
) {
  await act(async () => {
    handle.props.onGestureStart({ translationY: 0 });
    handle.props.onGestureUpdate({ translationY });
    if (finalize) handle.props.onGestureFinalize({ canceled });
  });
}

function getSourceSwitches(view: MoreRenderView) {
  return view
    .getAllByRole('switch')
    .filter((control) => String(control.props.accessibilityLabel).endsWith('内容源开关'));
}

function getSourceSwitchLabels(view: MoreRenderView) {
  return getSourceSwitches(view).map((control) => control.props.accessibilityLabel);
}

function getSourceDragHandleLabels(view: MoreRenderView) {
  return view
    .getAllByRole('button')
    .filter((control) => String(control.props.accessibilityLabel).startsWith('拖动排序：'))
    .map((control) => control.props.accessibilityLabel);
}

function expectIdentityRowTransforms(view: MoreRenderView, sources: readonly string[] = INITIAL_SOURCE_ORDER) {
  for (const source of sources) {
    expect(StyleSheet.flatten(view.getByTestId(`content-source-row-${source}`).props.style)).toHaveProperty(
      'transform',
      []
    );
  }
}

async function renderPersistedContentSources(failFirst = false) {
  const notify = jest.fn<(message: string) => void>();
  let stored = createEmptyReaderState();
  let writes = 0;
  let settled = Promise.resolve();
  mockLoadSourceSettings.mockResolvedValue(stored);
  mockCommitSourceSettings.mockReset();
  mockCommitSourceSettings.mockImplementation((command) => {
    const operation = settled.then(() => {
      if (++writes === 1 && failFirst) throw new Error('设置写入未完成');
      stored = projectReaderCommand(stored, command);
      return { membership: [], counts: {}, changed: [], settings: stored.settings };
    });
    settled = operation.then(
      () => undefined,
      () => undefined
    );
    return operation;
  });

  function ContentSourceReader() {
    const reader = useReaderRuntime({ notify });
    return reader.readerStatus === 'ready' ? (
      <MoreScreen
        {...moreProps({
          contentSourcesExpanded: true,
          utilities: { settings: { value: reader.readerData.settings, update: reader.updateSettings } }
        })}
      />
    ) : null;
  }
  const client = createMoreTestQueryClient();
  const view = await render(
    <QueryClientProvider client={client}>
      <ContentSourceReader />
    </QueryClientProvider>
  );
  return { view, notify, storedSources: () => stored.settings.contentSources };
}

describe('content source settings persisted through ReaderRuntime', () => {
  it.each([false, true])('keeps queued switches independent when the first save fails: %s', async (failFirst) => {
    const { view, storedSources, notify } = await renderPersistedContentSources(failFirst);
    const labels = ['V2EX', 'linux.do', 'NodeSeek', '妖火'];
    await view.findByLabelText('V2EX 内容源开关');
    const changes = labels.map((label) => view.getByLabelText(`${label} 内容源开关`).props.onChange);
    await act(async () => {
      for (const change of changes) change({ nativeEvent: { value: false } });
    });
    expect(mockCommitSourceSettings).toHaveBeenCalledTimes(4);
    expect(storedSources().map(({ enabled }) => enabled)).toEqual([failFirst, false, false, false]);
    expect(labels.map((label) => view.getByLabelText(`${label} 内容源开关`).props.value)).toEqual([
      failFirst,
      false,
      false,
      false
    ]);
    if (failFirst) expect(notify).toHaveBeenCalledWith('设置写入未完成');
    else expect(notify).not.toHaveBeenCalled();
  });

  it('moves the source named by a queued TalkBack action after another move changes its position', async () => {
    mockScreenReaderInitialState = true;
    const { view, storedSources } = await renderPersistedContentSources();
    const v2ex = await view.findByLabelText('拖动排序：V2EX，第 1 项，共 4 项');
    const queuedMove = view.getByLabelText('拖动排序：linux.do，第 2 项，共 4 项').props.onAccessibilityAction;
    await fireEvent(v2ex, 'accessibilityAction', { nativeEvent: { actionName: 'moveDown' } });
    await waitFor(() => expect(view.getByLabelText('拖动排序：linux.do，第 1 项，共 4 项')).toBeTruthy());
    await act(async () => {
      queuedMove({ nativeEvent: { actionName: 'moveDown' } });
    });
    expect(mockCommitSourceSettings).toHaveBeenCalledTimes(2);
    expect(storedSources().map(({ source }) => source)).toEqual(['v2ex', 'linuxdo', 'nodeseek', 'yaohuo']);
  });
});

type MoreScreenProps = ComponentProps<typeof MoreScreen>;
const openReleaseNoteLink = jest.fn<(href: string) => void>();
type MoreAccount = MoreScreenProps['account'];
type AccountCenter = MoreAccount['center'];
type PartialSections<T> = { [K in keyof T]?: Partial<T[K]> };
type MoreScreenOverrides = {
  contentSourcesExpanded?: boolean;
  account?: Partial<Pick<MoreAccount, 'active' | 'enabledSessionSources'>> & {
    read?: Omit<Partial<MoreAccount['read']>, 'gateway'> & { gateway?: Partial<MoreAccount['read']['gateway']> };
    center?: Partial<Pick<AccountCenter, 'openCredits' | 'openLinuxDoCredit' | 'command'>> &
      PartialSections<
        Pick<AccountCenter, 'linuxDoCredit' | 'credentials' | 'linuxDoLevel' | 'nodeImageKey' | 'nodeSeek'>
      >;
    surfaces?: Partial<MoreAccount['surfaces']>;
  };
  update?: Partial<MoreScreenProps['update']>;
  utilities?: PartialSections<MoreScreenProps['utilities']>;
};

function emptyNodeSeekAttendanceBoard(userId = '42'): NodeSeekAttendanceBoard {
  return { source: 'nodeseek', userId, list: [], record: null, order: null, total: 0 };
}

function blockedReadPlan(reason: 'login-required' | 'source-disabled'): MoreAccount['read']['gateway']['getReadPlan'] {
  return (source, operation) => ({
    source,
    operation,
    state: 'blocked',
    sessionEpoch: 0,
    reason,
    cacheScope: `blocked:${reason}`
  });
}

function createUpdateInfo(
  overrides: Partial<NonNullable<MoreScreenProps['update']['info']>> = {}
): NonNullable<MoreScreenProps['update']['info']> {
  const version = overrides.version ?? '9.0.0';
  return {
    version,
    versionName: version,
    versionCode: CURRENT_ANDROID_VERSION_CODE + 1,
    packageName: 'com.everythink.wzandroid',
    sha256: 'a'.repeat(64),
    signerSha256: 'b'.repeat(64),
    apkUrl: `https://github.com/everythink98/wz-android/releases/download/v${version}/app-arm64-v8a-release.apk`,
    notes: '',
    ...overrides
  };
}

function createAccountOverviewData(
  overrides: Partial<ComponentProps<typeof AccountOverviewPanel>['data']> = {}
): ComponentProps<typeof AccountOverviewPanel>['data'] {
  return {
    profile: undefined,
    overview: undefined,
    board: undefined,
    boardBusy: false,
    boardError: null,
    busy: false,
    error: null,
    refresh: async () => undefined,
    retryOverview: async () => undefined,
    retryAttendance: async () => undefined,
    ...overrides
  };
}

function linuxDoBalance(availableBalance: string, pendingBalance: string) {
  return jest.fn<MoreAccount['read']['gateway']['getLinuxDoCreditAccount']>(async () => ({
    userId: '7',
    username: 'alice',
    availableBalance,
    pendingBalance
  }));
}

function linuxDoProps(
  linuxDoLevel: Partial<AccountCenter['linuxDoLevel']> = {},
  gateway?: Partial<MoreAccount['read']['gateway']>
) {
  return moreProps({
    account: {
      enabledSessionSources: ['linuxdo'],
      read: { sessions: authorizedLinuxDoSessions, gateway },
      center: { linuxDoLevel }
    }
  });
}

function nodeSeekProps(user: ReturnType<typeof nodeSeekUser>, reads: Partial<MoreAccount['read']['gateway']>) {
  const gateway = { getReadPlan: authenticatedReadPlan(), ...reads };
  const sessions = loggedInSessions({ nodeseek: user });
  return moreProps({ account: { read: { sessions, gateway } } });
}

function moreScreen(overrides?: MoreScreenOverrides) {
  return <MoreScreen {...moreProps(overrides)} />;
}

function renderMore(overrides?: MoreScreenOverrides, options?: Parameters<typeof render>[1]) {
  return render(moreScreen(overrides), options);
}

function withAccount(props: MoreScreenProps, overrides: NonNullable<MoreScreenOverrides['account']>): MoreScreenProps {
  const { read, center, surfaces, ...rest } = overrides;
  const { gateway, ...readRest } = read ?? {};
  const { linuxDoCredit, credentials, linuxDoLevel, nodeImageKey, nodeSeek, ...centerRest } = center ?? {};
  return {
    ...props,
    account: {
      ...props.account,
      ...rest,
      read: {
        ...props.account.read,
        ...readRest,
        gateway: {
          ...props.account.read.gateway,
          ...(gateway?.getReadPlan ? { getReadPlans: plansFor(gateway.getReadPlan) } : {}),
          ...gateway
        }
      },
      center: {
        ...props.account.center,
        ...centerRest,
        linuxDoCredit: { ...props.account.center.linuxDoCredit, ...linuxDoCredit },
        credentials: { ...props.account.center.credentials, ...credentials },
        linuxDoLevel: { ...props.account.center.linuxDoLevel, ...linuxDoLevel },
        nodeImageKey: { ...props.account.center.nodeImageKey, ...nodeImageKey },
        nodeSeek: { ...props.account.center.nodeSeek, ...nodeSeek }
      },
      surfaces: { ...props.account.surfaces, ...surfaces }
    }
  };
}

function accountScreen(props: MoreScreenProps, overrides: NonNullable<MoreScreenOverrides['account']>) {
  return <MoreScreen {...withAccount(props, overrides)} />;
}
function contentSourceScreen(
  update: MoreScreenProps['utilities']['settings']['update'],
  options: {
    contentSources?: typeof readerData.settings.contentSources;
    expanded?: boolean;
    readerStatus?: MoreScreenProps['utilities']['backup']['readerStatus'];
  } = {}
) {
  return moreScreen({
    contentSourcesExpanded: options.expanded ?? true,
    utilities: {
      ...(options.readerStatus ? { backup: { readerStatus: options.readerStatus } } : {}),
      settings: {
        update,
        ...(options.contentSources ? { value: { ...readerData.settings, contentSources: options.contentSources } } : {})
      }
    }
  });
}

function unavailableRead(message: string) {
  return async () => {
    throw new Error(message);
  };
}

function moreProps(overrides: MoreScreenOverrides = {}): MoreScreenProps {
  const base: MoreScreenProps = {
    account: {
      active: true,
      enabledSessionSources: ['nodeseek', 'linuxdo', 'yaohuo'],
      read: {
        gateway: {
          getReadPlan: blockedReadPlan('login-required'),
          getReadPlans: plansFor(blockedReadPlan('login-required')),
          getUserDetails: unavailableRead('资料未提供'),
          getNodeSeekAccountOverview: unavailableRead('资料未提供'),
          getYaohuoAccountOverview: unavailableRead('资料未提供'),
          getNodeSeekAttendanceBoard: unavailableRead('签到状态未提供'),
          getNodeSeekCredits: unavailableRead('流水未提供'),
          getNodeSeekStardustCredits: unavailableRead('星辰流水未提供'),
          getLinuxDoCreditAccount: unavailableRead('LDC 余额未提供'),
          getLinuxDoCreditTransactions: unavailableRead('LDC 明细未提供')
        },
        sessions: sessionViewModels,
        checkRestoredAccount: jest.fn<MoreAccount['read']['checkRestoredAccount']>(),
        statusBusy: false
      },
      center: {
        openCredits: jest.fn(),
        openLinuxDoStore: jest.fn(),
        openLinuxDoCredit: jest.fn(),
        linuxDoCredit: { open: jest.fn<() => void>(), connectSilently: jest.fn<() => void>(), busy: false },
        command: jest.fn<AccountCenter['command']>(async (command) => {
          if (command.type === 'refresh')
            await Promise.all(
              (['nodeseek', 'linuxdo', 'yaohuo'] as const).map((site) => command.onSiteChecked?.(site))
            );
        }),
        credentials: { summaries: emptyCredentialSummaries(), pendingFillSite: null },
        linuxDoLevel: { busy: false, error: '', profile: null, refresh: jest.fn() },
        nodeImageKey: {
          authorize: jest.fn(),
          authorized: false,
          busy: false,
          clear: jest.fn(),
          save: jest.fn(async () => false),
          saved: false
        },
        nodeSeek: { busy: false, state: { kind: 'idle' }, observeBoard: jest.fn(), checkIn: jest.fn() }
      },
      surfaces: { closeAll: jest.fn(), linuxdo: false, nodeseek: false, yaohuo: false }
    },
    contentSourcesExpanded: overrides.contentSourcesExpanded ?? false,
    onContentSourcesExpandedChange: jest.fn(),
    update: {
      phase: 'idle',
      artifact: null,
      restoreFailed: false,
      progress: createAppUpdateProgress(),
      info: null,
      message: '',
      check: jest.fn(),
      openReleaseNoteLink,
      start: jest.fn(),
      pause: jest.fn(),
      resume: jest.fn(),
      install: jest.fn(),
      ...overrides.update
    },
    utilities: {
      library: { open: jest.fn(), ...overrides.utilities?.library },
      backup: {
        readerStatus: 'ready',
        operation: 'idle',
        exportFile: jest.fn(),
        importFile: jest.fn(),
        ...overrides.utilities?.backup
      },
      diagnostics: { busy: false, exportLog: jest.fn(), ...overrides.utilities?.diagnostics },
      proxy: { summary: '跟随系统', open: jest.fn(), ...overrides.utilities?.proxy },
      settings: {
        value: readerData.settings,
        visible: false,
        changeVisible: jest.fn(),
        update: jest.fn(),
        ...overrides.utilities?.settings
      }
    }
  };
  return overrides.account ? withAccount(base, overrides.account) : base;
}

type MoreRouteRuntimeOverrides = {
  props?: MoreScreenProps;
  proxy?: Partial<MoreRouteRuntimeValue['proxy']>;
  reader?: Partial<MoreRouteRuntimeValue['reader']>;
  update?: Partial<MoreRouteRuntimeValue['update']>;
};

function createMoreRouteRuntime(overrides: MoreRouteRuntimeOverrides = {}): MoreRouteRuntimeValue {
  const props = overrides.props ?? moreProps();
  return {
    account: props.account,
    diagnostics: {
      getCurrentScreen: () => 'more',
      metadata: { appVersion: CURRENT_APP_VERSION, versionCode: CURRENT_ANDROID_VERSION_CODE }
    },
    notify: jest.fn(),
    library: props.utilities.library,
    proxy: {
      activeProfile: null,
      applyError: '',
      applyStatus: 'disabled',
      canResetDamagedConfiguration: false,
      confirmedState: undefined,
      effectiveMode: 'system',
      systemNetwork: undefined,
      readSignal: new AbortController().signal,
      proxyState: networkProxy.createEmptyNetworkProxyState(),
      summary: props.utilities.proxy.summary,
      deleteProxyProfile: jest.fn(async () => undefined),
      readNetworkSettingsForEdit: jest.fn(async () => overrides.proxy?.proxyState),
      selectProxyProfile: jest.fn(async () => undefined),
      setNetworkMode: jest.fn(async () => undefined),
      networkProxyFetcher: jest.fn(
        async () => new Response('<html>forum</html>', { headers: { 'content-type': 'text/html' } })
      ),
      upsertProxyProfile: jest.fn(async () => undefined),
      ...overrides.proxy
    },
    reader: {
      status: 'ready',
      updateSettings: jest.fn(),
      settings: createEmptyReaderState().settings,
      importBackup: jest.fn(async () => undefined),
      exportBackup: jest.fn(async () => ''),
      ...overrides.reader
    },
    update: {
      phase: 'downloading',
      artifact: null,
      restoreFailed: false,
      appUpdateBusy: true,
      downloadProgress: createAppUpdateProgress(appUpdateProgress(0, 100)),
      appUpdateInfo: null,
      appUpdateMessage: '',
      checkAppUpdate: jest.fn(async () => undefined),
      startAppUpdateDownload: jest.fn(async () => undefined),
      pauseAppUpdateDownload: jest.fn(async () => undefined),
      resumeAppUpdateDownload: jest.fn(async () => undefined),
      installAppUpdate: jest.fn(async () => undefined),
      ...overrides.update
    }
  };
}

const NetworkSettingsStack = createNativeStackNavigator<RootStackParamList>();
const MoreTab = createBottomTabNavigator<MainTabParamList>();
const MoreStack = createNativeStackNavigator<RootStackParamList>();

function MoreTabScreen() {
  return (
    <MoreTab.Navigator screenOptions={{ headerShown: false }}>
      <MoreTab.Screen name="more" component={MoreRoute} />
    </MoreTab.Navigator>
  );
}

function renderNetworkSettings(runtime = createMoreRouteRuntime(), nav?: typeof navigationRef) {
  return render(networkSettingsTree(runtime, nav));
}

function renderRuntimeNetworkSettings(baseFetcher?: Fetcher) {
  const runtime = createMoreRouteRuntime();
  function Settings() {
    const proxy = useNetworkProxyRuntime({ notify: runtime.notify, baseFetcher });
    return networkSettingsTree({ ...runtime, proxy }, navigationRef);
  }
  return render(<Settings />);
}

function networkSettingsTree(runtime: MoreRouteRuntimeValue, nav?: typeof navigationRef) {
  return (
    <MoreRouteRuntimeProvider value={runtime}>
      <NavigationContainer ref={nav}>
        <NetworkSettingsStack.Navigator screenOptions={{ headerShown: false }}>
          <NetworkSettingsStack.Screen name="NetworkSettings" component={NetworkSettingsRoute} />
          <NetworkSettingsStack.Screen name="Topic">{() => <Text>新打开的主题</Text>}</NetworkSettingsStack.Screen>
        </NetworkSettingsStack.Navigator>
      </NavigationContainer>
      <AppDialogHost />
    </MoreRouteRuntimeProvider>
  );
}

async function navigateToExampleTopic(id: string) {
  await act(async () =>
    navigationRef.navigate('Topic', {
      topic: createTestTopic('v2ex', id, { title: 'Example', author: 'Reader', replyCount: 0 })
    })
  );
}

async function openAndFillNewProxyForm(view: MoreRenderView, name = '测试代理') {
  await fireEvent.press(await view.findByText('添加代理'));
  await fireEvent.changeText(view.getByLabelText('名称'), name);
  await fireEvent.changeText(view.getByLabelText('服务器'), 'proxy.example.test');
  await fireEvent.changeText(view.getByLabelText('端口'), '8080');
}

describe('network settings transitions', () => {
  const profile = { id: 'office', name: '办公', protocol: 'http' as const, host: 'proxy.example.test', port: 8080 };

  function damagedProxyRuntime() {
    return createMoreRouteRuntime({ proxy: { applyStatus: 'failed', canResetDamagedConfiguration: true } });
  }

  it('ignores a reset confirmation from a previous visit to network settings', async () => {
    const runtime = damagedProxyRuntime();
    const confirm = spyAlert();
    const view = await renderNetworkSettings(runtime, navigationRef);
    await fireEvent.press(view.getByRole('radio', { name: /跟随系统/ }));
    const previousConfirm = findAlertAction(confirm, (item) => item.text === '重置');
    expect(previousConfirm).toBeDefined();
    await navigateToExampleTopic('141');
    expect(await view.findByText('新打开的主题')).toBeTruthy();
    await act(async () => navigationRef.goBack());
    expect(await view.findByRole('radio', { name: /跟随系统/ })).toBeTruthy();
    await act(async () => previousConfirm?.());
    expect(runtime.proxy.setNetworkMode).not.toHaveBeenCalled();
  });

  it.each(['system', 'doh'] as const)('retries the selected profile after rolling back to %s', async (mode) => {
    const dohUrl = mode === 'doh' ? 'https://dns.example/dns-query' : undefined;
    jest.spyOn(networkProxy, 'loadNetworkProxyState').mockResolvedValue({
      enabled: false,
      activeId: null,
      profiles: [profile],
      dohUrl
    });
    jest.spyOn(networkProxy, 'saveNetworkProxyState').mockImplementation(async (state) => state);
    const enabling = Promise.withResolvers<{ ok: boolean }>();
    const restoring = Promise.withResolvers<{ ok: boolean }>();
    for (const request of [enabling, restoring]) onCleanup(() => request.resolve({ ok: true }));
    const apply = jest
      .spyOn(networkProxy, 'applyNetworkProxy')
      .mockResolvedValueOnce({ ok: true })
      .mockReturnValueOnce(enabling.promise)
      .mockReturnValueOnce(restoring.promise)
      .mockResolvedValue({ ok: true });
    const alert = spyAlert();
    const view = await renderRuntimeNetworkSettings();
    const switchMode = () => view.getByRole('radio', { name: /应用代理/ });
    await waitFor(() => expect(switchMode()).toBeEnabled());
    await fireEvent.press(switchMode());
    await fireEvent.press(await view.findByText(profile.name));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
    expect(view.getByText('正在应用代理')).toBeTruthy();
    await act(async () => enabling.reject(new Error('临时失败')));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(3));
    expect(view.queryByText('正在应用代理')).toBeNull();
    await act(async () => restoring.resolve({ ok: true }));
    await waitFor(() => expect(alert.mock.calls.at(-1)?.[1]).toBe('临时失败'));
    await fireEvent.press(view.getByText(profile.name));

    const initial = dohUrl ? { protocol: 'doh', endpoint: dohUrl } : null;
    expect(apply.mock.calls).toEqual([[initial], [profile], [initial], [profile]]);
    expect(await view.findByRole('radio', { name: /应用代理/, checked: true })).toBeTruthy();
  });

  it('does not enable a new proxy after leaving while the profile is being saved', async () => {
    const saving = Promise.withResolvers<void>();
    onCleanup(() => saving.resolve());
    const { read, write, apply } = unavailableAtStartup();
    read.mockResolvedValue(null);
    write.mockReturnValueOnce(saving.promise);
    const view = await renderRuntimeNetworkSettings();
    await fireEvent.press(view.getByRole('radio', { name: /应用代理/ }));
    await openAndFillNewProxyForm(view);
    await fireEvent.press(view.getByLabelText('确定'));
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    await navigateToExampleTopic('143');
    await act(() => saving.resolve());
    expect(navigationRef.getCurrentRoute()?.name).toBe('Topic');
    expect(apply).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
  });

  const nativeRequest = { timeMs: 12345, diagnosticKind: 'network', operation: 'request' };
  const verificationFailure = { ...nativeRequest, source: 'linuxdo', phase: 'verification-failed', outcome: 'failure' };

  function journalSnapshot(native: object[], js: object[] = []): journal.DiagnosticJournalSnapshot {
    const lines = (events: object[]) => events.map((entry) => JSON.stringify(entry)).join('\n');
    return { status: 'available', health: {}, crashLines: '', nativeLines: lines(native), jsLines: lines(js) };
  }

  it('opens a network-only log, filters failures, and retries after a timeout', async () => {
    const time = '2026-11-22T09:00:00Z';
    const sourceFailure = { time, area: 'source', phase: 'finish', outcome: 'failure', source: 'nodeseek' };
    const verificationEvent = {
      time,
      area: 'credential',
      operation: 'check',
      phase: 'transport',
      source: 'linuxdo',
      isCurrent: true,
      verificationPage: 'alternate'
    };
    const request = { ...nativeRequest, timeMs: Date.parse(time), source: 'nodeseek' };
    const snapshot = journalSnapshot(
      [
        { ...request, phase: 'response-headers', status: 200, url: 'private-field' },
        { ...request, phase: 'call-failed', outcome: 'canceled', socketFailure: 'closed' },
        { ...request, phase: 'call-failed', outcome: 'failure', socketFailure: 'refused' },
        {
          ...request,
          operation: 'cookie-request',
          source: 'linuxdo',
          phase: 'finish',
          cookie: 'private-field'
        }
      ],
      [
        {
          time,
          source: 'yaohuo',
          area: 'topic',
          operation: 'createTopic',
          phase: 'finish',
          receiptStatus: 'posted',
          hasTopicEntry: true,
          hasMetaRefresh: true,
          details: 'private-field'
        },
        {
          time,
          source: 'yaohuo',
          area: 'reply',
          operation: 'submit',
          phase: 'parse',
          receiptStatus: 'posted',
          isJson: true,
          status: 200,
          replyCode: 'OK',
          hasReplyFloor: true,
          message: 'private-field'
        },
        { ...sourceFailure, operation: 'getAccountOverview', reason: 'invalid_response' },
        { ...sourceFailure, operation: 'attendance', reason: 'timeout' },
        { ...verificationEvent, verificationAction: 'load-end' },
        { ...verificationEvent, verificationAction: 'load-error', reason: 'tls_error' },
        { ...verificationEvent, verificationAction: 'load-end', hasLoadError: true }
      ]
    );
    const reading = jest
      .spyOn(journal, 'readDiagnosticJournal')
      .mockResolvedValueOnce({ ...snapshot, status: 'timeout' })
      .mockResolvedValue(snapshot);
    const copy = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);
    const view = await renderNetworkSettings();
    await fireEvent.press(view.getByText('网络日志'));
    expect(await view.findByText('读取网络日志超时，请刷新重试。')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '刷新日志' }));
    expect(await view.findByText('HTTP 200')).toBeTruthy();
    expectTexts(view, '发布成功 · 主题链接、跳转', '回复成功 · HTTP 200 · JSON · OK · 已返回楼层');
    expect(view.getAllByText(/^\d{2}:\d{2}:\d{2}$/).length).toBeGreaterThan(1);
    expect(view.getAllByRole('header', { name: '2026年11月22日' })).toHaveLength(1);
    expectTexts(view, '响应格式不符', 'TLS 握手失败');
    expect(view.getAllByText('页面已加载')).toHaveLength(1);
    expect(view.queryByText(/private-field/)).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '仅看失败' }));
    expectNoTexts(view, 'HTTP 200', '连接已关闭', '回复成功 · HTTP 200 · JSON · OK · 已返回楼层');
    expectTexts(view, '连接被拒绝', '响应格式不符');
    await fireEvent.press(view.getByRole('button', { name: '复制日志' }));
    expect(copy).toHaveBeenCalledWith(
      [
        '2026-11-22T09:00:00.000Z · NodeSeek · 网络请求 · 连接被拒绝',
        '2026-11-22T09:00:00.000Z · NodeSeek · 我的资料 · 响应格式不符',
        '2026-11-22T09:00:00.000Z · NodeSeek · 签到榜 · 超时',
        '2026-11-22T09:00:00.000Z · linux.do · 网站验证页 · TLS 握手失败'
      ].join('\n')
    );
    reading.mockResolvedValueOnce({ ...journalSnapshot([]), status: 'failed' }).mockResolvedValue(journalSnapshot([]));
    await fireEvent.press(view.getByRole('button', { name: '刷新日志' }));
    expect(await view.findByText(/仍显示上次读取的记录/)).toBeTruthy();
    expectTexts(view, '连接被拒绝', '响应格式不符');
    await fireEvent.press(view.getByRole('button', { name: '刷新日志' }));
    expect(await view.findByText('最近没有失败记录。')).toBeTruthy();
  });

  it('distinguishes unavailable, failed and incomplete network logs from an empty filter', async () => {
    const empty = journalSnapshot([]);
    const partial = journalSnapshot([
      { ...nativeRequest, source: 'yaohuo', phase: 'call-failed', transportError: 'CONNECT_FAILED', elapsedMs: 4015 }
    ]);
    jest
      .spyOn(journal, 'readDiagnosticJournal')
      .mockResolvedValueOnce({ ...empty, status: 'unavailable' })
      .mockResolvedValueOnce({ ...empty, status: 'failed' })
      .mockResolvedValueOnce({ ...partial, health: { incomplete: true } })
      .mockResolvedValue(empty);
    const view = await renderNetworkSettings();
    const refresh = () => fireEvent.press(view.getByRole('button', { name: '刷新日志' }));
    await fireEvent.press(view.getByText('网络日志'));
    expect(await view.findByText('网络日志功能不可用。')).toBeTruthy();
    await refresh();
    expect(await view.findByText('暂时无法读取网络日志，请刷新重试。')).toBeTruthy();
    await refresh();
    const warning = '部分网络日志未能读取，请刷新重试。';
    expect(await view.findByText(warning)).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '仅看失败' }));
    expectTexts(view, '妖火 · 建立连接', '未能建立 TCP 连接 · 4015 ms');
    await fireEvent.press(view.getByRole('button', { name: 'ECH 握手' }));
    expect(view.getByText(warning)).toBeTruthy();
    expect(view.queryByText('暂无 ECH 握手记录。')).toBeNull();
    await refresh();
    expect(await view.findByText('暂无 ECH 握手记录。')).toBeTruthy();
    expect(view.queryByText(warning)).toBeNull();
  });

  it('shows forum verification failures and their transport stage without displaying private details', async () => {
    const time = '2026-12-23T09:00:00Z';
    const page = {
      time,
      area: 'credential',
      operation: 'check',
      phase: 'transport',
      source: 'linuxdo',
      isCurrent: true,
      verificationPage: 'forum',
      verificationAction: 'http-error',
      status: 502
    };
    const event = { ...verificationFailure, timeMs: Date.parse(time) };
    jest.spyOn(journal, 'readDiagnosticJournal').mockResolvedValue(
      journalSnapshot(
        [
          { ...event, resource: 'document', verificationFailure: 'dns', socketFailure: 'timeout' },
          { ...event, resource: 'script', verificationFailure: 'tls' },
          { ...event, resource: 'style', verificationFailure: 'redirect', status: 302 },
          { ...event, resource: 'other', verificationFailure: 'body', socketFailure: 'timeout' },
          {
            ...event,
            source: 'nodeseek',
            resource: 'worker-read',
            phase: 'response-headers',
            outcome: 'success',
            status: 200
          },
          { ...event, resource: 'private-field', verificationFailure: 'private-field' }
        ],
        [page, { ...page, isCurrent: false }, { ...page, verificationPage: 'login' }]
      )
    );
    const view = await renderNetworkSettings();
    await fireEvent.press(view.getByText('网络日志'));
    expect(await view.findAllByText('HTTP 502')).toHaveLength(1);
    expectTexts(view, 'DNS 解析失败 · 超时', 'TLS 握手失败', '无法处理跳转 · HTTP 302', '读取响应中断 · 超时');
    expect(view.getByText('linux.do · 验证页脚本')).toBeTruthy();
    expect(view.getByText('NodeSeek · Service Worker 读取')).toBeTruthy();
    expect(view.queryByText(/private-field/)).toBeNull();
  });

  it('filters and copies ECH results without treating other traffic as a confirmed handshake', async () => {
    const entry = { ...nativeRequest, phase: 'ech-end' };
    const writing = Promise.withResolvers<boolean>();
    const copy = jest.spyOn(Clipboard, 'setStringAsync').mockReturnValue(writing.promise);
    jest.spyOn(journal, 'readDiagnosticJournal').mockResolvedValue(
      journalSnapshot([
        { ...entry, source: 'linuxdo', outcome: 'success' },
        { ...entry, source: 'nodeseek', outcome: 'noop' },
        { ...entry, source: 'v2ex', outcome: 'unknown' },
        { ...entry, source: 'v2ex', phase: 'response-headers', status: 200 }
      ])
    );
    const view = await renderNetworkSettings(createMoreRouteRuntime(), navigationRef);
    await fireEvent.press(view.getByText('网络日志'));
    expect(await view.findByText('HTTP 200')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: 'ECH 握手' }));
    expect(view.queryByText('HTTP 200')).toBeNull();
    expectTexts(view, '握手域名已加密', '无 ECH 配置，使用普通 HTTPS');
    expect(view.queryByText(/V2EX · ECH 握手/)).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '复制日志' }));
    expect(copy).toHaveBeenCalledWith(
      [
        '1970-01-01T00:00:12.345Z · linux.do · ECH 握手 · 握手域名已加密',
        '1970-01-01T00:00:12.345Z · NodeSeek · ECH 握手 · 无 ECH 配置，使用普通 HTTPS'
      ].join('\n')
    );
    await fireEvent.press(view.getByRole('button', { name: '仅看失败' }));
    expect(view.getByText('最近没有失败记录。')).toBeTruthy();
    await act(async () => writing.resolve(true));
    expect(view.queryByText('已复制当前显示的网络日志。')).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '全部' }));
    expect(view.getByText('HTTP 200')).toBeTruthy();
    const queuedCopy = capturePress(view.getByRole('button', { name: '复制日志' }));
    await act(() => navigationRef.goBack());
    await act(async () => queuedCopy());
    expect(copy).toHaveBeenCalledTimes(1);
  });

  function savedDoh(dohUrl: string, overrides?: MoreRouteRuntimeOverrides['proxy']) {
    const proxyState = { ...networkProxy.createEmptyNetworkProxyState(), dohUrl };
    return createMoreRouteRuntime({
      proxy: { proxyState, confirmedState: proxyState, effectiveMode: 'doh', applyStatus: 'applied', ...overrides }
    });
  }

  async function openDohPicker(proxy?: MoreRouteRuntimeOverrides['proxy']) {
    const runtime = createMoreRouteRuntime({ proxy });
    const view = await renderNetworkSettings(runtime);
    await fireEvent.press(view.getByRole('radio', { name: /DoH \+ ECH/, checked: false }));
    return { view, runtime };
  }

  function installNetworkModule(value: networkProxy.NativeNetworkProxyModule) {
    const original = Object.getOwnPropertyDescriptor(NativeModules, 'NetworkProxyModule');
    Object.defineProperty(NativeModules, 'NetworkProxyModule', { configurable: true, value });
    onCleanup(() => {
      if (original) Object.defineProperty(NativeModules, 'NetworkProxyModule', original);
      else delete NativeModules.NetworkProxyModule;
    });
  }

  it.each(['recommended', 'checking'] as const)('retires %s evidence on replacement Wi-Fi only', async (phase) => {
    const { measure, finish } = dohMeasurement();
    let identity = 'first';
    const apply = jest.fn(async () => ({ ok: true }));
    Object.assign(NativeModules.NetworkProxyModule, {
      applyProxy: apply,
      getSystemNetworkType: async () => 'wifi',
      getSystemNetworkState: async () => ({ type: 'wifi', identity })
    });
    const state = { ...networkProxy.createEmptyNetworkProxyState(), dohUrl: 'https://dns.alidns.com/dns-query' };
    jest.spyOn(SecureStore, 'getItemAsync').mockResolvedValue(JSON.stringify(state));
    const last = Promise.withResolvers<Response>();
    onCleanup(() => last.resolve(new Response('ok')));
    const fetcher = jest.fn<Fetcher>(async (url) => (url.includes('yaohuo.me') ? last.promise : new Response('ok')));
    const view = await renderRuntimeNetworkSettings(fetcher);
    await view.findByText(/Wi-Fi/);
    const calls = apply.mock.calls.length;
    const refresh = () =>
      act(async () => {
        DeviceEventEmitter.emit('forumDefaultNetworkChanged');
      });
    if (phase === 'recommended') {
      await fireEvent.press(view.getByRole('radio', { name: /DoH \+ ECH/ }));
      await fireEvent.press(view.getByRole('button', { name: '一键优选' }));
      await refresh();
      expect(view.getByText('组合复测 · 4/4 站有响应')).toBeTruthy();
      await fireEvent.press(view.getByRole('button', { name: '管理服务' }));
      await fireEvent.press(view.getByRole('button', { name: '返回服务列表' }));
      expect(view.getByText('组合复测 · 4/4 站有响应')).toBeTruthy();
    } else {
      await fireEvent.press(view.getByText('测试当前网络'));
      await refresh();
      expect(await view.findAllByText(/可访问 · HTTP 200/)).toHaveLength(3);
    }
    identity = 'second';
    await refresh();
    if (phase === 'recommended') {
      expect(view.queryByText(/组合复测/)).toBeNull();
      expect(view.getByText('网络已变化，请重新优选。')).toBeTruthy();
      expect(view.getByRole('button', { name: '应用' })).toBeDisabled();
      expect(measure).toHaveBeenCalledTimes(1);
    } else {
      await act(async () => last.resolve(new Response('ok')));
      expect(view.queryAllByText(/可访问 · HTTP 200/)).toHaveLength(0);
      expect(finish).not.toHaveBeenCalled();
    }
    expect(apply).toHaveBeenCalledTimes(calls);
  });

  it.each(['system', 'forced DoH'])('retires %s results when VPN takes over the same network handle', async (mode) => {
    let type = 'wifi';
    const apply = jest.fn(async () => ({ ok: true }));
    installNetworkModule({ applyProxy: apply, getSystemNetworkState: async () => ({ type, identity: 'one' }) });
    const state = networkProxy.createEmptyNetworkProxyState();
    const settings = mode === 'system' ? state : { ...state, dohUrl: 'https://doh.pub/dns-query', forceDoh: true };
    jest.spyOn(SecureStore, 'getItemAsync').mockResolvedValue(JSON.stringify(settings));
    const view = await renderRuntimeNetworkSettings(async () => new Response('ok'));
    const refresh = () => act(async () => DeviceEventEmitter.emit('forumDefaultNetworkChanged'));
    await fireEvent.press(await view.findByText('测试当前网络'));
    await refresh();
    expect(await view.findByText('4/4 站连接正常')).toBeTruthy();
    type = 'vpn';
    await refresh();
    expect(view.queryByText('4/4 站连接正常')).toBeNull();
    expect(view.getByText('测试当前网络')).toBeEnabled();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  const replies = (ms: number) => ({
    nodeseek: { code: 403, ms },
    linuxdo: { code: 200, ms },
    v2ex: { code: 200, ms },
    yaohuo: { code: 200, ms }
  });

  function dohMeasurement() {
    const result = {
      address: { index: 0, successes: 3, ms: 40 },
      ech: { index: 1, successes: 2, ms: 82 },
      connectedSites: 4,
      sites: replies(100),
      comparison: { decision: 'latency' as const, sites: replies(800) },
      rounds: 3
    };
    const measure = jest
      .fn<NonNullable<networkProxy.NativeNetworkProxyModule['measureDohServices']>>()
      .mockResolvedValue(result);
    const cancel = jest.fn();
    const begin = jest.fn<(id: string) => void>();
    const finish = jest.fn<(id: string, failures: number) => void>();
    installNetworkModule({
      measureDohServices: measure,
      cancelDohMeasurement: cancel,
      beginDohSiteCheck: begin,
      finishDohSiteCheck: finish
    });
    return { measure, cancel, result, begin, finish };
  }

  it('keeps the draft when the live route wins and allows a deliberate encrypted choice', async () => {
    const { measure, result } = dohMeasurement();
    measure.mockResolvedValueOnce({
      ...result,
      sites: replies(800),
      comparison: { decision: 'keep', sites: replies(100) }
    });
    const { view, runtime } = await openDohPicker();
    await fireEvent.press(view.getByText('Quad9'));
    await fireEvent.press(view.getByText('一键优选'));
    expect(view.getByText(/建议保留当前线路/)).toBeTruthy();
    expect(view.getByText('Quad9 · ECH 跟随 DoH')).toBeTruthy();
    expect(view.getByLabelText(/NodeSeek.*当前.*403.*100 ms.*组合.*403.*800 ms/)).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '选用这组加密服务' }));
    expect(view.getByText('DNSPod · ECH 用 Cloudflare')).toBeTruthy();
    expect(runtime.proxy.setNetworkMode).not.toHaveBeenCalled();
    await fireEvent.press(view.getByText('应用'));
    expect(runtime.proxy.setNetworkMode).toHaveBeenCalledWith('doh', 'https://doh.pub/dns-query', false, {
      echUrl: 'https://cloudflare-dns.com/dns-query',
      dohServices: []
    });
  });

  it('shows only the available summary when an older bridge omits per-site results', async () => {
    const { measure, result } = dohMeasurement();
    const { address, ech, rounds, connectedSites } = result;
    measure.mockResolvedValueOnce({ address, ech, rounds, connectedSites });
    const { view, runtime } = await openDohPicker();
    await fireEvent.press(view.getByText('一键优选'));
    expect(view.getByText('组合复测 · 4/4 站有响应')).toBeTruthy();
    expect(view.queryByLabelText(/NodeSeek.*ms/)).toBeNull();
    expect(runtime.proxy.setNetworkMode).not.toHaveBeenCalled();
  });

  it('measures DoH and ECH only on demand and waits for Apply before changing the route', async () => {
    const { measure, cancel, result, begin, finish } = dohMeasurement();
    measure.mockResolvedValueOnce({ ...result, skipped: true });
    const { view, runtime } = await openDohPicker();
    expect(view.getByText(/候选服务.*自定义.*四站域名.*匿名连接四站和 Cloudflare.*不带账号或 Cookie/)).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: 'DoH 与 ECH 说明' }));
    expect(view.getByTestId('app-dialog')).toHaveTextContent(
      /ECH 握手.*复测.*四站均可达.*验证页.*限流和服务器错误不计入/
    );
    await fireEvent.press(view.getByText('知道了'));
    await fireEvent.press(view.getByText('Edge Smart DoH'));
    await fireEvent.press(view.getByRole('switch', { name: '强制使用 DoH' }));
    expect(measure).not.toHaveBeenCalled();
    await fireEvent.press(view.getByRole('button', { name: '一键优选' }));
    expect(measure).toHaveBeenCalledTimes(1);
    expect(view.getByText('地址查询 3/3 · 40 ms')).toBeTruthy();
    expect(view.getByText('ECH 查询 2/3 · 82 ms')).toBeTruthy();
    expect(view.getByText('组合复测 · 4/4 站有响应')).toBeTruthy();
    expect(view.getByText(/Cloudflare 已确认 ECH.*应用/)).toBeTruthy();
    expect(view.getByText(/已跳过近期多站连接失败的组合/)).toBeTruthy();
    expectNoCalls({ begin, finish });
    expect(view.getByText('DNSPod · ECH 用 Cloudflare')).toBeTruthy();
    expectNoCalls({ fetch: runtime.proxy.networkProxyFetcher, mode: runtime.proxy.setNetworkMode, cancel });
    await fireEvent.press(view.getByText('应用'));
    expect(runtime.proxy.setNetworkMode).toHaveBeenCalledWith('doh', 'https://doh.pub/dns-query', true, {
      echUrl: 'https://cloudflare-dns.com/dns-query',
      dohServices: []
    });
  });

  it('keeps the tested ECH provider when the user changes only DNS after a same-provider win', async () => {
    const { measure, result } = dohMeasurement();
    const sites = {
      linuxdo: { code: 200, ms: 153 },
      v2ex: { code: 200, ms: 98 },
      nodeseek: { code: 403, ms: 112 },
      yaohuo: { code: 302, ms: 75 }
    };
    measure.mockResolvedValueOnce({ ...result, ech: { ...result.ech, index: 0 }, sites });
    const { view, runtime } = await openDohPicker();
    await fireEvent.press(view.getByText('一键优选'));
    expect(view.getByLabelText(/NodeSeek.*403.*112 ms/)).toBeTruthy();
    expect(view.getByLabelText(/linux.do.*200.*153 ms/)).toBeTruthy();
    await fireEvent.press(view.getByText('ECH 配置'));
    expect(view.getByRole('radio', { name: /^DNSPod/, checked: true })).toBeTruthy();
    await fireEvent.press(view.getByText('域名解析'));
    await fireEvent.press(view.getByText('Quad9'));
    expect(view.queryByText(/组合复测/)).toBeNull();
    expectNoCalls({ fetch: runtime.proxy.networkProxyFetcher, mode: runtime.proxy.setNetworkMode });
    await fireEvent.press(view.getByText('应用'));
    expect(runtime.proxy.setNetworkMode).toHaveBeenCalledWith('doh', 'https://dns.quad9.net/dns-query', false, {
      echUrl: 'https://doh.pub/dns-query',
      dohServices: []
    });
  });

  it.each(['vpn', 'proxy', 'offline'])('disables only automatic DoH tests on %s', async (mode) => {
    const { measure } = dohMeasurement();
    const { view, runtime } = await openDohPicker(
      mode === 'proxy'
        ? {
            activeProfile: profile,
            proxyState: { enabled: true, activeId: profile.id, profiles: [profile] },
            effectiveMode: 'proxy',
            applyStatus: 'applied'
          }
        : { systemNetwork: { type: mode } }
    );
    const pick = view.getByRole('button', { name: '一键优选' });
    expect(pick).toBeDisabled();
    await fireEvent.press(pick);
    await fireEvent.press(view.getByText('Google Public DNS'));
    expect(view.getByText('应用')).toBeEnabled();
    await fireEvent.press(view.getByText('取消'));
    expectNoCalls({ measure, mode: runtime.proxy.setNetworkMode });
  });

  it.each(['E_DOH_NETWORK', 'E_DOH_NO_PAIR', 'E_DOH_TIMEOUT', 'E_DOH_TEST', 'E_DOH_CANCELLED'])(
    'preserves the DoH draft and hides native details on %s',
    async (code) => {
      const { measure } = dohMeasurement();
      measure.mockRejectedValueOnce({ code, message: 'https://private.example/path' });
      const { view, runtime } = await openDohPicker();
      await fireEvent.press(view.getByText('Quad9'));
      await fireEvent.press(view.getByText('一键优选'));
      const alert = view.getByRole('alert');
      if (code === 'E_DOH_TIMEOUT') expect(alert).toHaveTextContent('优选超时，已保留原选择。');
      if (code === 'E_DOH_NO_PAIR') expect(alert).toHaveTextContent(/没有组合通过/);
      expect(view.queryByText(/private.example/)).toBeNull();
      expect(view.getByRole('radio', { name: /Quad9/, checked: true })).toBeTruthy();
      expect(runtime.proxy.setNetworkMode).not.toHaveBeenCalled();
      await fireEvent.press(view.getByText('一键优选'));
      expect(view.getByText('地址查询 3/3 · 40 ms')).toBeTruthy();
    }
  );

  it('keeps one measurement across DoH tabs and uses the latest VPN preference when applying the result', async () => {
    const { measure, cancel, result } = dohMeasurement();
    const pending = Promise.withResolvers<typeof result>();
    onCleanup(() => pending.resolve(result));
    measure.mockReturnValueOnce(pending.promise);
    const { view, runtime } = await openDohPicker();
    await fireEvent.press(view.getByText('一键优选'));
    await fireEvent.press(view.getByText('ECH 配置'));
    expect(cancel).not.toHaveBeenCalled();
    await fireEvent.press(view.getByRole('switch', { name: '强制使用 DoH' }));
    expect(view.getByRole('button', { name: '取消优选' })).toBeEnabled();
    expect(measure).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
    await act(async () => pending.resolve(result));
    expect(view.getByRole('radio', { name: /^Cloudflare,?\s*cloudflare-dns/i, checked: true })).toBeTruthy();
    expect(view.getByRole('switch', { name: '强制使用 DoH', checked: true })).toBeTruthy();
    expect(runtime.proxy.setNetworkMode).not.toHaveBeenCalled();
    await fireEvent.press(view.getByText('应用'));
    expect(runtime.proxy.setNetworkMode).toHaveBeenCalledWith('doh', 'https://doh.pub/dns-query', true, {
      echUrl: 'https://cloudflare-dns.com/dns-query',
      dohServices: []
    });
  });

  it.each(['stop', 'manual', 'close', 'network', 'unmount'])(
    'cancels a DoH measurement on %s and ignores its late completion',
    async (action) => {
      const { measure, cancel, result } = dohMeasurement();
      const pending = Promise.withResolvers<typeof result>();
      onCleanup(() => pending.resolve(result));
      measure.mockReturnValueOnce(pending.promise);
      const { view, runtime } = await openDohPicker();
      await fireEvent.press(view.getByText('Quad9'));
      const launch = capturePress(view.getByRole('button', { name: '一键优选' }));
      await act(() => {
        launch();
        launch();
      });
      expect(measure).toHaveBeenCalledTimes(1);
      expect(view.getByRole('button', { name: '应用' })).toBeDisabled();
      expect(view.getByText(/四站连接.*ECH 握手.*可随时取消/)).toBeTruthy();
      if (action === 'stop') await fireEvent.press(view.getByText('取消优选'));
      if (action === 'manual') await fireEvent.press(view.getByText('Edge Smart DoH'));
      if (action === 'network') {
        await act(() => DeviceEventEmitter.emit('forumDefaultNetworkChanged'));
        expect(cancel).not.toHaveBeenCalled();
        await view.rerender(
          networkSettingsTree({ ...runtime, proxy: { ...runtime.proxy, systemNetwork: { type: 'cellular' } } })
        );
      }
      if (action === 'unmount') await view.unmount();
      if (action === 'close') {
        await fireEvent.press(view.getByLabelText('关闭 DoH 设置'));
        await fireEvent.press(view.getByRole('radio', { name: /DoH \+ ECH/ }));
        await fireEvent.press(view.getByText('Quad9'));
      }
      await act(async () => pending.resolve(result));
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledWith(measure.mock.calls[0][0]);
      expect(runtime.proxy.setNetworkMode).not.toHaveBeenCalled();
      if (action !== 'unmount') {
        expect(view.queryByText(/组合复测/)).toBeNull();
        expect(
          view.getByRole('radio', { name: action === 'manual' ? /Edge Smart DoH/ : /Quad9/, checked: true })
        ).toBeTruthy();
      }
    }
  );

  it.each([
    ['DNSPod', 'https://doh.pub/dns-query'],
    ['腾讯 DNS', 'https://dns.pub/dns-query'],
    ['Cloudflare', 'https://cloudflare-dns.com/dns-query'],
    ['Canadian Shield', 'https://private.canadianshield.cira.ca/dns-query'],
    ['阿里 DNS', 'https://dns.alidns.com/dns-query'],
    ['Quad9', 'https://dns.quad9.net/dns-query'],
    ['Google', 'https://dns.google/dns-query'],
    ['Edge Smart DoH', 'https://edge.1molchuan.top/dns-query'],
    ['Cloudflare DNS', 'https://cf-doh.yormb.cn/cloudflare/dns-query'],
    ['Google Public DNS', 'https://cf-doh.yormb.cn/google/dns-query'],
    ['360 安全 DNS', 'https://doh.360.cn/dns-query'],
    ['DNS.SB', 'https://doh.dns.sb/dns-query'],
    ['AdGuard DNS', 'https://unfiltered.adguard-dns.com/dns-query']
  ])('applies the %s DoH address only after confirmation', async (title, endpoint) => {
    const { view, runtime } = await openDohPicker();
    expect(view.getByText('应用')).toBeDisabled();
    expect(view.queryByText(endpoint)).toBeNull();
    await fireEvent.press(view.getByText(title));
    expect(view.getByRole('radio', { name: new RegExp('^' + title), checked: true })).toBeTruthy();
    expect(view.queryByText(endpoint)).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: 'DoH 与 ECH 说明' }));
    expect(view.getByTestId('app-dialog')).toHaveTextContent(new RegExp(endpoint.replaceAll('.', '\\.')));
    await fireEvent.press(view.getByText('知道了'));
    expect(view.getByRole('radio', { name: /跟随系统/, checked: true })).toBeTruthy();
    expectNoCalls({ fetch: runtime.proxy.networkProxyFetcher, mode: runtime.proxy.setNetworkMode });
    await fireEvent.press(view.getByText('应用'));
    expect(runtime.proxy.setNetworkMode).toHaveBeenCalledTimes(1);
    expect(runtime.proxy.setNetworkMode).toHaveBeenCalledWith('doh', endpoint, false);
    expect(view.queryByText('选择 DoH 服务')).toBeNull();
  });

  it('shows DoH paused under VPN and only forces the same service after confirmation', async () => {
    const endpoint = 'https://resolver.example/dns-query';
    const runtime = savedDoh(endpoint, { effectiveMode: 'system', applyStatus: 'disabled' });
    const view = await renderNetworkSettings(runtime);
    const open = () => fireEvent.press(view.getByRole('radio', { name: /DoH.*VPN.*暂停/, checked: true }));
    await open();
    const toggle = () => view.getByRole('switch', { name: '强制使用 DoH', checked: false });
    expect(view.getByText('应用')).toBeDisabled();
    await fireEvent.press(toggle());
    await fireEvent.press(view.getByText('取消'));
    expect(runtime.proxy.setNetworkMode).not.toHaveBeenCalled();
    await open();
    await fireEvent.press(toggle());
    await fireEvent.press(view.getByText('应用'));
    expect(runtime.proxy.setNetworkMode).toHaveBeenCalledWith('doh', endpoint, true);
  });

  function unavailableAtStartup() {
    const read = jest.spyOn(SecureStore, 'getItemAsync').mockRejectedValueOnce(new Error('unavailable'));
    const write = jest.spyOn(SecureStore, 'setItemAsync').mockResolvedValue(undefined);
    const apply = jest
      .fn<NonNullable<networkProxy.NativeNetworkProxyModule['applyProxy']>>()
      .mockResolvedValue({ ok: true });
    const network = jest.fn(async () => 'wifi');
    installNetworkModule({ applyProxy: apply, getSystemNetworkType: network });
    return { read, write, apply, network };
  }

  const dnsPod = { name: 'DNSPod', url: 'https://doh.pub/dns-query', seeds: ['9.9.9.9'] };
  const cloudflare = { name: 'Cloudflare', url: 'https://cloudflare-dns.com/dns-query', seeds: ['1.1.1.1'] };
  const ech = { name: '独立配置', url: 'https://ech.example/', seeds: ['8.8.8.8'] };
  const storedDoh = {
    enabled: false,
    profiles: [profile],
    activeId: profile.id,
    dohUrl: dnsPod.url,
    echUrl: ech.url,
    dohServices: [ech],
    forceDoh: true,
    presetSeeds: { [dnsPod.url]: dnsPod.seeds, [cloudflare.url]: cloudflare.seeds }
  };

  it('recovers saved profiles before choosing a proxy and only applies the selected route', async () => {
    const { read, write, apply } = unavailableAtStartup();
    read.mockResolvedValue(JSON.stringify(storedDoh));
    const view = await renderRuntimeNetworkSettings();
    await fireEvent.press(view.getByRole('radio', { name: /应用代理/ }));
    expect(read).toHaveBeenCalledTimes(2);
    expectNoCalls({ write, apply });
    await fireEvent.press(await view.findByText(profile.name));
    expect(apply.mock.calls).toEqual([[profile]]);
    expect(await view.findByRole('radio', { name: /应用代理/, checked: true })).toBeTruthy();
  });

  it('applies only the new proxy when recovering a saved resolver without profiles', async () => {
    const { read, apply } = unavailableAtStartup();
    read.mockResolvedValue(JSON.stringify({ ...storedDoh, profiles: [], activeId: null }));
    const view = await renderRuntimeNetworkSettings();
    await fireEvent.press(view.getByRole('radio', { name: /应用代理/ }));
    await openAndFillNewProxyForm(view);
    await fireEvent.press(view.getByLabelText('确定'));
    expect(await view.findByRole('radio', { name: /应用代理/, checked: true })).toBeTruthy();
    expect(apply.mock.calls).toEqual([[expect.objectContaining({ host: 'proxy.example.test' })]]);
  });

  async function editRecoveredDoh() {
    const { read, write, apply } = unavailableAtStartup();
    read.mockResolvedValue(JSON.stringify(storedDoh));
    const view = await renderRuntimeNetworkSettings();
    await fireEvent.press(view.getByRole('radio', { name: /DoH \+ ECH/ }));
    const sheet = within(await view.findByTestId('modal-sheet'));
    expect(sheet.getByText('DNSPod · ECH 用 独立配置')).toBeTruthy();
    expect(sheet.getByRole('switch', { name: '强制使用 DoH', checked: true })).toBeTruthy();
    async function confirm(service: DohService, options: DohOptions = {}) {
      expect(sheet.getByText(service.name + ' · ECH 用 独立配置')).toBeTruthy();
      expect(sheet.getByRole('radio', { name: new RegExp('^' + service.name), checked: true })).toBeTruthy();
      expectNoCalls({ write, apply });
      await fireEvent.press(sheet.getByText('应用'));
      expectCalledOnce({ write, apply });
      expect(write.mock.calls[0][0]).toBe(networkProxy.NETWORK_PROXY_STORAGE_KEY);
      expect(JSON.parse(write.mock.calls[0][1])).toEqual({ ...storedDoh, dohUrl: service.url, ...options });
      expect(apply).toHaveBeenCalledWith({
        protocol: 'doh',
        endpoint: service.url,
        seeds: service.seeds,
        echEndpoint: ech.url,
        echSeeds: ech.seeds
      });
    }
    return { sheet, confirm };
  }

  it('preserves saved services and bootstrap IPs when adding a custom DoH service after recovery', async () => {
    const { sheet, confirm } = await editRecoveredDoh();
    const added = { name: '新增解析', url: 'https://dns.example/', seeds: ['8.8.4.4'] };
    await fireEvent.press(sheet.getByRole('button', { name: '添加自定义服务' }));
    await fireEvent.changeText(sheet.getByLabelText('服务名称'), added.name);
    await fireEvent.changeText(sheet.getByLabelText('DoH 服务地址'), added.url);
    await fireEvent.changeText(sheet.getByLabelText('引导 IP（可选）'), added.seeds[0]);
    await fireEvent.press(sheet.getByRole('button', { name: '返回服务列表' }));
    await confirm(added, { dohServices: [ech, added] });
  });

  it('edits only the selected DoH preset bootstrap IP after recovery without exposing it in the list', async () => {
    const { sheet, confirm } = await editRecoveredDoh();
    expect(sheet.queryByRole('button', { name: /编辑.*引导 IP/ })).toBeNull();
    await fireEvent.press(sheet.getByRole('button', { name: '管理服务' }));
    await fireEvent.press(sheet.getByRole('button', { name: '编辑 DNSPod 引导 IP' }));
    expect(sheet.queryByLabelText('DoH 服务地址')).toBeNull();
    const field = sheet.getByDisplayValue('9.9.9.9');
    await fireEvent.changeText(field, '127.0.0.1');
    expect(sheet.getByRole('alert', { name: /公网/ })).toBeTruthy();
    const seeds = ['8.8.4.4'];
    await fireEvent.changeText(field, seeds[0]);
    await fireEvent.press(sheet.getByRole('button', { name: '返回服务列表' }));
    expect(sheet.getByRole('radio', { name: /DNSPod.*已设置引导 IP/, checked: true })).toBeTruthy();
    expect(sheet.queryByText(/8\.8\.4\.4/)).toBeNull();
    await confirm({ ...dnsPod, seeds }, { presetSeeds: { ...storedDoh.presetSeeds, [dnsPod.url]: seeds } });
  });

  it('shows and applies the saved independent ECH service when switching DoH presets after recovery', async () => {
    const { sheet, confirm } = await editRecoveredDoh();
    await fireEvent.press(sheet.getByText(cloudflare.name));
    await confirm(cloudflare);
  });

  it('keeps the DoH picker closed while storage is unavailable and requires confirmation on discovering damage', async () => {
    const { read, write, apply } = unavailableAtStartup();
    const pending = Promise.withResolvers<string | null>();
    onCleanup(() => pending.resolve(null));
    read.mockReturnValueOnce(pending.promise).mockResolvedValue('{broken');
    const view = await renderRuntimeNetworkSettings();
    const open = () => fireEvent.press(view.getByRole('radio', { name: /DoH \+ ECH/ }));
    await open();
    expect(view.queryByTestId('modal-sheet')).toBeNull();
    expect(view.getByRole('radio', { name: /DoH \+ ECH/ })).toBeDisabled();
    await act(() => pending.reject(new Error('unavailable')));
    expect(view.getByRole('alert', { name: /读取失败/ })).toBeTruthy();
    await open();
    expect(view.queryByTestId('modal-sheet')).toBeNull();
    expect(view.getByRole('alert', { name: /已损坏.*跟随系统/ })).toBeTruthy();
    await fireEvent.press(view.getByRole('radio', { name: /跟随系统/ }));
    expect(view.getByText('重置代理配置？')).toBeTruthy();
    expectNoCalls({ write, apply });
  });

  it('keeps a recovered route blocked across navigation, dismissal and VPN changes until explicit Apply', async () => {
    const { read, write, apply, network } = unavailableAtStartup();
    const pending = Promise.withResolvers<string | null>();
    onCleanup(() => pending.resolve(null));
    const dohUrl = 'https://doh.pub/dns-query';
    read.mockReturnValueOnce(pending.promise);
    const view = await renderRuntimeNetworkSettings();
    const open = () => fireEvent.press(view.getByRole('radio', { name: /DoH \+ ECH/ }));
    await open();
    await navigateToExampleTopic('143');
    await act(() => pending.resolve(JSON.stringify({ ...networkProxy.createEmptyNetworkProxyState(), dohUrl })));
    await act(() => navigationRef.goBack());
    expect(view.queryByTestId('modal-sheet')).toBeNull();
    await open();
    expect(view.getByRole('radio', { name: /^DNSPod/, checked: true })).toBeTruthy();
    await fireEvent.press(view.getByText('取消'));
    for (const type of ['vpn', 'wifi']) {
      network.mockResolvedValue(type);
      await act(async () => DeviceEventEmitter.emit('forumDefaultNetworkChanged'));
    }
    expect(view.queryByText('测试当前网络')).toBeNull();
    expectNoCalls({ write, apply });
    await open();
    await fireEvent.press(view.getByText('应用'));
    expect(apply.mock.calls).toEqual([[{ protocol: 'doh', endpoint: dohUrl }]]);
    expect(write).not.toHaveBeenCalled();
    expect(view.getByText('测试当前网络')).toBeTruthy();
  });

  it('defaults ECH to the DoH provider and applies a separate provider only on confirmation', async () => {
    const { view, runtime } = await openDohPicker();
    const sheet = within(view.getByTestId('modal-sheet'));
    await fireEvent.press(sheet.getByText('DNSPod'));
    await fireEvent.press(sheet.getByText('ECH 配置'));
    expect(sheet.getByRole('radio', { name: /跟随 DoH/, checked: true })).toBeTruthy();
    await fireEvent.press(sheet.getByText('阿里 DNS'));
    await fireEvent.press(sheet.getByText('域名解析'));
    expect(sheet.getByRole('radio', { name: /^DNSPod/, checked: true })).toBeTruthy();
    expect(sheet.getByText('DNSPod · ECH 用 阿里 DNS')).toBeTruthy();
    expectNoCalls({ fetch: runtime.proxy.networkProxyFetcher, mode: runtime.proxy.setNetworkMode });
    await fireEvent.press(sheet.getByText('应用'));
    expect(runtime.proxy.setNetworkMode).toHaveBeenCalledWith('doh', 'https://doh.pub/dns-query', false, {
      echUrl: 'https://dns.alidns.com/dns-query',
      dohServices: []
    });
  });

  it('adds a custom ECH service, validates public addresses and hides the path and bootstrap IPs in the list', async () => {
    const { view, runtime } = await openDohPicker();
    const sheet = within(view.getByTestId('modal-sheet'));
    await fireEvent.press(sheet.getByText('DNSPod'));
    await fireEvent.press(sheet.getByText('ECH 配置'));
    await fireEvent.press(sheet.getByRole('button', { name: '添加自定义服务' }));
    const url = 'https://custom.example/private-path';
    await fireEvent.changeText(sheet.getByLabelText('DoH 服务地址'), url);
    await fireEvent.changeText(sheet.getByLabelText('服务名称'), 'DNSPod');
    expect(sheet.getByRole('alert', { name: /名称已存在/ })).toBeTruthy();
    await fireEvent.changeText(sheet.getByLabelText('服务名称'), '备用解析');
    const ips = sheet.getByLabelText('引导 IP（可选）');
    await fireEvent.changeText(ips, '192.168.0.1');
    expect(sheet.getByRole('alert', { name: /公网/ })).toBeTruthy();
    expect(sheet.getByText('应用')).toBeDisabled();
    await fireEvent.changeText(ips, '1.1.1.1，2606:4700:4700::1111 1.1.1.1');
    await fireEvent.press(sheet.getByRole('button', { name: '返回服务列表' }));
    expect(sheet.getByRole('radio', { name: /备用解析/, checked: true })).toBeTruthy();
    expect(sheet.queryByText(/private-path|1\.1\.1\.1|2606:/)).toBeNull();
    expect(sheet.queryByRole('button', { name: '删除 备用解析' })).toBeNull();
    await fireEvent.press(sheet.getByText('应用'));
    expect(runtime.proxy.setNetworkMode).toHaveBeenCalledWith('doh', 'https://doh.pub/dns-query', false, {
      echUrl: url,
      dohServices: [{ name: '备用解析', url, seeds: ['1.1.1.1', '2606:4700:4700::1111'] }]
    });
  });

  it('edits a shared DoH/ECH entry together and permits deletion only after both selections move away', async () => {
    const name = '共用服务';
    const url = 'https://first.example/';
    const state = {
      ...networkProxy.createEmptyNetworkProxyState(),
      dohUrl: url,
      echUrl: url,
      dohServices: [{ name, url, seeds: ['8.8.8.8'] }]
    };
    const runtime = savedDoh(url, { proxyState: state, confirmedState: state });
    const view = await renderNetworkSettings(runtime);
    const open = () => fireEvent.press(view.getByRole('radio', { name: /DoH \+ ECH/, checked: true }));
    await open();
    const updated = 'https://updated.example/';
    expect(view.queryByRole('button', { name: '编辑 共用服务' })).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '管理服务' }));
    await fireEvent.press(view.getByRole('button', { name: '编辑 共用服务' }));
    expect(view.getByDisplayValue('8.8.8.8')).toBeTruthy();
    await fireEvent.changeText(view.getByLabelText('DoH 服务地址'), updated);
    await fireEvent.press(view.getByText('应用'));
    expect(runtime.proxy.setNetworkMode).toHaveBeenCalledWith('doh', updated, false, {
      echUrl: updated,
      dohServices: [{ name, url: updated, seeds: ['8.8.8.8'] }]
    });
    await open();
    await fireEvent.press(view.getByText('DNSPod'));
    await fireEvent.press(view.getByRole('button', { name: '管理服务' }));
    expect(view.getByRole('button', { name: '删除 共用服务' })).toBeDisabled();
    await fireEvent.press(view.getByRole('button', { name: '返回服务列表' }));
    await fireEvent.press(view.getByText('ECH 配置'));
    await fireEvent.press(view.getByText('跟随 DoH'));
    await fireEvent.press(view.getByRole('button', { name: '管理服务' }));
    await fireEvent.press(view.getByRole('button', { name: '删除 共用服务' }));
    await fireEvent.press(view.getByRole('button', { name: '返回服务列表' }));
    expect(view.queryByRole('radio', { name: /^共用服务/ })).toBeNull();
    await fireEvent.press(view.getByText('应用'));
    expect(runtime.proxy.setNetworkMode).toHaveBeenLastCalledWith('doh', 'https://doh.pub/dns-query', false, {
      echUrl: undefined,
      dohServices: []
    });
  });

  it('keeps the address, validation and actions visible instead of clipping presets above the keyboard', async () => {
    const dismiss = jest.spyOn(Keyboard, 'dismiss');
    const { view } = await openDohPicker();
    await fireEvent.press(view.getByRole('button', { name: '添加自定义服务' }));
    const input = view.getByLabelText('DoH 服务地址');
    const sheet = within(view.getByTestId('modal-sheet'));
    expect(sheet.getByRole('header', { name: '自定义 DoH' })).toBeTruthy();
    try {
      await showAndroidKeyboard(357);
      expect(sheet.queryByRole('radio')).toBeNull();
      expect(sheet.getByLabelText('DoH 服务地址')).toBe(input);
      await fireEvent.changeText(input, 'http://example.invalid/');
      expect(sheet.getByRole('alert', { name: /HTTPS/ })).toBeVisible();
      expect(sheet.getByRole('button', { name: '应用' })).toBeDisabled();
      expect(sheet.getByRole('button', { name: '取消' })).toBeEnabled();
      await fireEvent.press(sheet.getByRole('button', { name: '返回服务列表' }));
      expect(dismiss).toHaveBeenCalled();
    } finally {
      await hideAndroidKeyboard();
    }
    expect(sheet.queryByDisplayValue('http://example.invalid/')).toBeNull();
    await fireEvent.press(sheet.getByRole('button', { name: '添加自定义服务' }));
    expect(sheet.getByDisplayValue('http://example.invalid/')).toBeTruthy();
    await fireEvent.press(sheet.getByRole('button', { name: '返回服务列表' }));
    await fireEvent.press(sheet.getByText('Cloudflare DNS'));
    expect(view.queryByRole('alert')).toBeNull();
    expect(view.getByRole('button', { name: '应用' })).toBeEnabled();
  });

  it('does not reopen the preset list when the keyboard closes during a custom DoH apply', async () => {
    const pending = Promise.withResolvers<void>();
    onCleanup(() => pending.resolve());
    const setNetworkMode = jest.fn<MoreRouteRuntimeValue['proxy']['setNetworkMode']>(() => pending.promise);
    const { view } = await openDohPicker({ setNetworkMode });
    await fireEvent.press(view.getByRole('button', { name: '添加自定义服务' }));
    const input = view.getByLabelText('DoH 服务地址');
    const endpoint = 'https://resolver.example/dns-query';
    try {
      await showAndroidKeyboard(357);
      await fireEvent.changeText(input, endpoint);
      await fireEvent.press(view.getByText('应用'));
      expect(setNetworkMode).toHaveBeenCalledWith('doh', endpoint, false, {
        dohServices: [{ name: 'resolver.example', url: endpoint }]
      });
    } finally {
      await hideAndroidKeyboard();
    }
    expect(view.queryByText('选择 DoH 服务')).toBeNull();
    expect(view.getByDisplayValue(endpoint)).toBe(input);
    await act(async () => pending.reject(new Error('无法应用该服务')));
    expect(view.getByRole('alert', { name: '无法应用该服务' })).toBeVisible();
    expect(view.getByDisplayValue(endpoint)).toBe(input);
    await fireEvent.press(view.getByRole('button', { name: '返回服务列表' }));
    expect(view.getByRole('radio', { name: /resolver.example/, checked: true })).toBeTruthy();
  });

  it('validates custom DoH addresses locally and submits only the corrected address', async () => {
    const { view, runtime } = await openDohPicker();
    expect(runtime.proxy.setNetworkMode).not.toHaveBeenCalled();
    await fireEvent.press(view.getByRole('button', { name: '添加自定义服务' }));
    const input = view.getByLabelText('DoH 服务地址');
    await fireEvent.changeText(input, 'https://');
    expect(view.queryByRole('alert')).toBeNull();
    expect(view.getByText('应用')).toBeDisabled();
    await fireEvent.changeText(input, 'http://dns.example/dns-query');
    expect(view.getByRole('alert', { name: /有效的 HTTPS 地址/ })).toBeTruthy();
    expect(view.getByText('应用')).toBeDisabled();
    await fireEvent.changeText(input, '  https://dns.example/dns-query  ');
    expect(view.queryByRole('alert')).toBeNull();
    expectNoCalls({ fetch: runtime.proxy.networkProxyFetcher, mode: runtime.proxy.setNetworkMode });
    await fireEvent.press(view.getByText('应用'));
    expect(runtime.proxy.setNetworkMode).toHaveBeenCalledWith('doh', 'https://dns.example/dns-query', false, {
      dohServices: [{ name: 'dns.example', url: 'https://dns.example/dns-query' }]
    });
  });

  it('explains that applying DoH will disable the proxy and leaves it active on dismiss', async () => {
    const { view, runtime } = await openDohPicker({
      activeProfile: profile,
      proxyState: { enabled: true, activeId: profile.id, profiles: [profile] },
      effectiveMode: 'proxy',
      applyStatus: 'applied'
    });
    expect(view.getByText('应用后将停用当前代理')).toBeTruthy();
    await fireEvent.press(view.getByText('Edge Smart DoH'));
    await fireEvent.press(view.getByLabelText('关闭 DoH 服务选择'));
    expect(view.getByRole('radio', { name: /应用代理/, checked: true })).toBeTruthy();
    expect(runtime.proxy.setNetworkMode).not.toHaveBeenCalled();
  });

  it('locks the DoH picker during apply, then keeps the failed choice available for correction', async () => {
    const pending = Promise.withResolvers<void>();
    onCleanup(() => pending.resolve());
    const setNetworkMode = jest
      .fn<MoreRouteRuntimeValue['proxy']['setNetworkMode']>()
      .mockResolvedValue(undefined)
      .mockReturnValueOnce(pending.promise);
    const { view } = await openDohPicker({ setNetworkMode });
    await fireEvent.press(view.getByText('Edge Smart DoH'));
    await fireEvent.press(view.getByText('应用'));
    expect(view.getByRole('button', { name: '应用', busy: true })).toBeDisabled();
    expect(view.getByText('取消')).toBeDisabled();
    await fireEvent(view.getByTestId('modal-sheet'), 'requestClose');
    expect(view.getByRole('radio', { name: /Google Public DNS/ })).toBeDisabled();
    await act(() => pending.reject(new Error('无法应用该服务')));
    expect(within(view.getByTestId('modal-sheet')).getByRole('alert', { name: /无法应用该服务/ })).toBeTruthy();
    expect(view.getByRole('radio', { name: /Edge Smart DoH/, checked: true })).toBeTruthy();
    await fireEvent.press(view.getByText('Google Public DNS'));
    expect(view.queryByText(/无法应用该服务/)).toBeNull();
    await fireEvent.press(view.getByText('应用'));
    expect(setNetworkMode).toHaveBeenCalledTimes(2);
    expect(setNetworkMode).toHaveBeenLastCalledWith('doh', 'https://cf-doh.yormb.cn/google/dns-query', false);
    expect(view.queryByText('选择 DoH 服务')).toBeNull();
  });

  it.each(['取消', 'Cloudflare DNS'])('invalidates the old DoH confirmation immediately on %s', async (action) => {
    const { view, runtime } = await openDohPicker();
    await fireEvent.press(view.getByText('Edge Smart DoH'));
    const change = capturePress(
      action === '取消'
        ? view.getByRole('button', { name: action })
        : view.getByRole('radio', { name: /Cloudflare DNS/ })
    );
    const apply = capturePress(view.getByRole('button', { name: '应用' }));
    await act(() => {
      change();
      apply();
    });
    expect(runtime.proxy.setNetworkMode).not.toHaveBeenCalled();
    if (action === '取消') expect(view.queryByTestId('modal-sheet')).toBeNull();
    else expect(view.getByRole('radio', { name: /Cloudflare DNS/, checked: true })).toBeTruthy();
  });

  it('keeps the last custom address when edits and an old confirmation arrive together', async () => {
    const { view, runtime } = await openDohPicker();
    await fireEvent.press(view.getByRole('button', { name: '添加自定义服务' }));
    const address = () => view.getByLabelText('DoH 服务地址');
    await fireEvent.changeText(address(), 'https://old.example/');
    const edit = address().props.onChangeText;
    const apply = capturePress(view.getByRole('button', { name: '应用' }));
    await act(() => {
      edit('https://next.example/dns');
      edit('https://next.example/dns-query');
      apply();
    });
    expect(runtime.proxy.setNetworkMode).not.toHaveBeenCalled();
    await fireEvent.press(view.getByRole('button', { name: '应用' }));
    expect(runtime.proxy.setNetworkMode).toHaveBeenCalledWith('doh', 'https://next.example/dns-query', false, {
      dohServices: [{ name: 'next.example', url: 'https://next.example/dns-query' }]
    });
  });

  it('keeps the four-site result after a resolver rename but retires it after changing ECH alone', async () => {
    const apply = jest.fn(async () => ({ ok: true }));
    installNetworkModule({ applyProxy: apply, getSystemNetworkState: async () => ({ type: 'wifi', identity: 'one' }) });
    const dohUrl = 'https://resolver.example/dns-query';
    const state = {
      ...networkProxy.createEmptyNetworkProxyState(),
      dohUrl,
      dohServices: [{ name: '原名称', url: dohUrl, seeds: [] }]
    };
    jest.spyOn(SecureStore, 'getItemAsync').mockResolvedValue(JSON.stringify(state));
    jest.spyOn(SecureStore, 'setItemAsync').mockResolvedValue(undefined);
    const networkProxyFetcher = jest.fn<Fetcher>(async () => new Response('ok'));
    const view = await renderRuntimeNetworkSettings(networkProxyFetcher);
    const open = () => fireEvent.press(view.getByRole('radio', { name: /DoH \+ ECH/, checked: true }));
    await fireEvent.press(await view.findByText('测试当前网络'));
    expect(await view.findAllByText(/可访问 · HTTP 200/)).toHaveLength(4);
    await open();
    await fireEvent.press(view.getByRole('button', { name: '管理服务' }));
    await fireEvent.press(view.getByRole('button', { name: '编辑 原名称' }));
    await fireEvent.changeText(view.getByLabelText('服务名称'), '新名称');
    await fireEvent.press(view.getByText('应用'));
    expect(await view.findByText('新名称')).toBeTruthy();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(view.getAllByText(/可访问 · HTTP 200/)).toHaveLength(4);
    await open();
    await fireEvent.press(view.getByText('ECH 配置'));
    await fireEvent.press(view.getByText('DNSPod'));
    await fireEvent.press(view.getByText('应用'));
    expect(apply).toHaveBeenCalledTimes(2);
    expect(view.queryByText(/可访问 · HTTP 200/)).toBeNull();
    expect(view.getByRole('button', { name: '测试当前网络' })).toBeEnabled();
    expect(networkProxyFetcher).toHaveBeenCalledTimes(4);
  });

  it('reports three failed DoH transports after all four manual checks, then clears evidence after receiving HTTP responses', async () => {
    const { begin, finish, measure } = dohMeasurement();
    const slow = Promise.withResolvers<Response>();
    onCleanup(() => slow.resolve(new Response('ok')));
    const fetcher = jest.fn<Fetcher>(async (url) => {
      if (url.includes('yaohuo.me')) return slow.promise;
      throw new Error('Network request failed');
    });
    const runtime = savedDoh('https://dns.alidns.com/dns-query', {
      networkProxyFetcher: fetcher,
      systemNetwork: { type: 'wifi' }
    });
    const view = await renderNetworkSettings(runtime);
    expectNoCalls({ begin, finish, measure, fetcher });
    await fireEvent.press(view.getByText('测试当前网络'));
    expect(begin).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(begin.mock.invocationCallOrder[0]).toBeLessThan(fetcher.mock.invocationCallOrder[0]);
    expect(finish).not.toHaveBeenCalled();
    await act(async () => slow.resolve(new Response('ok')));
    expect(finish).toHaveBeenCalledWith(begin.mock.calls[0][0], 3);
    fetcher.mockImplementation(async (url) =>
      url.includes('linux.do')
        ? new Response('<title>Just a moment</title>', { status: 403, headers: { 'content-type': 'text/html' } })
        : new Response('', { status: 503 })
    );
    await fireEvent.press(view.getByText('重新测试'));
    expect(begin.mock.calls[0][0]).not.toBe(begin.mock.calls[1][0]);
    expect(finish).toHaveBeenLastCalledWith(begin.mock.calls[1][0], 0);
    expect(view.getByText(/需网站验证 · HTTP 403/)).toBeTruthy();
    expect(fetcher).toHaveBeenCalledTimes(8);
    expectNoCalls({ measure, mode: runtime.proxy.setNetworkMode });
  });

  it('cancels a partial check and records only the new four-site result, including an anonymous NodeSeek 403', async () => {
    const { begin, finish } = dohMeasurement();
    const slow = Promise.withResolvers<Response>();
    onCleanup(() => slow.resolve(new Response('ok')));
    const fetcher = jest.fn<Fetcher>(async (url) => (url.includes('nodeseek') ? slow.promise : new Response('ok')));
    const view = await renderNetworkSettings(
      savedDoh('https://doh.pub/dns-query', {
        networkProxyFetcher: fetcher,
        systemNetwork: { type: 'wifi' }
      })
    );
    await fireEvent.press(view.getByText('测试当前网络'));
    await fireEvent.press(await view.findByRole('button', { name: '取消测试' }));
    expect(fetcher.mock.calls.find(([url]) => url.includes('nodeseek'))?.[1]?.signal?.aborted).toBe(true);
    expect(finish).not.toHaveBeenCalled();
    fetcher.mockImplementation(async (url) => new Response('', { status: url.includes('nodeseek') ? 403 : 200 }));
    await fireEvent.press(view.getByText('测试当前网络'));
    await act(async () => slow.resolve(new Response('', { status: 503 })));
    expect(view.getByText('4/4 站连接正常')).toBeTruthy();
    expect(view.getByText('连接正常 · HTTP 403')).toBeTruthy();
    expect(view.queryByText(/HTTP 503/)).toBeNull();
    expect(finish).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledWith(begin.mock.calls[1][0], 0);
  });

  it.each(['unmount', 'route', 'network'])(
    'does not publish abandoned manual DoH evidence after %s',
    async (action) => {
      const { begin, finish } = dohMeasurement();
      const slow = Promise.withResolvers<Response>();
      onCleanup(() => slow.resolve(new Response('ok')));
      const runtime = savedDoh('https://doh.pub/dns-query', {
        networkProxyFetcher: () => slow.promise,
        systemNetwork: { type: 'wifi' }
      });
      const view = await renderNetworkSettings(runtime);
      await fireEvent.press(view.getByText('测试当前网络'));
      expect(begin).toHaveBeenCalledTimes(1);
      if (action === 'unmount') await view.unmount();
      if (action === 'route')
        await view.rerender(
          networkSettingsTree(savedDoh('https://dns.google/dns-query', { systemNetwork: runtime.proxy.systemNetwork }))
        );
      if (action === 'network')
        await view.rerender(
          networkSettingsTree({ ...runtime, proxy: { ...runtime.proxy, systemNetwork: { type: 'cellular' } } })
        );
      await act(async () => slow.resolve(new Response('ok')));
      expect(finish).not.toHaveBeenCalled();
    }
  );

  it('tests the four sites over the current route and keeps website verification available', async () => {
    const { begin, finish } = dohMeasurement();
    const slow = Promise.withResolvers<Response>();
    onCleanup(() => slow.resolve(new Response('', { status: 503 })));
    const fetcher = jest.fn<Fetcher>(async (url) => {
      if (url.includes('yaohuo.me')) return slow.promise;
      if (url.includes('linux.do'))
        return new Response('<title>Just a moment</title>', { status: 403, headers: { 'content-type': 'text/html' } });
      if (url.includes('v2ex.com')) throw new Error('Network request failed');
      return new Response('<html>forum</html>', { status: 200 });
    });
    const runtime = createMoreRouteRuntime({ proxy: { networkProxyFetcher: fetcher } });
    const view = await renderNetworkSettings(runtime);
    expect(view.getByRole('radio', { name: /跟随系统/, checked: true })).toBeTruthy();
    expect(view.getByRole('radio', { name: /应用代理/, checked: false })).toBeTruthy();
    await fireEvent.press(view.getByText('测试当前网络'));
    expect(await view.findByText(/可访问 · HTTP 200/)).toBeTruthy();
    expect(view.getByText(/需网站验证 · HTTP 403/)).toBeTruthy();
    expect(view.getByText('连接失败')).toBeTruthy();
    expect(view.getByText('测试中')).toBeTruthy();
    expect(view.getByText('已完成 3/4 站')).toBeTruthy();
    await act(async () => slow.resolve(new Response('', { status: 503 })));
    expect(await view.findByText(/站点返回错误 · HTTP 503/)).toBeTruthy();
    expect(view.getByText('1 站需验证 · 2 站异常')).toBeTruthy();
    expectNoCalls({ begin, finish });
    expect(fetcher.mock.calls.every(([, init]) => init?.credentials === 'omit')).toBe(true);
    expect(fetcher.mock.calls.map(([url]) => url).sort()).toEqual(
      ['https://linux.do/', 'https://www.nodeseek.com/', 'https://www.v2ex.com/', 'https://www.yaohuo.me/'].sort()
    );
    await fireEvent.press(view.getByText('打开网站验证页'));
    expect(runtime.account.center.command).toHaveBeenCalledWith({ type: 'open-linuxdo-verification' });
    const queuedTest = capturePress(view.getByRole('button', { name: '重新测试' }));
    await fireEvent.press(view.getByText('网络日志'));
    await act(async () => queuedTest());
    expect(fetcher).toHaveBeenCalledTimes(4);
  });
});

async function renderWarmMore(
  runtimeOrProvider: MoreRouteRuntimeValue | React.ComponentType<{ children: React.ReactNode }>
) {
  const queryClient = createMoreTestQueryClient();
  const defaults = queryClient.getDefaultOptions();
  queryClient.setDefaultOptions({ ...defaults, mutations: { ...defaults.mutations, gcTime: Infinity } });
  const subscription = Linking.addEventListener('url', () => {});
  const addEventListener = jest.fn<typeof Linking.addEventListener>(() => subscription);
  const linking = { addEventListener, getInitialURL: async () => null };
  const Provider =
    typeof runtimeOrProvider === 'function'
      ? runtimeOrProvider
      : ({ children }: { children: React.ReactNode }) => (
          <MoreRouteRuntimeProvider value={runtimeOrProvider}>{children}</MoreRouteRuntimeProvider>
        );
  function Routes() {
    const onReady = useAppDeepLinkNavigation(linking, undefined, {
      onDiscourseAuthRedirect: () => undefined,
      onInitialUrlRead: () => undefined
    });
    return (
      <NavigationContainer ref={navigationRef} onReady={onReady}>
        <MoreStack.Navigator screenOptions={{ headerShown: false }}>
          <MoreStack.Screen name="MainTabs" component={MoreTabScreen} />
          <MoreStack.Screen name="Topic">{() => <Text>通过链接打开的主题</Text>}</MoreStack.Screen>
          <MoreStack.Screen name="ReadingSettings" component={ReadingSettingsRoute} />
          <MoreStack.Screen name="NetworkSettings" component={NetworkSettingsRoute} />
        </MoreStack.Navigator>
      </NavigationContainer>
    );
  }
  const view = await render(
    <QueryClientProvider client={queryClient}>
      <Provider>
        <Routes />
      </Provider>
    </QueryClientProvider>
  );
  const followLink = () => {
    const [[, onUrl]] = addEventListener.mock.calls;
    onUrl({ url: 'https://linux.do/t/topic/123' });
    expect(navigationRef.getCurrentRoute()?.name).toBe('Topic');
  };
  const followLinkThen = (action?: () => unknown) =>
    act(async () => {
      followLink();
      await action?.();
    });
  const goBack = () => act(() => navigationRef.goBack());
  return { view, queryClient, followLink, followLinkThen, goBack };
}
describe('More screen state and actions', () => {
  it('consumes the management intent once and closes the latest account surfaces on blur, preserving appearance', async () => {
    const initialClose = jest.fn();
    const latestClose = jest.fn();
    const runtime = createMoreRouteRuntime();
    runtime.account.surfaces.closeAll = initialClose;
    const { view, goBack, followLinkThen } = await renderWarmMore(runtime);
    expect(view.getByLabelText('展开内容源')).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ expanded: false })
    );
    await act(() =>
      navigationRef.navigate('MainTabs', { screen: 'more', params: { intent: 'manage-content-sources' } })
    );
    await waitFor(() => expect(navigationRef.getCurrentRoute()?.params).toEqual({}));
    await fireEvent.press(view.getByLabelText('收起内容源'));
    runtime.account.surfaces.closeAll = latestClose;
    await fireEvent.press(view.getByLabelText('展开外观'));
    expectNoCalls({ initialClose, latestClose });
    const proxy = view.getByTestId('more-proxy');
    await followLinkThen(() => fireEvent.press(proxy));
    expect(navigationRef.getCurrentRoute()?.name).toBe('Topic');
    expect(initialClose).not.toHaveBeenCalled();
    expect(latestClose).toHaveBeenCalledTimes(1);
    await goBack();
    expect(view.getByLabelText('收起外观')).toBeTruthy();
    expect(view.getByLabelText('展开内容源')).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ expanded: false })
    );
    await fireEvent.press(view.getByTestId('more-proxy'));
    expect(navigationRef.getCurrentRoute()?.name).toBe('NetworkSettings');
  });
  it('checks the restored account only for the visible site, including the default chosen before restore', async () => {
    const checkRestoredAccount = jest.fn<MoreAccount['read']['checkRestoredAccount']>();
    const props = moreProps({ account: { read: { checkRestoredAccount } } });
    const view = await render(<MoreScreen {...props} />);
    const saved = loggedInSessions({ nodeseek: nodeSeekUser(), linuxdo: linuxDoUser('7') });
    const pending = { identityTrust: 'unknown', hasConfirmedAccount: false, restoredAccountPending: true } as const;
    const sessions = {
      ...saved,
      nodeseek: { ...saved.nodeseek, ...pending },
      linuxdo: { ...saved.linuxdo, ...pending }
    };
    await view.rerender(accountScreen(props, { active: false, read: { sessions } }));
    await view.rerender(accountScreen(props, { surfaces: { nodeseek: true }, read: { sessions } }));
    expect(checkRestoredAccount).not.toHaveBeenCalled();
    await view.rerender(accountScreen(props, { read: { sessions } }));
    await view.rerender(accountScreen(props, { read: { sessions: { ...sessions } } }));
    expect(checkRestoredAccount.mock.calls).toEqual([['nodeseek']]);
    await fireEvent.press(view.getByTestId('account-site-linuxdo'));
    expect(checkRestoredAccount.mock.calls).toEqual([['nodeseek'], ['linuxdo']]);
    const failed = { ...sessions.linuxdo, restoredAccountPending: undefined, lastError: '核对失败' };
    await view.rerender(accountScreen(props, { read: { sessions: { ...sessions, linuxdo: failed } } }));
    expect(checkRestoredAccount).toHaveBeenCalledTimes(2);
  });

  it('closes account documents before navigating to LD Store', async () => {
    const props = linuxDoProps();
    const steps: string[] = [];
    props.account.surfaces.closeAll = () => {
      steps.push('close');
    };
    props.account.center.openLinuxDoStore = () => {
      steps.push('store');
    };
    const { view } = await renderWarmMore(createMoreRouteRuntime({ props }));
    await fireEvent.press(await view.findByText('LD 士多'));
    expect(steps).toEqual(['close', 'store']);
  });

  it.each(['导出备份文件', '选择备份文件恢复'] as const)(
    'ignores a queued %s after a warm link and completes a chooser started while focused',
    async (label) => {
      const content = '{"version":2}';
      const uri = 'content://fixture/reader-backup';
      const save = Promise.withResolvers<{ status: 'saved'; byteCount: number }>();
      const choose = Promise.withResolvers<{ canceled: false; assets: { uri: string; size: number }[] }>();
      onCleanup(() => {
        save.resolve({ status: 'saved', byteCount: content.length });
        choose.resolve({ canceled: false, assets: [{ uri, size: content.length }] });
      });
      mockSaveBackupDocument.mockReset().mockReturnValue(save.promise);
      mockChooseBackupDocument.mockReset().mockReturnValue(choose.promise);
      mockReadBackupDocument.mockReset().mockResolvedValue(content);
      const runtime = createMoreRouteRuntime({ reader: { exportBackup: jest.fn(async () => content) } });
      const { view, followLink, followLinkThen, goBack } = await renderWarmMore(runtime);
      await fireEvent.press(view.getByLabelText('展开备份 / 恢复'));
      const queued = view.getByLabelText(label);
      await followLinkThen(() => fireEvent.press(queued));
      expectNoCalls({ mockSaveBackupDocument, mockChooseBackupDocument });

      await goBack();
      await fireEvent.press(view.getByLabelText(label));
      if (label === '导出备份文件') {
        await waitFor(() =>
          expect(mockSaveBackupDocument).toHaveBeenCalledWith(expect.stringMatching(/\.json$/), content)
        );
      } else {
        expect(mockChooseBackupDocument).toHaveBeenCalledTimes(1);
      }
      await act(async () => {
        followLink();
        save.resolve({ status: 'saved', byteCount: content.length });
        choose.resolve({ canceled: false, assets: [{ uri, size: content.length }] });
      });
      if (label === '选择备份文件恢复') {
        expect(mockReadBackupDocument).toHaveBeenCalledWith(uri, expect.any(Number));
        expect(runtime.reader.importBackup).toHaveBeenCalledWith(content);
      }
      await waitFor(() =>
        expect(runtime.notify).toHaveBeenCalledWith(label === '导出备份文件' ? '备份已保存到所选位置' : '备份已恢复')
      );
    }
  );

  it('ignores queued install and release-note links after a warm link and permits fresh actions after returning', async () => {
    const installAppUpdate = jest.fn(async () => undefined);
    const notesUrl = 'https://example.test/release-notes';
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    const runtime = createMoreRouteRuntime({
      update: {
        phase: 'idle',
        appUpdateBusy: false,
        downloadProgress: createAppUpdateProgress(),
        appUpdateMessage: '',
        installAppUpdate,
        artifact: { kind: 'verified', bytes: 200, update: createUpdateInfo({ notes: `[本次修复](${notesUrl})` }) }
      }
    });
    const { view, followLinkThen, goBack } = await renderWarmMore(runtime);
    const queued = view.getByLabelText('安装');
    const queuedLink = view.getByText('本次修复');
    await followLinkThen(async () => {
      await fireEvent.press(queued);
      await fireEvent.press(queuedLink);
    });
    expectNoCalls({ installAppUpdate, open });

    await goBack();
    await fireEvent.press(view.getByText('本次修复'));
    expect(open.mock.calls).toEqual([[notesUrl]]);
    open.mockRejectedValueOnce(new Error('无法启动浏览器'));
    await fireEvent.press(view.getByText('本次修复'));
    await waitFor(() => expect(runtime.notify).toHaveBeenCalledWith('无法启动浏览器'));
    await fireEvent.press(view.getByLabelText('安装'));
    expect(installAppUpdate).toHaveBeenCalledTimes(1);
  });

  it.each(['success', 'failure'] as const)(
    'settles a More font download after returning from another route (%s)',
    async (outcome) => {
      const runtime = createMoreRouteRuntime();
      const font = downloadableReaderFonts.find(({ name }) => name === 'Inter')!;
      const downloaded = Promise.withResolvers<LocalReaderFont>();
      onCleanup(() => downloaded.resolve(font));
      mockInstallFont.mockImplementationOnce(() => downloaded.promise);
      spyMeasureInWindow(160, 240, 180, 44);
      const { view, queryClient, goBack } = await renderWarmMore(runtime);
      await pressLabels(view, '展开外观', '阅读字体，思源黑体');
      await fireEvent.press(await view.findByRole('menuitem', { name: 'Inter，安装' }));
      await waitFor(() => expect(mockInstallFont).toHaveBeenCalledTimes(1));
      await fireEvent.press(view.getByRole('button', { name: '关闭阅读字体选择' }));
      await act(() => navigationRef.navigate('ReadingSettings'));
      await fireEvent.press(await view.findByLabelText('阅读字体，正在连接…'));
      await fireEvent.press(await view.findByRole('menuitem', { name: '跟随系统' }));
      await goBack();
      expect(await view.findByLabelText('收起外观')).toBeTruthy();
      if (outcome === 'failure') {
        await act(async () => downloaded.reject(new Error('字体下载失败，请重试。')));
        expect(await view.findByRole('alert')).toHaveTextContent('字体下载失败，请重试。');
        await fireEvent.press(view.getByLabelText('阅读字体，思源黑体'));
        expect(await view.findByRole('menuitem', { name: 'Inter，重试' })).toBeEnabled();
      } else {
        await act(async () => downloaded.resolve(font));
        await waitFor(() =>
          expect(queryClient.getQueryData(localReaderFontRegistration(font.family).queryKey)).toBe(true)
        );
        expect(await view.findByLabelText('阅读字体，思源黑体')).toBeTruthy();
      }
      expect(jest.mocked(runtime.reader.updateSettings).mock.calls).toEqual([[{ fontFamily: 'system' }]]);
    }
  );

  it('keeps download progress and the appearance controls responsive on the same page', async () => {
    const queryClient = createMoreTestQueryClient();
    const downloadProgress = createAppUpdateProgress(appUpdateProgress(0, 100));
    const runtime = createMoreRouteRuntime({ update: { downloadProgress } });
    const reader = runtime.reader;
    const navigator = (
      <NavigationContainer>
        <MoreTabScreen />
      </NavigationContainer>
    );
    const screen = (value: MoreRouteRuntimeValue) => (
      <QueryClientProvider client={queryClient}>
        <MoreRouteRuntimeProvider value={value}>{navigator}</MoreRouteRuntimeProvider>
      </QueryClientProvider>
    );
    const view = await render(screen(runtime));
    await fireEvent.press(view.getByLabelText('展开外观'));
    expect(view.getAllByText('100%')).toHaveLength(2);
    for (const percent of [10, 100]) {
      await act(async () => {
        downloadProgress.set(appUpdateProgress(percent, 100));
      });
      expect(view.getByRole('button', { name: '暂停下载' }).props.accessibilityValue.now).toBe(percent);
    }

    await view.rerender(
      screen({
        ...runtime,
        reader: { ...reader, settings: { ...reader.settings, fontScale: 1.15 } }
      })
    );
    expect(view.getByText('115%')).toBeTruthy();
    expect(view.getByRole('button', { name: '暂停下载' }).props.accessibilityValue.now).toBe(100);
  });

  it.each(['manual', 'parent', 'edit', 'close before render', 'edit before render'] as const)(
    'does not apply stale NodeImage events after %s (ACCOUNT-04)',
    async (change) => {
      const save = jest.fn(async (_value: string) => true);
      const nodeImageKey = {
        authorized: true,
        saved: true,
        authorize: jest.fn(async () => undefined),
        clear: jest.fn(),
        save
      };
      const { view } = await renderWarmMore(
        createMoreRouteRuntime({
          props: moreProps({ account: { center: { nodeImageKey } } })
        })
      );
      const press = (label: string) => fireEvent.press(view.getByLabelText(label));
      const parent = () => fireEvent.press(view.getByRole('button', { name: /^NodeImage 授权/ }));
      const input = () => view.getByLabelText('NodeImage API Key 输入');
      const button = () => view.getByRole('button', { name: '保存 Key' });
      await fireEvent.press(view.getByTestId('account-site-nodeseek'));
      await press('站点设置');
      await parent();
      await press('手动粘贴备用');
      await fireEvent.changeText(input(), 'first');
      const lateInput = input().props.onChangeText;
      const lateSave = capturePress(button());
      if (change === 'close before render' || change === 'edit before render') {
        const close = capturePress(view.getByLabelText('收起手动备用'));
        await act(() => {
          if (change === 'close before render') close();
          lateInput('second');
          lateSave();
        });
        expect(save.mock.calls).toHaveLength(0);
        if (change === 'edit before render') expect(input().props.value).toBe('second');
        else expect(view.queryByLabelText('NodeImage API Key 输入')).toBeNull();
        return;
      }
      if (change === 'parent') {
        await parent();
        await parent();
      } else if (change === 'manual') await press('收起手动备用');
      if (change !== 'edit') await press('手动粘贴备用');
      await fireEvent.changeText(input(), 'second');
      if (change !== 'edit') await act(() => lateInput('late'));
      await act(() => lateSave());
      expect(save.mock.calls).toHaveLength(0);
      expect(input().props.value).toBe('second');
      await fireEvent.press(button());
      expect(save).toHaveBeenCalledWith('second');
    }
  );

  it.each(['获取 / 恢复授权', '清除 Key', '保存 Key'] as const)(
    'ignores a queued NodeImage %s after opening a warm deep link and keeps a new action available',
    async (action) => {
      const panel = jest.spyOn(nodeSeekPanels, 'NodeSeekServicesPanel');
      const fixtureKey = 'synthetic-local-credential';
      let savedKey: string | null = fixtureKey;
      const nativeDelete = jest.spyOn(SecureStore, 'deleteItemAsync').mockImplementation(async (storageKey) => {
        if (storageKey === NODEIMAGE_API_KEY_STORAGE_KEY) savedKey = null;
      });
      const authorize = jest.fn(async () => undefined);
      const save = jest.fn(async (_value: string) => true);
      const runtime = createMoreRouteRuntime({
        props: moreProps({
          account: {
            center: { nodeImageKey: { authorized: true, saved: true, authorize, clear: clearNodeImageApiKey, save } }
          }
        })
      });
      const { view, followLinkThen, goBack } = await renderWarmMore(runtime);
      async function showKeyAction() {
        if (!view.queryByLabelText('站点设置')) await fireEvent.press(view.getByTestId('account-site-nodeseek'));
        if (!view.queryByRole('button', { name: /^NodeImage 授权/ })) {
          await fireEvent.press(view.getByLabelText('站点设置'));
        }
        if (!view.queryByRole('button', { name: '清除 Key' })) {
          await fireEvent.press(view.getByRole('button', { name: /^NodeImage 授权/ }));
        }
        if (action === '保存 Key') {
          if (!view.queryByLabelText('NodeImage API Key 输入')) {
            await fireEvent.press(view.getByLabelText('手动粘贴备用'));
          }
          await fireEvent.changeText(view.getByLabelText('NodeImage API Key 输入'), fixtureKey);
        }
      }
      await showKeyAction();
      const queued = panel.mock.calls.at(-1)![0];
      await followLinkThen(() =>
        fireEvent.press(view.getByRole('button', { name: action, includeHiddenElements: true }))
      );
      expect(nativeDelete).not.toHaveBeenCalled();
      expect(savedKey).toBe(fixtureKey);
      expectNoCalls({ authorize, save });

      await goBack();
      await act(async () => {
        if (action === '保存 Key') await queued.onSaveApiKey(fixtureKey);
        else if (action === '清除 Key') queued.onClearApiKey();
        else queued.onAuthorizeApiKey();
      });
      expectNoCalls({ nativeDelete, authorize, save });
      await showKeyAction();
      await fireEvent.press(view.getByRole('button', { name: action }));
      if (action === '清除 Key') {
        await waitFor(() => expect(nativeDelete).toHaveBeenCalledWith(NODEIMAGE_API_KEY_STORAGE_KEY));
        expect(savedKey).toBeNull();
      } else if (action === '保存 Key') expect(save).toHaveBeenCalledWith(fixtureKey);
      else expect(authorize).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    { label: '普通签到', random: false },
    { label: '随机签到', random: true }
  ])(
    'does not send a queued $label after a warm deep link and sends a fresh choice once',
    async ({ label, random }) => {
      const user = nodeSeekUser();
      const ticket = { source: user.source, identityKey: 'nodeseek:42', sessionEpoch: 0 };
      const fetcher = jest.fn<Fetcher>(async (_input, init) => {
        prepareRequestToSend(init);
        return Response.json({ success: true });
      });
      const readAttendance = async (): Promise<NodeSeekAttendanceBoard> => ({
        ...emptyNodeSeekAttendanceBoard(user.id),
        record: fetcher.mock.calls.length
          ? { id: '1', memberId: user.id, dayId: 8, gain: 2, createdAt: '2026-11-20T00:00:00.000Z' }
          : null
      });
      const runtime = createMoreRouteRuntime({
        props: nodeSeekProps(user, {
          getUserDetails: async () => user,
          getNodeSeekAccountOverview: async () => ({ source: 'nodeseek', userId: user.id, profile: user, coin: 5 }),
          getNodeSeekAttendanceBoard: readAttendance
        })
      });
      function AttendanceRuntime({ children }: { children: React.ReactNode }) {
        const controller = useNodeSeekCheckInController({
          currentSessionTicket: ticket,
          ensureWritableSession: async () => ticket,
          fetcher,
          isWritableSessionTicketCurrent: (candidate) => candidate === ticket,
          getNodeSeekUserAgent: () => 'fixture',
          notify: runtime.notify,
          onSessionExpired: () => {},
          readAttendance
        });
        const nodeSeek: AccountCenter['nodeSeek'] = {
          busy: controller.busy,
          state: controller.state,
          checkIn: controller.checkIn,
          observeBoard: controller.observeBoard
        };
        const account = { ...runtime.account, center: { ...runtime.account.center, nodeSeek } };
        return <MoreRouteRuntimeProvider value={{ ...runtime, account }}>{children}</MoreRouteRuntimeProvider>;
      }
      const panel = jest.spyOn(nodeSeekPanels, 'NodeSeekAttendancePanel');
      const { view, followLinkThen, goBack } = await renderWarmMore(AttendanceRuntime);
      expect(await view.findByLabelText(label)).toBeEnabled();
      const queued = panel.mock.calls.at(-1)![0].onCheckIn;
      await followLinkThen(() => fireEvent.press(view.getByLabelText(label, { includeHiddenElements: true })));
      expect(fetcher).not.toHaveBeenCalled();

      await goBack();
      await act(async () => queued(random));
      expect(fetcher).not.toHaveBeenCalled();
      await fireEvent.press(await view.findByLabelText(label));
      await waitFor(() => expect(view.getByText('今日已签到 · 获得 2 鸡腿')).toBeTruthy());
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(fetcher).toHaveBeenCalledWith(
        `https://www.nodeseek.com/api/attendance?random=${random}`,
        expect.objectContaining({ method: 'POST' })
      );
    }
  );

  it.each(['selected', 'draft', 'save'] as const)(
    'rejects a late %s proxy action after a warm topic link',
    async (mode) => {
      const profile = {
        id: 'fixture-proxy',
        name: '测试代理',
        protocol: 'http' as const,
        host: 'proxy.example.test',
        port: 8080
      };
      const deleteProfile = jest.fn(async (_id: string) => undefined);
      const upsertProfile = jest.fn<MoreRouteRuntimeValue['proxy']['upsertProxyProfile']>(async () => undefined);
      const write = mode === 'save' ? upsertProfile : deleteProfile;
      const runtime = createMoreRouteRuntime({
        proxy: {
          activeProfile: profile,
          proxyState: { activeId: profile.id, enabled: true, profiles: [profile] },
          deleteProxyProfile: deleteProfile,
          upsertProxyProfile: upsertProfile
        }
      });
      const alert = spyAlert();
      const { view, followLinkThen, goBack } = await renderWarmMore(runtime);
      async function prepareAction() {
        if (navigationRef.getCurrentRoute()?.name !== 'NetworkSettings') {
          await fireEvent.press(view.getByTestId('more-proxy'));
          await fireEvent.press(view.getByText('管理代理'));
        }
        if (mode === 'save') {
          await openAndFillNewProxyForm(view, '新代理');
          return () => fireEvent.press(view.getByLabelText('确定', { includeHiddenElements: true }));
        }
        if (mode === 'selected') {
          await fireEvent(view.getByText(profile.name), 'longPress');
          await fireEvent.press(view.getByLabelText('删除选中的代理'));
        } else {
          await fireEvent.press(view.getByLabelText('编辑代理'));
          await fireEvent.press(view.getByRole('button', { name: '删除' }));
        }
        const confirm = findAlertAction(alert, (action) => action.style === 'destructive');
        if (!confirm) throw new Error('Missing destructive proxy confirmation');
        return confirm;
      }
      const oldAction = await prepareAction();
      expect(write).not.toHaveBeenCalled();
      await followLinkThen(oldAction);
      expect(view.getByText('通过链接打开的主题')).toBeTruthy();
      expect(write).not.toHaveBeenCalled();
      await goBack();
      const currentAction = await prepareAction();
      if (mode !== 'save') await act(async () => oldAction());
      expect(write).not.toHaveBeenCalled();
      await act(async () => currentAction());
      expect(write).toHaveBeenCalledTimes(1);
      if (mode === 'save') expect(upsertProfile).toHaveBeenCalledWith(expect.objectContaining({ name: '新代理' }));
      else expect(deleteProfile).toHaveBeenCalledWith(profile.id);
    }
  );

  it('keeps appearance content measurable while collapsed and discards unfinished font-size previews', async () => {
    const updateSettings = jest.fn();
    const props = moreProps();
    function AppearanceHarness() {
      const [visible, setVisible] = useState(false);
      const [settings, setSettings] = useState(readerData.settings);
      return (
        <MoreScreen
          {...props}
          utilities={{
            ...props.utilities,
            settings: {
              value: settings,
              visible,
              changeVisible: setVisible,
              update: (patch) => {
                updateSettings(patch);
                setSettings((current) => ({ ...current, ...patch }));
              }
            }
          }}
        />
      );
    }
    const view = await render(<AppearanceHarness />);
    const slider = view.getByTestId('appearance-reading-font-scale-slider', { includeHiddenElements: true });
    await fireEvent.press(view.getByLabelText('展开外观'));
    expect(view.getByTestId('appearance-reading-font-scale-slider')).toBe(slider);
    for (const control of [slider, view.getByTestId('appearance-interface-font-scale-slider')]) {
      for (const [edge, value] of [
        ['min', control.props.minimumValue],
        ['max', control.props.maximumValue]
      ] as const) {
        await fireEvent(control, 'valueChange', value);
        const { accessibilityValue } = control.props;
        expect(accessibilityValue[edge]).toBe(Math.round(value * 100));
        expect(accessibilityValue.now).toBe(accessibilityValue[edge]);
      }
    }
    await fireEvent(slider, 'valueChange', 1.15);
    expect(view.getByText('115%')).toBeTruthy();
    expect(slider.props.accessibilityValue.now).toBe(115);
    expect(updateSettings).not.toHaveBeenCalled();

    await fireEvent.press(view.getByLabelText('收起外观'));
    expect(view.getByTestId('appearance-reading-font-scale-slider', { includeHiddenElements: true })).toBe(slider);
    expect(view.queryByLabelText('增大阅读字号')).toBeNull();
    expect(slider.props.accessibilityValue.now).toBe(100);
    await fireEvent.press(view.getByLabelText('增大阅读字号', { includeHiddenElements: true }));
    await act(async () => {
      slider.props.onRNCSliderValueChange({ nativeEvent: { value: 1.3 } });
      slider.props.onRNCSliderSlidingComplete({ nativeEvent: { value: 1.3 } });
    });
    expect(slider.props.accessibilityValue.now).toBe(100);
    expect(updateSettings).not.toHaveBeenCalled();

    await fireEvent.press(view.getByLabelText('展开外观'));
    expect(view.getByTestId('appearance-reading-font-scale-slider')).toBe(slider);
    expect(view.getAllByText('100%')).toHaveLength(2);
    await fireEvent(view.getByTestId('appearance-reading-font-scale-slider'), 'slidingComplete', 1.1);
    expect(updateSettings.mock.calls).toEqual([[{ fontScale: 1.1 }]]);
    await fireEvent.press(view.getByLabelText('收起外观'));
    expect(view.getByText('110%', { includeHiddenElements: true })).toBeTruthy();
    await fireEvent.press(view.getByLabelText('展开外观'));
    expect(view.getByText('110%')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('增大阅读字号'));
    expect(updateSettings.mock.calls).toEqual([[{ fontScale: 1.1 }], [{ fontScale: 1.15 }]]);
  });

  it.each([
    ['verification', 'nodeseek'],
    ['credential-fill', 'yaohuo']
  ] as const)('keeps site order and ignores a disabled %s target', async (trigger, expectedSite) => {
    const view = await renderMore({
      account: {
        enabledSessionSources: ['yaohuo', 'nodeseek'],
        read: { sessions: authorizedLinuxDoSessions },
        ...(trigger === 'verification'
          ? { surfaces: { linuxdo: true } }
          : { center: { credentials: { pendingFillSite: 'linuxdo' as const } } })
      }
    });

    const account = within(view.getByTestId('my-account'));
    expect(account.getAllByRole('tab').map((tab) => tab.props.testID)).toEqual([
      'account-site-yaohuo',
      'account-site-nodeseek'
    ]);
    expect(account.getByTestId(`account-site-${expectedSite}`).props.accessibilityState.selected).toBe(true);
    expectNoTexts(view, 'linux.do 等级', 'LD 士多', '等待登录表单');
  });

  it('keeps the selected site when all account sources are temporarily disabled', async () => {
    const enabled = moreProps({ account: { enabledSessionSources: ['linuxdo', 'nodeseek'] } });
    const view = await render(<MoreScreen {...enabled} />);

    await fireEvent.press(view.getByTestId('account-site-linuxdo'));

    const disabled = moreProps({ account: { enabledSessionSources: [] } });
    const retry = jest.fn();
    const startupRecovery = <Text onPress={retry}>重试启动</Text>;
    await view.rerender(<MoreScreen {...disabled} account={{ ...disabled.account, startupRecovery }} />);
    expect(view.getByText('尚未启用账号站点')).toBeTruthy();
    await fireEvent.press(view.getByText('重试启动'));
    expect(retry).toHaveBeenCalledTimes(1);
    await view.rerender(<MoreScreen {...enabled} />);

    expect(view.getByTestId('account-site-linuxdo').props.accessibilityState.selected).toBe(true);
  });

  it('shows the separate LDC balance in the LinuxDo profile and opens its income and expense records', async () => {
    const getBalance = linuxDoBalance('1234.50', '2.25');
    const getTransactions = jest.fn<MoreAccount['read']['gateway']['getLinuxDoCreditTransactions']>();
    const props = linuxDoProps(
      {},
      {
        getReadPlan: authenticatedReadPlan('authenticated:ldc-profile'),
        getLinuxDoCreditAccount: getBalance,
        getLinuxDoCreditTransactions: getTransactions
      }
    );
    const view = await render(<MoreScreen {...props} />);
    await waitFor(() => expect(view.getByLabelText('LDC 可用余额 1,234.50')).toBeTruthy());
    expect(view.getByText('待到账 2.25 LDC')).toBeTruthy();
    expect(getTransactions).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('LDC 可用余额 1,234.50'));
    expect(props.account.center.openLinuxDoCredit).toHaveBeenCalledTimes(1);
    expect(props.account.center.openLinuxDoCredit).toHaveBeenCalledWith({ userId: 'alice' });
    await fireEvent.press(view.getByText('LD 士多'));
    expect(props.account.center.openLinuxDoStore).toHaveBeenCalledTimes(1);
    expect(view.queryByRole('button', { name: '刷新 LDC 余额' })).toBeNull();
    expect(getBalance).toHaveBeenCalledTimes(1);
    expect(getTransactions).not.toHaveBeenCalled();

    getBalance.mockRejectedValue(new LinuxDoCloudflareError());
    await fireEvent.press(view.getByLabelText('刷新账号'));
    await fireEvent.press(await view.findByRole('button', { name: '验证 L 站' }));
    expect(props.account.center.command).toHaveBeenCalledWith({ type: 'open-linuxdo-verification' });
    expect(props.account.center.linuxDoCredit.open).not.toHaveBeenCalled();
  });

  it('refreshes the selected account as soon as its identity settles while other sites are still pending', async () => {
    const check = Promise.withResolvers<void>();
    const otherSite = Promise.withResolvers<void>();
    const getBalance = linuxDoBalance('5.00', '0');
    const props = moreProps({
      account: {
        enabledSessionSources: ['linuxdo', 'yaohuo'],
        read: {
          sessions: authorizedLinuxDoSessions,
          gateway: {
            getReadPlan: authenticatedReadPlan('authenticated:tab'),
            getLinuxDoCreditAccount: getBalance
          }
        },
        center: {
          command: async (command) => {
            if (command.type !== 'refresh') return;
            await check.promise;
            await command.onSiteChecked?.('linuxdo');
            await otherSite.promise;
          }
        }
      }
    });
    const view = await render(<MoreScreen {...props} />);
    await fireEvent.press(await view.findByLabelText('刷新账号'));
    await fireEvent.press(view.getByTestId('account-site-linuxdo'));
    await waitFor(() => expect(getBalance).toHaveBeenCalledTimes(1));
    await act(async () => check.resolve());
    await waitFor(() => expect(getBalance).toHaveBeenCalledTimes(2));
    await act(async () => otherSite.resolve());
  });

  it('requests background LDC connection and shows loading until that attempt releases the account barrier', async () => {
    const props = linuxDoProps(
      {},
      {
        getReadPlan: authenticatedReadPlan('authenticated:ldc-profile'),
        getLinuxDoCreditAccount: async () => {
          throw new LinuxDoCreditError('authorization-required', '请先连接 LDC');
        }
      }
    );
    const view = await render(<MoreScreen {...props} />);
    await waitFor(() => expect(props.account.center.linuxDoCredit.connectSilently).toHaveBeenCalledTimes(1));
    expect(props.account.center.linuxDoCredit.open).not.toHaveBeenCalled();
    await view.rerender(accountScreen(props, { center: { linuxDoCredit: { busy: true } } }));
    expect(view.getByText('读取余额中')).toBeTruthy();
    expect(view.queryByText('请先连接 LDC')).toBeNull();
    expect(view.queryByRole('button', { name: '连接 LDC' })).toBeNull();
    await view.rerender(<MoreScreen {...props} />);
    expect(view.getByText('请先连接 LDC')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '连接 LDC' }));
    expect(props.account.center.linuxDoCredit.open).toHaveBeenCalledTimes(1);
  });

  it.each([
    [2, 'LV 2 → LV 3'],
    [3, 'LV 3 · 保持 3 级'],
    [4, 'LV 4 · 人工授予']
  ])('shows the purpose of level %i and its requirements in the native card', async (level, heading) => {
    const summary = buildDiscourseLevelProfileFromSummary({
      username: 'alice',
      trust_level: level,
      days_visited: 42
    });
    const connect =
      level < 4
        ? parseLinuxDoConnectProgress(
            linuxDoConnectHtml.replace('<div>信任级别 3</div>', `<div>@alice · 信任级别 ${level}</div>`),
            summary
          )
        : null;
    const profile = connect
      ? {
          ...summary,
          source: 'connect' as const,
          estimate: false,
          connectAccountVerified: connect.sameAccount,
          requirements: connect.requirements,
          achievedCount: connect.achievedCount,
          totalCount: connect.requirements.length
        }
      : summary;
    const props = linuxDoProps({ profile });
    const view = await render(<MoreScreen {...props} />);
    expect(view.getByText(heading)).toBeTruthy();
    expect(view.queryByLabelText('查看 Connect 官方进度')).toBeNull();
    await fireEvent.press(view.getByText('linux.do 等级'));
    expect(view.getByText(heading)).toBeTruthy();
    expect(view.queryByLabelText('查看 Connect 官方进度')).toBeNull();
    expect(view.getByRole('tab', { name: '等级要求', selected: true })).toBeTruthy();
    if (level < 4) {
      expectTexts(view, 'Connect 当前账号', '通过 12 / 12 项');
      expect(view.getAllByRole('progressbar')).toHaveLength(10);
      expectLabels(
        view,
        '访问天数，当前 88，要求 50，已通过',
        '被举报帖子，风险已用 0 / 5，剩余 5，已通过',
        '被禁言，当前 0，已通过',
        '被封禁，当前 0，已通过'
      );
    } else {
      expect(view.getByText('4 级由人工授予。')).toBeTruthy();
      expect(view.queryByRole('progressbar')).toBeNull();
    }
    await fireEvent.press(view.getByLabelText('活跃数据'));
    expect(view.getByText('42')).toBeTruthy();
    expect(view.queryByText('88 / 50')).toBeNull();
    await fireEvent.press(view.getByLabelText('刷新等级'));
    expect(props.account.center.linuxDoLevel.refresh).toHaveBeenCalledTimes(1);
    expect(view.getByRole('tab', { name: '活跃数据', selected: true })).toBeTruthy();
  });

  it('refreshes level details through the unified account action only after the user expands them', async () => {
    const refreshLevel = jest.fn();
    const props = linuxDoProps({ error: '等级读取失败', refresh: refreshLevel });
    const view = await render(<MoreScreen {...props} />);

    expect(view.queryByLabelText('重试等级', { includeHiddenElements: true })).toBeNull();
    await fireEvent.press(view.getByLabelText('刷新账号'));
    expect(refreshLevel).not.toHaveBeenCalled();
    await fireEvent.press(view.getByText('linux.do 等级'));
    const retryLevel = view.getByLabelText('重试等级');
    await fireEvent.press(view.getByLabelText('刷新账号'));
    await waitFor(() => expect(refreshLevel).toHaveBeenCalledTimes(1));
    await fireEvent.press(retryLevel);
    expect(refreshLevel).toHaveBeenCalledTimes(2);
    await fireEvent.press(view.getByText('linux.do 等级'));
    expect(view.queryByLabelText('重试等级')).toBeNull();
    await view.rerender(
      <MoreScreen {...props} account={{ ...props.account, enabledSessionSources: ['nodeseek', 'linuxdo'] }} />
    );
    await pressTestIds(view, 'account-site-nodeseek', 'account-site-linuxdo');
    expect(view.queryByLabelText('重试等级', { includeHiddenElements: true })).toBeNull();
    await fireEvent.press(view.getByText('linux.do 等级'));
    expect(view.getByLabelText('重试等级')).toBeTruthy();

    const withLinuxDoUser = (id: string) =>
      accountScreen(props, { read: { sessions: loggedInSessions({ linuxdo: linuxDoUser(id) }) } });
    await view.rerender(withLinuxDoUser('next-owner'));
    expect(view.getByLabelText('重试等级')).toBeTruthy();
    await fireEvent.press(view.getByText('linux.do 等级'));
    expect(view.queryByLabelText('重试等级')).toBeNull();
    await view.rerender(withLinuxDoUser('later-owner'));
    expect(view.queryByLabelText('重试等级', { includeHiddenElements: true })).toBeNull();
    await fireEvent.press(view.getByText('linux.do 等级'));
    expect(view.getByLabelText('重试等级')).toBeTruthy();
    expect(refreshLevel).toHaveBeenCalledTimes(2);
  });

  it('resets open profile details in the same commit as a source or user change', async () => {
    const commits = jest.fn();
    const panel = (site: 'nodeseek' | 'linuxdo', id: string) => {
      const profile = {
        source: site,
        id,
        username: 'fixture',
        url: `https://account.invalid/${id}`,
        bio: `${site} ${id}`
      };
      return (
        <Profiler id="profile-details" onRender={commits}>
          <AccountOverviewPanel
            data={createAccountOverviewData({ profile })}
            site={site}
            user={profile}
            styles={defaultMoreStyles}
            onCommand={jest.fn<() => void>()}
            onOpenCredits={jest.fn()}
          />
        </Profiler>
      );
    };
    const view = await render(panel('nodeseek', '42'));
    const showsDetails = jest.fn();
    commits.mockImplementation(() => {
      if (view.queryByText(/^(linuxdo|nodeseek) (42|43)$/, { includeHiddenElements: true })) showsDetails();
    });
    await fireEvent.press(view.getByLabelText('更多资料'));
    expect(showsDetails).toHaveBeenCalled();
    for (const [site, id] of [
      ['linuxdo', '42'],
      ['linuxdo', '43']
    ] as const) {
      showsDetails.mockClear();
      await view.rerender(panel(site, id));
      expect(showsDetails).not.toHaveBeenCalled();
      expect(view.getByLabelText('更多资料').props.accessibilityState.expanded).toBe(false);
      expect(view.queryByText(`${site} ${id}`, { includeHiddenElements: true })).toBeNull();
      await fireEvent.press(view.getByLabelText('更多资料'));
      expect(view.getByText(`${site} ${id}`)).toBeTruthy();
    }
  });

  it.each([
    { site: 'nodeseek' as const, labels: ['主题', '回复', '鸡腿', '星辰'], values: ['0', '8', '0', '2'] },
    { site: 'linuxdo' as const, labels: ['主题', '回复', '获赞', '阅读时长'], values: ['0', '8', '0', '0 分'] },
    { site: 'yaohuo' as const, labels: ['帖子', '回复', '妖晶', '经验'], values: ['0', '8', '0', '2'] }
  ])('keeps account metric slots visible while $site data arrives or fails', async ({ site, labels, values }) => {
    const user = { source: site, id: '42', username: 'fixture', url: 'https://account.invalid/42' };
    const command = jest.fn<ComponentProps<typeof AccountOverviewPanel>['onCommand']>();
    const openCredits = jest.fn<ComponentProps<typeof AccountOverviewPanel>['onOpenCredits']>();
    const data = createAccountOverviewData({ busy: true });
    const panel = (next: ComponentProps<typeof AccountOverviewPanel>['data']) => (
      <AccountOverviewPanel
        data={next}
        site={site}
        user={user}
        styles={defaultMoreStyles}
        onCommand={command}
        onOpenCredits={openCredits}
      />
    );
    const view = await render(panel(data));
    for (const label of labels) {
      const slot = view.getByLabelText(`${label} 加载中`);
      expect(slot.props.accessibilityState.busy).toBe(true);
      expect(within(slot).getByText('—')).toBeTruthy();
    }
    const shortcuts = ['我的主题', '我的帖子', '我的回复', '鸡腿流水', '星辰流水'];
    expectNoLabels(view, ...shortcuts);

    const partial = { ...data, profile: { ...user, topicCount: 0 } };
    await view.rerender(panel(partial));
    expect(view.getByLabelText(`${labels[0]} 0`).props.accessibilityState.busy).toBe(false);
    expect(view.getAllByText('—')).toHaveLength(3);
    labels.slice(1).forEach((label) => {
      expect(view.getByLabelText(`${label} 加载中`)).toBeTruthy();
    });

    await view.rerender(panel({ ...partial, busy: false, error: new Error('资料读取失败') }));
    labels.slice(1).forEach((label) => {
      expect(view.getByLabelText(`${label} 暂无数据`).props.accessibilityState.busy).toBe(false);
    });
    await fireEvent.press(view.getByLabelText(`${labels[0]} 0`));
    expect(command).toHaveBeenLastCalledWith({ type: 'open-user', user, initialTab: 'topics' });
    await fireEvent.press(view.getByLabelText('回复 暂无数据'));
    expect(command).toHaveBeenLastCalledWith({ type: 'open-user', user, initialTab: 'replies' });
    if (site === 'nodeseek') {
      await fireEvent.press(view.getByLabelText('鸡腿 暂无数据'));
      expect(openCredits).toHaveBeenLastCalledWith('coin');
      await fireEvent.press(view.getByLabelText('星辰 暂无数据'));
      expect(openCredits).toHaveBeenLastCalledWith('stardust');
    }

    const profile = { ...user, topicCount: 0, replyCount: 8, likesReceived: 0, timeRead: 0 };
    const complete = {
      ...data,
      profile,
      overview:
        site === 'nodeseek'
          ? { source: 'nodeseek' as const, userId: user.id, profile, coin: 0, stardust: 2 }
          : site === 'yaohuo'
            ? { source: 'yaohuo' as const, userId: user.id, profile, crystals: 0, experience: 2 }
            : undefined,
      busy: false
    };
    await view.rerender(panel(complete));
    await view.rerender(panel({ ...complete, busy: true }));
    labels.forEach((label, index) => {
      expect(view.getByLabelText(`${label} ${values[index]}`).props.accessibilityState.busy).toBe(false);
    });
    expect(view.queryByText('—')).toBeNull();
    if (complete.overview?.source === 'yaohuo') {
      await view.rerender(panel({ ...complete, overview: { ...complete.overview, crystals: -2123, experience: -45 } }));
      expect(within(view.getByLabelText('妖晶 -2123')).getByText('-2123')).toBeTruthy();
      expect(within(view.getByLabelText('经验 -45')).getByText('-45')).toBeTruthy();
    }
    expectNoLabels(view, ...shortcuts);
  });

  it('shows targeted retries only for failed data and never resubmits attendance', async () => {
    const user = nodeSeekUser();
    const profile = { ...user, topicCount: 1 };
    const getUserDetails = jest.fn(async () => profile).mockRejectedValueOnce(new Error('主页读取失败'));
    const getOverview = jest
      .fn(async () => ({ source: 'nodeseek' as const, userId: '42', profile, coin: 5 }))
      .mockRejectedValueOnce(new Error('概要读取失败'));
    const getAttendance = jest
      .fn(async () => emptyNodeSeekAttendanceBoard('42'))
      .mockRejectedValueOnce(new Error('看板读取失败'));
    const props = nodeSeekProps(user, {
      getUserDetails,
      getNodeSeekAccountOverview: getOverview,
      getNodeSeekAttendanceBoard: getAttendance
    });
    const view = await render(<MoreScreen {...props} />);

    await waitFor(() => expect(view.getByLabelText('重试资料')).toBeTruthy());
    await waitFor(() => expect(view.getByLabelText('重试签到状态')).toBeTruthy());
    const coinSlot = await view.findByLabelText('鸡腿 暂无数据');
    const stardustSlot = view.getByLabelText('星辰 暂无数据');
    expect(coinSlot.props.accessibilityState.busy).toBe(false);
    expect(stardustSlot.props.accessibilityState.busy).toBe(false);
    await fireEvent.press(coinSlot);
    expect(props.account.center.openCredits).toHaveBeenLastCalledWith({ userId: '42', currency: 'coin' });
    await fireEvent.press(stardustSlot);
    expect(props.account.center.openCredits).toHaveBeenLastCalledWith({ userId: '42', currency: 'stardust' });
    await fireEvent.press(view.getByLabelText('重试资料'));
    await view.findByLabelText('鸡腿 5');
    expectNoLabels(view, '鸡腿流水', '星辰流水');
    expect(view.getByLabelText('星辰 暂无数据')).toBeTruthy();
    expect(getUserDetails).toHaveBeenCalledTimes(2);
    expect(getOverview).toHaveBeenCalledTimes(2);
    expect(getAttendance).toHaveBeenCalledTimes(1);
    expect(view.queryByLabelText('重试资料')).toBeNull();
    await fireEvent.press(view.getByLabelText('重试签到状态'));
    await waitFor(() => expect(view.queryByLabelText('重试签到状态')).toBeNull());
    expect(getAttendance).toHaveBeenCalledTimes(2);
    expect(getUserDetails).toHaveBeenCalledTimes(2);
    expect(getOverview).toHaveBeenCalledTimes(2);
    expect(props.account.center.nodeSeek.checkIn).not.toHaveBeenCalled();
    expect(props.account.center.command).not.toHaveBeenCalled();
  });

  it('cancels the old identity read and never displays its balance after switching accounts', async () => {
    const user = nodeSeekUser();
    const oldRead = Promise.withResolvers<NodeSeekAccountOverview>();
    let oldSignal: AbortSignal | undefined;
    const getOverview = jest.fn(({ userId, signal }: { userId: string; signal?: AbortSignal }) => {
      if (userId === '42') {
        oldSignal = signal;
        return oldRead.promise;
      }
      return Promise.resolve({ source: 'nodeseek' as const, userId, profile: { ...user, id: userId }, coin: 7 });
    });
    const props = nodeSeekProps(user, {
      getReadPlan: authenticatedReadPlan('authenticated'),
      getUserDetails: async ({ id }) => ({ ...user, id }),
      getNodeSeekAccountOverview: getOverview,
      getNodeSeekAttendanceBoard: async ({ userId }) => emptyNodeSeekAttendanceBoard(userId)
    });
    const view = await render(<MoreScreen {...props} />);

    await waitFor(() => expect(getOverview).toHaveBeenCalledTimes(1));
    await view.rerender(
      accountScreen(props, {
        read: {
          sessions: loggedInSessions({ nodeseek: { ...user, id: '43' } }),
          gateway: {
            getReadPlan: (source, operation) =>
              resolveForumReadPlan(source, operation, true, confirmedSessionSnapshot('nodeseek', 'nodeseek:43', 1))
          }
        }
      })
    );
    await waitFor(() => expect(view.getByLabelText('鸡腿 7')).toBeTruthy());
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => oldRead.resolve({ source: 'nodeseek', userId: '42', profile: user, coin: 999 }));
    expect(view.queryByLabelText('鸡腿 999')).toBeNull();
    expect(view.getByLabelText('鸡腿 7')).toBeTruthy();
  });

  it('loads only the selected confirmed account, exposes zero statistics, and pauses reads while inactive', async () => {
    const user = nodeSeekUser('42', { displayName: 'Alice' });
    const profile = {
      ...user,
      levelLabel: 'Lv0',
      topicCount: 0,
      replyCount: 8,
      bio: '我的简介',
      joinedAt: new Date(2026, 3, 24, 11, 20, 2).toISOString()
    };
    const linuxDo = linuxDoUser('inactive');
    const getUserDetails = jest.fn<MoreAccount['read']['gateway']['getUserDetails']>(async () => ({
      ...linuxDo,
      topicCount: 3
    }));
    const getNodeSeekAccountOverview = jest.fn(async () => ({
      source: 'nodeseek' as const,
      userId: '42',
      profile,
      coin: 0,
      stardust: 2,
      fans: 2
    }));
    const getNodeSeekAttendanceBoard = jest.fn(async () => emptyNodeSeekAttendanceBoard('42'));
    const props = moreProps({
      account: {
        read: {
          sessions: loggedInSessions({ nodeseek: user, linuxdo: linuxDo }),
          gateway: {
            getReadPlan: authenticatedReadPlan(),
            getUserDetails,
            getNodeSeekAccountOverview,
            getNodeSeekAttendanceBoard
          }
        }
      }
    });
    const view = await render(<MoreScreen {...props} />);
    expect(getUserDetails).not.toHaveBeenCalled();
    expect(getNodeSeekAttendanceBoard).toHaveBeenCalledTimes(1);

    await waitFor(() => expect(view.getByLabelText('鸡腿 0')).toBeTruthy());
    expect(view.getByText('已登录 · Lv0')).toBeTruthy();
    expect(view.queryByLabelText('NodeSeek 等级 Lv0')).toBeNull();
    expectLabels(view, '主题 0', '星辰 2');
    expect(view.queryByText('读取通道自愈阈值')).toBeNull();
    expect(getUserDetails).not.toHaveBeenCalled();
    expectCalledOnce({ getNodeSeekAccountOverview, getNodeSeekAttendanceBoard });
    expect(props.account.center.nodeSeek.observeBoard).toHaveBeenCalledTimes(1);
    expectNoLabels(view, '我的主题', '我的回复');
    expect(view.queryByText(/^更新于 /)).toBeNull();
    await fireEvent.press(view.getByLabelText('回复 8'));
    expect(props.account.center.command).toHaveBeenLastCalledWith({ type: 'open-user', user, initialTab: 'replies' });
    expect(view.getByLabelText('更多资料').props.accessibilityState.expanded).toBe(false);
    expect(StyleSheet.flatten(view.getByLabelText('更多资料').props.style).minHeight).toBeGreaterThanOrEqual(48);
    const toggleDetails = view.getByLabelText('更多资料');
    await act(async () => {
      await fireEvent.press(toggleDetails);
      await fireEvent.press(toggleDetails);
    });
    expect(view.getByLabelText('更多资料').props.accessibilityState.expanded).toBe(false);
    expect(view.queryByText('粉丝 · 2')).toBeNull();
    await fireEvent.press(view.getByLabelText('更多资料'));
    expect(view.getByLabelText('收起资料').props.accessibilityState.expanded).toBe(true);
    expectTexts(view, '粉丝 · 2', '加入日期 · 2026-04-24');
    expect(view.queryByText(`加入日期 · ${profile.joinedAt}`)).toBeNull();
    await fireEvent.press(view.getByLabelText('收起资料'));
    expect(view.getByLabelText('更多资料').props.accessibilityState.expanded).toBe(false);
    expect(view.queryByText('粉丝 · 2')).toBeNull();
    const details = view.getByText('粉丝 · 2', { includeHiddenElements: true });
    const { props: hidden } = ancestor(details, (node) => node.props.accessibilityElementsHidden !== undefined);
    expect(hidden.pointerEvents).toBe('none');
    expect(hidden.accessibilityElementsHidden).toBe(true);
    expect(hidden.importantForAccessibility).toBe('no-hide-descendants');
    await fireEvent.press(view.getByLabelText('更多资料'));
    expect(view.getByText('粉丝 · 2')).toBeTruthy();
    expect(getUserDetails).not.toHaveBeenCalled();
    expect(getNodeSeekAccountOverview).toHaveBeenCalledTimes(1);
    expect(view.queryByLabelText('鸡腿流水')).toBeNull();
    expect(view.getByLabelText('鸡腿 0').props.accessibilityHint).toBe('查看鸡腿流水');
    await fireEvent.press(view.getByLabelText('鸡腿 0'));
    expect(props.account.center.openCredits).toHaveBeenLastCalledWith({ userId: '42', currency: 'coin' });
    expect(view.queryByLabelText('星辰流水')).toBeNull();
    expect(view.getByLabelText('星辰 2').props.accessibilityHint).toBe('查看星辰流水');
    await fireEvent.press(view.getByLabelText('星辰 2'));
    expect(props.account.center.openCredits).toHaveBeenLastCalledWith({ userId: '42', currency: 'stardust' });
    expect(props.account.center.openCredits).toHaveBeenCalledTimes(2);
    expectNoLabels(view, '刷新资料', '刷新签到状态', '重试资料');
    await fireEvent.press(view.getByLabelText('刷新账号'));
    await waitFor(() => expect(getNodeSeekAttendanceBoard).toHaveBeenCalledTimes(2));
    expect(getUserDetails).not.toHaveBeenCalled();
    expect(getNodeSeekAccountOverview).toHaveBeenCalledTimes(2);
    expect(props.account.center.command).toHaveBeenLastCalledWith({
      type: 'refresh',
      onSiteChecked: expect.any(Function)
    });
    await view.rerender(<MoreScreen {...props} account={{ ...props.account, active: false }} />);
    expectLabels(view, '鸡腿 0', '主题 0');
    expect(view.getByText('粉丝 · 2')).toBeTruthy();
    await fireEvent.press(view.getByTestId('account-site-linuxdo'));
    expect(view.getByTestId('account-site-linuxdo').props.accessibilityState.selected).toBe(true);
    expect(getUserDetails).not.toHaveBeenCalled();
    expect(getNodeSeekAccountOverview).toHaveBeenCalledTimes(2);
    expect(getNodeSeekAttendanceBoard).toHaveBeenCalledTimes(2);
    await view.rerender(<MoreScreen {...props} />);
    await waitFor(() => expect(getUserDetails).toHaveBeenCalledTimes(1));
    expect(getUserDetails.mock.calls[0]![0]).toMatchObject({ source: 'linuxdo', id: linuxDo.id });
    await fireEvent.press(view.getByTestId('account-site-nodeseek'));
    expect(getNodeSeekAttendanceBoard).toHaveBeenCalledTimes(2);
    expect(getNodeSeekAccountOverview).toHaveBeenCalledTimes(2);
    expect(getUserDetails).toHaveBeenCalledTimes(1);
    expect(view.getByLabelText('鸡腿 0')).toBeTruthy();
    getNodeSeekAccountOverview.mockRejectedValueOnce(new Error('NodeSeek 页面读取超时'));
    await fireEvent.press(view.getByLabelText('刷新账号'));
    await waitFor(() => expect(view.getByLabelText('重试资料')).toBeTruthy());
    expect(view.getByLabelText('主题 0')).toBeTruthy();
    expect(getUserDetails).toHaveBeenCalledTimes(1);
    await view.rerender(
      accountScreen(props, {
        active: false,
        read: { gateway: { getReadPlan: blockedReadPlan('source-disabled') } }
      })
    );
    expectNoLabels(view, '鸡腿 0', '主题 0');
  });

  function linuxDoReplyProfile(metrics?: { replyCount: number; likesReceived: number; timeRead: number }) {
    const user = authorizedLinuxDoSessions.linuxdo.currentUser;
    if (!user) throw new Error('Fixture requires a confirmed linux.do user');
    const props = linuxDoProps(
      {},
      {
        getReadPlan: authenticatedReadPlan(),
        getUserDetails: async () => ({ ...user, topicCount: 3, ...metrics })
      }
    );
    return { user, props };
  }

  it.each([12, 0])(
    'opens linux.do replies from the reply count (%s) without a duplicate shortcut',
    async (replyCount) => {
      const { user, props } = linuxDoReplyProfile({ replyCount, likesReceived: 9, timeRead: 120 });
      const settings = { ...readerData.settings, fontScale: 1.6 };
      const view = await render(<MoreScreen {...props} />, {
        wrapper: ({ children }) => (
          <ReaderStyleProvider value={{ settings: resolveReaderStyleSettings(settings), theme: createTheme(settings) }}>
            {children}
          </ReaderStyleProvider>
        )
      });

      await waitFor(() => expect(view.getByLabelText('主题 3')).toBeTruthy());
      expect(view.getByLabelText(`回复 ${replyCount}`).props.accessibilityRole).toBe('button');
      expect(view.queryByLabelText(`发言 ${replyCount}`)).toBeNull();
      expectNoLabels(view, '我的主题', '我的回复');
      await fireEvent.press(view.getByLabelText('主题 3'));
      expect(props.account.center.command).toHaveBeenLastCalledWith({ type: 'open-user', user, initialTab: 'topics' });
      await fireEvent.press(view.getByLabelText(`回复 ${replyCount}`));
      expect(props.account.center.command).toHaveBeenLastCalledWith({ type: 'open-user', user, initialTab: 'replies' });
    }
  );

  it('does not mount or refresh account-specific content after its source is disabled', async () => {
    const refreshLinuxDoLevel = jest.fn();
    const screen = (enabledSessionSources: MoreAccount['enabledSessionSources'], error = '') =>
      moreScreen({
        account: {
          enabledSessionSources,
          read: { sessions: authorizedLinuxDoSessions },
          center: { linuxDoLevel: { error, refresh: refreshLinuxDoLevel } }
        }
      });
    const view = await render(screen(['linuxdo', 'nodeseek'], '暂不可用'));

    await fireEvent.press(view.getByTestId('account-site-linuxdo'));
    await fireEvent.press(view.getByText('linux.do 等级'));
    expect(refreshLinuxDoLevel).not.toHaveBeenCalled();

    await view.rerender(screen(['nodeseek']));
    expect(view.queryByTestId('account-site-linuxdo')).toBeNull();
    expectNoTexts(view, '授权管理', 'linux.do 等级');
    expect(refreshLinuxDoLevel).not.toHaveBeenCalled();
    await view.rerender(screen(['linuxdo', 'nodeseek']));
    expect(view.getByTestId('account-site-nodeseek').props.accessibilityState.selected).toBe(true);
    expect(refreshLinuxDoLevel).not.toHaveBeenCalled();
  });

  it.each(['start', 'finish'] as const)(
    'keeps source rows measurable through collapse and rejects hidden changes or a delayed drag %s',
    async (delayedPhase) => {
      const { view, updateSettings } = await renderMeasuredContentSources();
      const rows = INITIAL_SOURCE_ORDER.map((source) => view.getByTestId(`content-source-row-${source}`));
      const sourceSwitch = view.getByLabelText('V2EX 内容源开关');
      const handle = view.getByLabelText('拖动排序：V2EX，第 1 项，共 4 项');
      const lateSwitchChange = sourceSwitch.props.onChange;
      const lateAccessibilityAction = handle.props.onAccessibilityAction;
      mockDeferScheduleOnRN = delayedPhase === 'start';
      await act(async () => {
        handle.props.onGestureStart({ translationY: 0 });
      });
      mockDeferScheduleOnRN = true;
      await act(async () => {
        handle.props.onGestureUpdate({ translationY: 56 });
        handle.props.onGestureFinalize({ canceled: false });
      });
      await fireEvent.press(view.getByLabelText('收起内容源'));
      for (const [index, source] of INITIAL_SOURCE_ORDER.entries()) {
        expect(view.getByTestId(`content-source-row-${source}`, { includeHiddenElements: true })).toBe(rows[index]);
        expect(view.queryByTestId(`content-source-row-${source}`)).toBeNull();
      }
      expect(view.queryByLabelText('V2EX 内容源开关')).toBeNull();
      expect(
        view.getByLabelText('拖动排序：V2EX，第 1 项，共 4 项', { includeHiddenElements: true }).props.gestureEnabled
      ).toBe(false);
      await act(async () => {
        lateSwitchChange({ nativeEvent: { value: false } });
        lateAccessibilityAction({ nativeEvent: { actionName: 'moveDown' } });
      });
      expect(updateSettings).not.toHaveBeenCalled();

      mockDeferScheduleOnRN = false;
      await fireEvent.press(view.getByLabelText('展开内容源'));
      for (const [index, source] of INITIAL_SOURCE_ORDER.entries()) {
        expect(view.getByTestId(`content-source-row-${source}`)).toBe(rows[index]);
      }
      await flushDeferredRNCalls();
      expect(updateSettings).not.toHaveBeenCalled();
      await dragHandle(view.getByLabelText('拖动排序：V2EX，第 1 项，共 4 项'), 56);
      expect(updateSettings).toHaveBeenCalledWith(dropV2ex('linuxdo'));
    }
  );

  it('keeps all content sources in an accessible, collapsed settings-only panel', async () => {
    const updateSettings = jest.fn();
    const persistedPreferences = readerData.settings.contentSources;
    const persistedSnapshot = JSON.stringify(persistedPreferences);
    const command = jest.fn(async (_command: Parameters<AccountCenter['command']>[0]) => undefined);
    const initialScreen = moreScreen({
      account: { center: { command } },
      utilities: { settings: { update: updateSettings } }
    });
    const view = await render(initialScreen);

    expect(view.queryByTestId('content-source-row-v2ex')).toBeNull();
    const contentSourceToggle = view.getByLabelText('展开内容源');
    expect(contentSourceToggle.props.accessibilityState.expanded).toBe(false);
    await fireEvent.press(contentSourceToggle);
    await fireEvent.press(view.getByLabelText('展开备份 / 恢复'));
    expect(view.getByLabelText('导出备份文件')).toBeTruthy();
    expectIdentityRowTransforms(view);
    const sourceSwitches = getSourceSwitches(view);
    expect(sourceSwitches.map((control) => control.props.accessibilityLabel)).toEqual(sourceSwitchLabels());
    expect(sourceSwitches.every((control) => control.props.accessibilityState.checked === true)).toBe(true);
    const firstHandle = view.getByLabelText('拖动排序：V2EX，第 1 项，共 4 项');
    const lastHandle = view.getByLabelText('拖动排序：妖火，第 4 项，共 4 项');
    expect(firstHandle.props.accessibilityActions).toEqual([{ name: 'moveDown', label: '下移' }]);
    expect(lastHandle.props.accessibilityActions).toEqual([{ name: 'moveUp', label: '上移' }]);
    const target = StyleSheet.flatten(firstHandle.props.style);
    expect(target.width).toBeGreaterThanOrEqual(48);
    expect(target.height).toBeGreaterThanOrEqual(48);

    await fireEvent(firstHandle, 'accessibilityAction', { nativeEvent: { actionName: 'moveDown' } });
    expect(updateSettings).toHaveBeenCalledWith({ kind: 'move-source', source: 'v2ex', offset: 1 });
    expect(command).not.toHaveBeenCalled();
    expect(JSON.stringify(persistedPreferences)).toBe(persistedSnapshot);

    updateSettings.mockClear();
    await fireEvent(view.getByLabelText('V2EX 内容源开关'), 'valueChange', false);
    expect(updateSettings).toHaveBeenCalledWith({ kind: 'set-source-enabled', source: 'v2ex', enabled: false });
    expect(view.getByLabelText('V2EX 内容源开关').props.accessibilityState.checked).toBe(true);

    await view.rerender(initialScreen);
    expect(getSourceSwitchLabels(view)).toEqual(sourceSwitchLabels());
    expect(view.getByLabelText('V2EX 内容源开关').props.accessibilityState.checked).toBe(true);
    expect(JSON.stringify(persistedPreferences)).toBe(persistedSnapshot);

    await view.rerender(
      moreScreen({
        account: { enabledSessionSources: [] },
        utilities: {
          settings: {
            value: { ...readerData.settings, contentSources: contentSourcesFor(INITIAL_SOURCE_ORDER, false) },
            update: updateSettings
          }
        }
      })
    );
    const disabledSourceSwitches = getSourceSwitches(view);
    expect(disabledSourceSwitches).toHaveLength(4);
    expect(disabledSourceSwitches.every((control) => control.props.accessibilityState.checked === false)).toBe(true);
  });

  it('does not opt into JavaScript drag callbacks and persists the final source order once', async () => {
    const { view, updateSettings } = await renderMeasuredContentSources({ expanded: false });
    const handle = view.getByLabelText('拖动排序：V2EX，第 1 项，共 4 项');
    expect(handle.props.gestureEnabled).toBe(true);
    await act(async () => {
      handle.props.onGestureStart({ translationY: 0 });
      for (let translationY = 1; translationY <= 20; translationY += 1) {
        handle.props.onGestureUpdate({ translationY });
      }
      for (const translationY of [120, 56, 168, 0, 120]) handle.props.onGestureUpdate({ translationY });
    });
    expect(handle.props.gestureRunsOnJS).toBe(false);
    expect(mockScheduleOnRN.mock.calls.length).toBeLessThanOrEqual(1);
    expect(updateSettings).not.toHaveBeenCalled();

    await act(async () => {
      handle.props.onGestureFinalize({ canceled: false });
    });

    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(updateSettings).toHaveBeenCalledWith(dropV2ex('nodeseek'));

    updateSettings.mockClear();
    await dragHandle(handle, 56, { canceled: true });
    expect(updateSettings).not.toHaveBeenCalled();

    await dragHandle(handle, 10_000);
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(updateSettings).toHaveBeenLastCalledWith(dropV2ex('yaohuo'));

    updateSettings.mockClear();
    await dragHandle(handle, 56, { finalize: false });
    await view.rerender(
      contentSourceScreen(updateSettings, {
        expanded: false,
        contentSources: readerData.settings.contentSources.map((preference) =>
          preference.source === 'v2ex' ? { ...preference, enabled: false } : preference
        )
      })
    );
    await act(async () => handle.props.onGestureFinalize({ canceled: false }));
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it.each<[string, boolean | null | 'reject']>([
    ['screen-reader discovery is pending', null],
    ['screen-reader discovery fails', 'reject'],
    ['screen reader is enabled', true]
  ])('disables drag writes and follows persisted order while %s', async (_case, screenReaderState) => {
    mockScreenReaderInitialState = screenReaderState;
    const { view, updateSettings, showOrder } = await renderMeasuredContentSources({ flush: true });
    const handle = view.getByLabelText('拖动排序：V2EX，第 1 项，共 4 项');
    expect(handle.props.gestureEnabled).toBe(false);
    await dragHandle(handle, 112);
    expect(updateSettings).not.toHaveBeenCalled();
    await showOrder(ROTATED_SOURCE_ORDER);

    expect(getSourceSwitchLabels(view)).toEqual(sourceSwitchLabels(ROTATED_SOURCE_ORDER));
    expect(getSourceDragHandleLabels(view)).toEqual(sourceDragHandleLabels(ROTATED_SOURCE_ORDER));
    expect(view.getByLabelText('拖动排序：linux.do，第 1 项，共 4 项').props.gestureEnabled).toBe(false);
    expectIdentityRowTransforms(view, ROTATED_SOURCE_ORDER);
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('cancels an unfinished drag when screen-reader mode turns on', async () => {
    mockScreenReaderInitialState = false;
    const { view, updateSettings, showOrder } = await renderMeasuredContentSources({ flush: true });
    await dragHandle(view.getByLabelText('拖动排序：V2EX，第 1 项，共 4 项'), 112, { finalize: false });
    expect(updateSettings).not.toHaveBeenCalled();

    await act(async () => {
      mockScreenReaderInitialState = true;
      mockScreenReaderChangeListener?.(true);
    });
    await showOrder(ROTATED_SOURCE_ORDER);

    expect(updateSettings).not.toHaveBeenCalled();
    expect(getSourceSwitchLabels(view)).toEqual(sourceSwitchLabels(ROTATED_SOURCE_ORDER));
    expect(getSourceDragHandleLabels(view)).toEqual(sourceDragHandleLabels(ROTATED_SOURCE_ORDER));
    expectIdentityRowTransforms(view, ROTATED_SOURCE_ORDER);

    await measureSourceRows(view, ROTATED_SOURCE_ORDER);
    const screenReaderHandle = view.getByLabelText('拖动排序：linux.do，第 1 项，共 4 项');
    await act(async () => {
      screenReaderHandle.props.onGestureStart({ translationY: 0 });
      screenReaderHandle.props.onGestureUpdate({ translationY: 112 });
      mockScreenReaderInitialState = false;
      mockScreenReaderChangeListener?.(false);
    });
    await act(async () => screenReaderHandle.props.onGestureFinalize({ canceled: false }));

    expect(updateSettings).not.toHaveBeenCalled();
    expect(getSourceSwitchLabels(view)).toEqual(sourceSwitchLabels(ROTATED_SOURCE_ORDER));
    expectIdentityRowTransforms(view, ROTATED_SOURCE_ORDER);
  });

  it('ignores queued visual drag callbacks after screen-reader mode rotation', async () => {
    mockScreenReaderInitialState = false;
    const { view, updateSettings } = await renderMeasuredContentSources({ flush: true });

    mockDeferScheduleOnRN = true;
    await dragHandle(view.getByLabelText('拖动排序：V2EX，第 1 项，共 4 项'), 112);
    expect(mockDeferredRNCalls.length).toBeGreaterThan(0);

    await act(async () => {
      mockScreenReaderChangeListener?.(true);
      mockScreenReaderChangeListener?.(false);
    });
    await flushDeferredRNCalls();

    expect(updateSettings).not.toHaveBeenCalled();
    expectIdentityRowTransforms(view);
  });

  it.each(['recovery', 'restart-required', 'loading'] as const)(
    'disables source reordering while reader storage is %s',
    async (readerStatus) => {
      const { view, updateSettings: update } = await renderMeasuredContentSources({ flush: true });
      const label = '拖动排序：V2EX，第 1 项，共 4 项';
      const handle = view.getByLabelText(label);
      const previous = handle.props;
      await dragHandle(handle, 56, { finalize: false });
      await view.rerender(contentSourceScreen(update, { readerStatus }));
      expect(view.getByLabelText(label).props.gestureEnabled).toBe(false);
      await act(async () => {
        previous.onGestureFinalize({ canceled: false });
        previous.onAccessibilityAction({ nativeEvent: { actionName: 'moveDown' } });
      });
      expect(update).not.toHaveBeenCalled();
      expect(StyleSheet.flatten(view.getByTestId('content-source-row-v2ex').props.style).transform).toEqual([]);
    }
  );

  it('opens each personal shortcut in its Library collection without a duplicate message entry', async () => {
    const open = jest.fn();
    const view = await renderMore({ utilities: { library: { open } } });

    for (const label of ['收藏', '关注', '历史']) {
      await fireEvent.press(view.getByRole('button', { name: label }));
    }
    expect(open.mock.calls).toEqual([['favorites'], ['users'], ['history']]);
    expect(view.queryByText('消息通知')).toBeNull();
  });

  it('routes proxy, diagnostic and backup actions and exposes their busy gates', async () => {
    const onExportBackupFile = jest.fn();
    const onExportDiagnosticLog = jest.fn();
    const onImportBackupFile = jest.fn();
    const openProxy = jest.fn();
    const view = await renderMore({
      utilities: {
        backup: { exportFile: onExportBackupFile, importFile: onImportBackupFile },
        diagnostics: { exportLog: onExportDiagnosticLog },
        proxy: { open: openProxy }
      }
    });

    await fireEvent.press(view.getByText('网络设置'));
    expect(openProxy).toHaveBeenCalledTimes(1);

    await fireEvent.press(view.getByTestId('more-diagnostics'));
    expect(onExportDiagnosticLog).toHaveBeenCalledTimes(1);

    await pressLabels(view, '展开备份 / 恢复', '导出备份文件', '选择备份文件恢复');
    expectCalledOnce({ onExportBackupFile, onImportBackupFile });

    await view.rerender(
      moreScreen({
        utilities: {
          backup: { operation: 'export', exportFile: onExportBackupFile, importFile: onImportBackupFile },
          diagnostics: { busy: true, exportLog: onExportDiagnosticLog }
        }
      })
    );
    const busyState = { busy: true, disabled: true };
    expect(view.getByLabelText('问题诊断，正在生成').props.accessibilityState).toMatchObject(busyState);
    await fireEvent.press(view.getByTestId('more-diagnostics'));
    expect(onExportDiagnosticLog).toHaveBeenCalledTimes(1);
    expect(view.getByLabelText('导出中').props.accessibilityState).toMatchObject(busyState);
    expect(view.getByLabelText('选择备份文件恢复').props.accessibilityState.disabled).toBe(true);
    await pressLabels(view, '导出中', '选择备份文件恢复');
    expectCalledOnce({ onExportBackupFile, onImportBackupFile });
  });

  it('explains recovery and keeps backup import reachable while export is protected', async () => {
    const exportFile = jest.fn();
    const importFile = jest.fn();
    const view = await renderMore({ utilities: { backup: { readerStatus: 'recovery', exportFile, importFile } } });
    expect(view.getByText(/本机资料读取失败，来源访问已暂停/)).toBeTruthy();
    await fireEvent.press(view.getByLabelText('展开备份 / 恢复'));
    expect(view.getByLabelText('导出备份文件').props.accessibilityState.disabled).toBe(true);
    await pressLabels(view, '导出备份文件', '选择备份文件恢复');
    expect(exportFile).not.toHaveBeenCalled();
    expect(importFile).toHaveBeenCalledTimes(1);
  });

  it('explains that frozen storage needs a restart before the backup can be picked', async () => {
    const importFile = jest.fn();
    const view = await renderMore({ utilities: { backup: { readerStatus: 'restart-required', importFile } } });
    expect(view.getByRole('alert')).toHaveTextContent(/事务状态不明.*重新启动/);
    await fireEvent.press(view.getByLabelText('展开备份 / 恢复'));
    const restore = view.getByLabelText('选择备份文件恢复');
    expect(restore).toBeDisabled();
    expect(view.getByLabelText('导出备份文件')).toBeDisabled();
    await fireEvent.press(restore);
    expect(importFile).not.toHaveBeenCalled();
  });

  it('updates the read-channel threshold from Account Center', async () => {
    spyMeasureInWindow(40, 200, 180, 240);
    const updateSettings = jest.fn();
    const view = await renderMore({ utilities: { settings: { update: updateSettings } } });

    await fireEvent.press(view.getByTestId('account-site-nodeseek'));
    await fireEvent.press(view.getByLabelText('站点设置'));
    await fireEvent.press(view.getByRole('button', { name: '读取通道自愈阈值' }));
    await waitFor(() => expect(view.getByLabelText('4 次')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('4 次'));

    expect(updateSettings).toHaveBeenCalledWith({ nodeSeekRecoveryThreshold: 4 });
  });
});

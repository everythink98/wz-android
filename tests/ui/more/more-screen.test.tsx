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
import { actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { renderHook as renderNativeHook } from '@testing-library/react-native';
import { useDiagnosticLogController } from '@/features/more/useDiagnosticLogController';
import { useReaderRuntime } from '@/app/useReaderRuntime';
import * as diagnosticFileStore from '@/platform/diagnostics/diagnosticFileStore';
import * as journal from '@/platform/diagnostics/nativeDiagnosticJournal';
import React, { type ComponentProps, Profiler, useLayoutEffect, useState } from 'react';
import { createRoot } from 'test-renderer';
import { Keyboard, Linking, StyleSheet, Text } from 'react-native';
import { AppDialog } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import * as SecureStore from 'expo-secure-store';
import * as Clipboard from 'expo-clipboard';
import { emptyCredentialSummaries } from '@/platform/storage/credentialVault';
import { clearNodeImageApiKey, NODEIMAGE_API_KEY_STORAGE_KEY } from '@/platform/storage/nodeImageCredentials';
import * as networkProxy from '@/platform/network/networkProxy';
import { useNetworkProxyRuntime } from '@/platform/network/useNetworkProxyRuntime';
import { morePanelFixture } from './morePanelFixture';
import { MoreScreen as MoreScreenView } from '@/features/more/MoreScreen';
import { AccountOverviewPanel } from '@/features/more/components/AccountOverviewPanel';
import { resolveReaderStyleSettings, createTheme, readerRadii } from '@/ui/theme/tokens';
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
import { NavigationBackdropProvider, NavigationGlass } from '@/ui/navigation/NavigationGlass';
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
import * as updatePanel from '@/features/more/components/MoreUpdatePanel';
import { ReadingSettingsRoute } from '@/features/more/ReadingSettingsRoute';
import { MoreRouteRuntimeProvider, type MoreRouteRuntimeValue } from '@/features/more/MoreRouteRuntime';
import type { LocalReaderFont } from '@/domain/reader/readerFonts';
import { downloadableReaderFonts } from '@/platform/storage/readerFonts';
import { localReaderFontRegistration } from '@/ui/theme/useReaderFonts';
import { NetworkSettingsRoute } from '@/features/more/NetworkSettingsRoute';
import { useNodeSeekCheckInController } from '@/features/account/useNodeSeekCheckInController';
import { prepareRequestToSend, type Fetcher } from '@/platform/network/request';
import {
  CURRENT_APP_VERSION,
  CURRENT_ANDROID_VERSION_CODE,
  formatAppUpdateDownloadProgress
} from '@/platform/update/appUpdate';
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
  it.each(['success', 'failure'] as const)(
    'settles a dispatched diagnostic export without a retired %s notice',
    async (outcome) => {
      const pending = Promise.withResolvers<void>();
      onCleanup(() => pending.resolve());
      const exported = jest.spyOn(diagnosticFileStore, 'exportDiagnosticLog').mockReturnValue(pending.promise);
      const notify = jest.fn();
      const hook = await renderNativeHook(() => useDiagnosticLogController(diagnosticOptions(notify)));
      let result!: Promise<void>;
      await act(async () => {
        result = hook.result.current.exportDiagnosticLogFile();
      });
      expect(exported).toHaveBeenCalledTimes(1);
      await hook.unmount();
      await act(async () => {
        if (outcome === 'success') pending.resolve();
        else pending.reject(new Error('retired diagnostic failure'));
        await result;
      });
      expect(notify).not.toHaveBeenCalled();
    }
  );
});

let mockDragRunsOnJS = false;
let mockDeferScheduleOnRN = false;
let mockDeferredRNCalls: (() => unknown)[] = [];
let mockSharedValues: { value: unknown }[] = [];
let mockScreenReaderChangeListener: ((enabled: boolean) => void) | undefined;
let mockScreenReaderInitialState: boolean | null | 'reject' = false;
let mockWindowDimensionsCalls = 0;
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
  mockDragRunsOnJS = false;
  mockDeferScheduleOnRN = false;
  mockDeferredRNCalls = [];
  mockSharedValues = [];
  mockScreenReaderChangeListener = undefined;
  mockScreenReaderInitialState = false;
  mockWindowDimensionsCalls = 0;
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
      if (property === 'useWindowDimensions') {
        return () => {
          mockWindowDimensionsCalls++;
          return actual.useWindowDimensions();
        };
      }
      return property === 'AccessibilityInfo' ? accessibilityInfo : Reflect.get(target, property, receiver);
    }
  });
});

jest.mock('react-native-reanimated', () =>
  require('../reanimatedMock').createReanimatedMock({
    base: 'mock',
    onCreateSharedValue: (sharedValue: { value: unknown }) => {
      mockSharedValues.push(sharedValue);
    },
    sharedValue: 'ref'
  })
);

jest.mock('react-native-gesture-handler', () => {
  const ReactModule = require('react') as typeof React;
  return {
    usePanGesture: (config: Record<string, unknown>) => ({
      handlers: {
        gestureEnabled: config.enabled,
        onGestureBegin: config.onBegin,
        onGestureEnd: config.onDeactivate,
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

const { readerData, theme: defaultTheme, styles: defaultMoreStyles } = morePanelFixture();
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
    readerStatus?: MoreScreenProps['utilities']['backup']['readerStatus'];
  } = {}
) {
  const updateSettings = jest.fn();
  const expanded = options.expanded ?? true;
  const view = await render(contentSourceScreen(updateSettings, { expanded, readerStatus: options.readerStatus }));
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
    boardUpdatedAt: 0,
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
      systemNetworkLabel: undefined,
      proxyState: networkProxy.createEmptyNetworkProxyState(),
      summary: props.utilities.proxy.summary,
      deleteProxyProfile: jest.fn(async () => undefined),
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
      downloadProgress: createAppUpdateProgress(formatAppUpdateDownloadProgress('2.0.0', 0, 100)),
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
  it('asks before resetting a damaged saved configuration to system networking', async () => {
    const runtime = damagedProxyRuntime();
    const confirm = spyAlert();
    const view = await renderNetworkSettings(runtime);
    await fireEvent.press(view.getByRole('radio', { name: /跟随系统/ }));
    expect(runtime.proxy.setNetworkMode).not.toHaveBeenCalled();
    expect(confirm.mock.calls[0]?.[0]).toBe('重置代理配置？');
    await act(async () => findAlertAction(confirm, (item) => item.text === '重置')?.());
    expect(runtime.proxy.setNetworkMode).toHaveBeenCalledWith('system');
  });

  it('dismisses a proxy reset confirmation when the same network route changes pages', async () => {
    const runtime = damagedProxyRuntime();
    const view = await renderNetworkSettings(runtime, navigationRef);
    await fireEvent.press(view.getByRole('radio', { name: /跟随系统/ }));
    expect(view.getByText('重置代理配置？')).toBeTruthy();
    await act(() => navigationRef.navigate('NetworkSettings', { page: 'log' }));
    expect(navigationRef.getCurrentRoute()?.params).toMatchObject({ page: 'log' });
    expect(view.queryByTestId('app-dialog')).toBeNull();
    expect(runtime.proxy.setNetworkMode).not.toHaveBeenCalled();
  });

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

  it.each(['system', 'doh'] as const)('allows editing a rejected proxy without leaving %s', async (mode) => {
    const setNetworkMode = jest
      .fn<MoreRouteRuntimeValue['proxy']['setNetworkMode']>()
      .mockRejectedValue(new Error('无法应用代理'));
    const runtime = createMoreRouteRuntime({
      proxy: {
        activeProfile: profile,
        proxyState: {
          enabled: false,
          activeId: profile.id,
          profiles: [profile],
          dohUrl: mode === 'doh' ? 'https://dns.example/dns-query' : undefined
        },
        effectiveMode: mode,
        applyStatus: mode === 'doh' ? 'applied' : 'disabled',
        setNetworkMode
      }
    });
    const view = await renderNetworkSettings(runtime);
    await fireEvent.press(view.getByRole('radio', { name: /应用代理/ }));
    expect(await view.findByText('无法应用代理')).toBeTruthy();
    await fireEvent.press(view.getByText('管理代理'));
    await fireEvent.press(await view.findByLabelText('编辑代理'));
    await fireEvent.changeText(view.getByLabelText('端口'), '9080');
    await fireEvent.press(view.getByLabelText('确定'));

    expect(runtime.proxy.upsertProxyProfile).toHaveBeenCalledWith(
      expect.objectContaining({ id: profile.id, port: 9080 })
    );
    expect(runtime.proxy.selectProxyProfile).not.toHaveBeenCalled();
    expect(setNetworkMode.mock.calls).toEqual([['proxy']]);
    expect(view.getByText('添加代理')).toBeTruthy();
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
    const runtime = createMoreRouteRuntime();
    function Settings() {
      const proxy = useNetworkProxyRuntime({ notify: runtime.notify });
      return networkSettingsTree({ ...runtime, proxy });
    }
    const view = await render(<Settings />);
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

  it('selects the saved profile before enabling the application proxy', async () => {
    const actions: string[] = [];
    const runtime = createMoreRouteRuntime({
      proxy: {
        upsertProxyProfile: async (profile) => {
          actions.push(`save:${profile.id}`);
        },
        selectProxyProfile: async (id) => {
          actions.push(`select:${id}`);
        },
        setNetworkMode: async (mode) => {
          actions.push(mode);
        }
      }
    });
    const view = await renderNetworkSettings(runtime);
    await fireEvent.press(view.getByRole('radio', { name: /应用代理/ }));
    await openAndFillNewProxyForm(view);
    await fireEvent.press(view.getByLabelText('确定'));
    expect(actions).toEqual([expect.stringMatching(/^save:.+/), actions[0]!.replace('save:', 'select:'), 'proxy']);
  });

  it('keeps a saved proxy edit but stops automatic activation after leaving the profile page', async () => {
    const save = Promise.withResolvers<void>();
    onCleanup(() => save.resolve());
    const upsert = jest.fn(() => save.promise);
    const runtime = createMoreRouteRuntime({ proxy: { upsertProxyProfile: upsert } });
    const view = await renderNetworkSettings(runtime, navigationRef);
    await fireEvent.press(view.getByRole('radio', { name: /应用代理/ }));
    await openAndFillNewProxyForm(view);
    await fireEvent.press(view.getByLabelText('确定'));
    expect(upsert).toHaveBeenCalledTimes(1);
    await navigateToExampleTopic('142');
    expect(await view.findByText('新打开的主题')).toBeTruthy();
    await act(async () => save.resolve());
    expectNoCalls({ select: runtime.proxy.selectProxyProfile, mode: runtime.proxy.setNetworkMode });
    expect(navigationRef.getCurrentRoute()?.name).toBe('Topic');
  });

  const nativeRequest = { timeMs: 12345, diagnosticKind: 'network', operation: 'request' };
  const verificationFailure = { ...nativeRequest, source: 'linuxdo', phase: 'verification-failed', outcome: 'failure' };

  function journalSnapshot(native: object[], js: object[] = []): journal.DiagnosticJournalSnapshot {
    const lines = (events: object[]) => events.map((entry) => JSON.stringify(entry)).join('\n');
    return { status: 'available', health: {}, crashLines: '', nativeLines: lines(native), jsLines: lines(js) };
  }

  it('opens a network-only log, filters failures, and retries an unavailable journal', async () => {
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
    expect(await view.findByText('暂时无法读取网络日志，请刷新重试。')).toBeTruthy();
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
    reading.mockResolvedValue({ ...snapshot, jsLines: '', nativeLines: '' });
    await fireEvent.press(view.getByRole('button', { name: '刷新日志' }));
    expect(await view.findByText('最近没有失败记录。')).toBeTruthy();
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
    expect(view.queryByText(/private-field/)).toBeNull();
  });

  it('distinguishes DNS query types on the verification log screen and in copied failures', async () => {
    const entry = {
      ...verificationFailure,
      resource: 'document',
      verificationFailure: 'dns',
      socketFailure: 'timeout'
    };
    const copy = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);
    const events = ['address', 'https', 'private.example'].map((dnsQuery) => ({ ...entry, dnsQuery }));
    jest.spyOn(journal, 'readDiagnosticJournal').mockResolvedValue(journalSnapshot(events));
    const view = await renderNetworkSettings();
    await fireEvent.press(view.getByText('网络日志'));
    await fireEvent.press(await view.findByRole('button', { name: '仅看失败' }));
    const results = ['DNS 解析失败（IP 地址） · 超时', 'DNS 解析失败（HTTPS 记录） · 超时', 'DNS 解析失败 · 超时'];
    expectTexts(view, ...results);
    expect(view.queryByText(/private\.example/)).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '复制日志' }));
    expect(copy).toHaveBeenCalledWith(
      results.map((result) => `1970-01-01T00:00:12.345Z · linux.do · 网站验证页 · ${result}`).join('\n')
    );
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

  it.each([
    ['Edge Smart DoH', 'https://edge.1molchuan.top/dns-query'],
    ['Cloudflare DNS', 'https://cf-doh.yormb.cn/cloudflare/dns-query'],
    ['Google Public DNS', 'https://cf-doh.yormb.cn/google/dns-query']
  ])('applies the %s DoH address only after confirmation', async (title, endpoint) => {
    const { view, runtime } = await openDohPicker();
    expect(view.getByText('应用')).toBeDisabled();
    expect(view.queryByText(endpoint)).toBeNull();
    await fireEvent.press(view.getByText(title));
    expect(view.getByRole('radio', { name: new RegExp(title), checked: true })).toBeTruthy();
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

  it('reopens the active DoH preset without switching when a different service is cancelled', async () => {
    const runtime = savedDoh('https://cf-doh.yormb.cn/google/dns-query');
    const view = await renderNetworkSettings(runtime);
    await fireEvent.press(view.getByRole('radio', { name: /DoH \+ ECH.*Google Public DNS/, checked: true }));
    const selectedGoogle = () =>
      within(view.getByTestId('modal-sheet')).getByRole('radio', { name: /Google Public DNS.*Yormb/, checked: true });
    expect(selectedGoogle()).toBeTruthy();
    expect(view.getByText('应用')).toBeDisabled();
    await fireEvent.press(view.getByText('自定义'));
    expect(view.getByText('应用')).toBeDisabled();
    await fireEvent.press(view.getByRole('button', { name: '返回服务列表' }));
    await fireEvent.press(view.getByText('Cloudflare DNS'));
    await fireEvent.press(view.getByText('取消'));
    await fireEvent.press(view.getByRole('radio', { name: /DoH \+ ECH.*Google Public DNS/, checked: true }));
    expect(selectedGoogle()).toBeTruthy();
    expectNoCalls({ fetch: runtime.proxy.networkProxyFetcher, mode: runtime.proxy.setNetworkMode });
  });

  it('keeps the custom DoH draft across choices and restores the saved URL on cancel', async () => {
    const saved = 'https://cloudflare-dns.com/dns-query';
    const runtime = savedDoh(saved);
    const view = await renderNetworkSettings(runtime);
    expect(view.queryByText(saved)).toBeNull();
    await fireEvent.press(view.getByRole('radio', { name: /DoH \+ ECH.*cloudflare-dns.com/, checked: true }));
    expect(view.getByRole('radio', { name: '自定义', checked: true })).toBeTruthy();
    expect(view.getByDisplayValue(saved)).toBeTruthy();
    await fireEvent.changeText(view.getByLabelText('DoH 服务地址'), `  ${saved}  `);
    expect(view.getByText('应用')).toBeDisabled();
    const draft = 'https://resolver.example/dns-query';
    await fireEvent.changeText(view.getByLabelText('DoH 服务地址'), draft);
    await fireEvent.press(view.getByText('Edge Smart DoH'));
    expect(view.queryByDisplayValue(draft)).toBeNull();
    await fireEvent.press(view.getByText('自定义'));
    expect(view.getByDisplayValue(draft)).toBeTruthy();
    await fireEvent(view.getByTestId('modal-sheet'), 'requestClose');
    await fireEvent.press(view.getByRole('radio', { name: /DoH \+ ECH/, checked: true }));
    expect(view.getByDisplayValue(saved)).toBeTruthy();
    expect(runtime.proxy.setNetworkMode).not.toHaveBeenCalled();
  });

  it('shows who handles each preset before selection and keeps full details in the info action', async () => {
    const { view, runtime } = await openDohPicker();
    const edge = view.getByRole('radio', { name: /Edge Smart DoH.*调整部分站点的解析结果/, checked: false });
    expect(view.getByRole('radio', { name: /Cloudflare DNS.*Yormb/, checked: false })).toBeTruthy();
    expect(view.getByRole('radio', { name: /Google Public DNS.*Yormb/, checked: false })).toBeTruthy();
    expect(view.queryByText(/服务商能看到域名/)).toBeNull();
    await fireEvent.press(edge);
    await fireEvent.press(view.getByRole('button', { name: 'DoH 与 ECH 说明' }));
    expect(view.getByTestId('app-dialog')).toHaveTextContent(/服务商能看到域名/);
    await fireEvent.press(view.getByText('知道了'));
    expect(view.getByRole('radio', { name: /Edge Smart DoH/, checked: true })).toBeTruthy();
    expect(runtime.proxy.setNetworkMode).not.toHaveBeenCalled();
  });

  it('keeps the address, validation and actions visible instead of clipping presets above the keyboard', async () => {
    const dismiss = jest.spyOn(Keyboard, 'dismiss');
    const { view } = await openDohPicker();
    await fireEvent.press(view.getByText('自定义'));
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
    expect(sheet.getByDisplayValue('http://example.invalid/')).toBe(input);
    expect(sheet.getByRole('radio', { name: '自定义', checked: true })).toBeTruthy();
    await fireEvent.press(sheet.getByText('Cloudflare DNS'));
    expect(view.queryByRole('alert')).toBeNull();
    expect(view.getByRole('button', { name: '应用' })).toBeEnabled();
  });

  it('does not reopen the preset list when the keyboard closes during a custom DoH apply', async () => {
    const pending = Promise.withResolvers<void>();
    onCleanup(() => pending.resolve());
    const setNetworkMode = jest.fn<MoreRouteRuntimeValue['proxy']['setNetworkMode']>(() => pending.promise);
    const { view } = await openDohPicker({ setNetworkMode });
    await fireEvent.press(view.getByText('自定义'));
    const input = view.getByLabelText('DoH 服务地址');
    const endpoint = 'https://resolver.example/dns-query';
    try {
      await showAndroidKeyboard(357);
      await fireEvent.changeText(input, endpoint);
      await fireEvent.press(view.getByText('应用'));
      expect(setNetworkMode).toHaveBeenCalledWith('doh', endpoint, false);
    } finally {
      await hideAndroidKeyboard();
    }
    expect(view.queryByText('选择 DoH 服务')).toBeNull();
    expect(view.getByDisplayValue(endpoint)).toBe(input);
    await act(async () => pending.reject(new Error('无法应用该服务')));
    expect(view.getByRole('alert', { name: '无法应用该服务' })).toBeVisible();
    expect(view.getByDisplayValue(endpoint)).toBe(input);
    await fireEvent.press(view.getByRole('button', { name: '返回服务列表' }));
    expect(view.getByRole('radio', { name: '自定义', checked: true })).toBeTruthy();
  });

  it('keeps diagnostics in place and the confirmed mode highlighted while switching back to system', async () => {
    const pending = Promise.withResolvers<void>();
    onCleanup(() => pending.resolve());
    const runtime = savedDoh('https://resolver.example/dns-query', {
      systemNetworkLabel: 'Wi-Fi',
      setNetworkMode: jest.fn(() => pending.promise)
    });
    const view = await renderNetworkSettings(runtime);
    const connection = await view.findByText('Wi-Fi');
    const test = view.getByRole('button', { name: '测试当前网络' });
    const verify = view.getByRole('button', { name: '打开网站验证页' });
    const queuedTest = capturePress(test);
    const queuedVerification = capturePress(verify);
    const title = view.getByText('DoH + ECH');
    const color = StyleSheet.flatten(title.props.style).color;
    await fireEvent.press(view.getByRole('radio', { name: /跟随系统/ }));
    expect(runtime.proxy.setNetworkMode).toHaveBeenCalledWith('system');
    expect(view.getByText('Wi-Fi')).toBe(connection);
    expect(view.getByRole('button', { name: '测试当前网络' })).toBe(test);
    expect(view.getByRole('button', { name: '打开网站验证页' })).toBe(verify);
    expect(test).toBeDisabled();
    expect(verify).toBeDisabled();
    expect(view.getByRole('radio', { name: /DoH \+ ECH/, checked: true })).toBeDisabled();
    expect(title).toHaveStyle({ color });
    await fireEvent.press(test);
    await fireEvent.press(verify);
    await act(async () => {
      queuedTest();
      queuedVerification();
    });
    expectNoCalls({ fetch: runtime.proxy.networkProxyFetcher, verify: runtime.account.center.command });
    await act(async () => pending.reject(new Error('无法切换网络')));
    expect(test).toBeEnabled();
    expect(verify).toBeEnabled();
    expect(view.getByRole('alert', { name: '无法切换网络' })).toBeVisible();
  });

  it('validates custom DoH addresses locally and submits only the corrected address', async () => {
    const { view, runtime } = await openDohPicker();
    expect(runtime.proxy.setNetworkMode).not.toHaveBeenCalled();
    await fireEvent.press(view.getByText('自定义'));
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
    expect(runtime.proxy.setNetworkMode).toHaveBeenCalledWith('doh', 'https://dns.example/dns-query', false);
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

  it('allows retrying the saved DoH service when its status is unconfirmed', async () => {
    const dohUrl = 'https://edge.1molchuan.top/dns-query';
    const { view, runtime } = await openDohPicker({
      proxyState: { ...networkProxy.createEmptyNetworkProxyState(), dohUrl },
      effectiveMode: undefined,
      applyStatus: 'failed',
      applyError: '上次应用失败'
    });
    const sheet = within(view.getByTestId('modal-sheet'));
    expect(sheet.getByText('连接状态待确认')).toBeTruthy();
    expect(sheet.getByRole('radio', { name: /Edge Smart DoH/, checked: true })).toBeTruthy();
    await fireEvent.press(sheet.getByText('应用'));
    expect(runtime.proxy.setNetworkMode).toHaveBeenCalledWith('doh', dohUrl, false);
  });

  it('accepts one confirmation per visit and keeps the attempted route error visible', async () => {
    const setNetworkMode = jest
      .fn<MoreRouteRuntimeValue['proxy']['setNetworkMode']>()
      .mockRejectedValue(new Error('新线路失败'));
    const { view } = await openDohPicker({ setNetworkMode, applyStatus: 'failed', applyError: '旧线路失败' });
    await fireEvent.press(view.getByText('Edge Smart DoH'));
    const apply = capturePress(view.getByRole('button', { name: '应用' }));
    await act(() => {
      apply();
      apply();
    });
    expect(setNetworkMode).toHaveBeenCalledTimes(1);
    expect(view.getByText(/新线路失败/)).toBeTruthy();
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
    await fireEvent.press(view.getByText('自定义'));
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
    expect(runtime.proxy.setNetworkMode).toHaveBeenCalledWith('doh', 'https://next.example/dns-query', false);
  });

  it('ignores a queued confirmation from a dismissed DoH picker on the same screen', async () => {
    const { view, runtime } = await openDohPicker();
    await fireEvent.press(view.getByText('Edge Smart DoH'));
    const oldApply = capturePress(view.getByRole('button', { name: '应用' }));
    await fireEvent.press(view.getByLabelText('关闭 DoH 设置'));
    expect(view.getByRole('radio', { name: /跟随系统/, checked: true })).toBeTruthy();
    await fireEvent.press(view.getByRole('radio', { name: /DoH \+ ECH/ }));
    await fireEvent.press(view.getByText('Cloudflare DNS'));
    await act(() => oldApply());
    expect(runtime.proxy.setNetworkMode).not.toHaveBeenCalled();
    expect(view.getByRole('radio', { name: /Cloudflare DNS/, checked: true })).toBeTruthy();
  });

  it('tests the four sites over the current route and keeps website verification available', async () => {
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
    expect(view.getByText(/连接失败 ·/)).toBeTruthy();
    expect(view.getByText('测试中')).toBeTruthy();
    await act(async () => slow.resolve(new Response('', { status: 503 })));
    expect(await view.findByText(/站点返回错误 · HTTP 503/)).toBeTruthy();
    expect(fetcher.mock.calls.every(([, init]) => init?.credentials === 'omit')).toBe(true);
    expect(fetcher.mock.calls.map(([url]) => url).sort()).toEqual(
      ['https://linux.do/', 'https://www.nodeseek.com/', 'https://www.v2ex.com/', 'https://www.yaohuo.me/'].sort()
    );
    await fireEvent.press(view.getByText('打开网站验证页'));
    expect(runtime.account.center.command).toHaveBeenCalledWith({ type: 'open-linuxdo-verification' });
    const queuedTest = capturePress(view.getByRole('button', { name: '测试当前网络' }));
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
        expect(runtime.notify).toHaveBeenCalledWith(
          label === '导出备份文件' ? '备份已保存到所选位置' : '备份已恢复，本机资料已合并'
        )
      );
    }
  );

  it('ignores queued diagnostic sharing after a warm link and settles an export started while focused', async () => {
    const settled = Promise.withResolvers<void>();
    onCleanup(() => settled.resolve());
    const exportLog = jest.spyOn(diagnosticFileStore, 'exportDiagnosticLog').mockReturnValue(settled.promise);
    const runtime = createMoreRouteRuntime();
    const { view, followLinkThen, goBack } = await renderWarmMore(runtime);
    const queued = view.getByRole('button', { name: '问题诊断' });
    await followLinkThen(() => fireEvent.press(queued));
    expect(exportLog).not.toHaveBeenCalled();

    await goBack();
    const { pending: exportPress } = await actStart(() => fireEvent.press(view.getByTestId('more-diagnostics')));
    try {
      expect(exportLog).toHaveBeenCalledTimes(1);
      expect(exportLog).toHaveBeenCalledWith({ ...runtime.diagnostics.metadata, currentScreen: 'more' });
      await followLinkThen();
      expect(await view.findByText('通过链接打开的主题')).toBeVisible();
      expect(runtime.notify).not.toHaveBeenCalledWith('诊断日志已生成');
    } finally {
      await actResolveAndWait(settled, () => exportPress);
    }
    expect(runtime.notify).toHaveBeenCalledWith('诊断日志已生成');
    expect(exportLog).toHaveBeenCalledTimes(1);
  });

  it.each(['start', 'resume'] as const)(
    'ignores a queued update %s after leaving More and accepts a fresh one on return',
    async (action) => {
      const update = createUpdateInfo();
      const runtime = createMoreRouteRuntime({
        update: {
          phase: 'idle',
          appUpdateBusy: false,
          appUpdateInfo: update,
          artifact: action === 'resume' ? { kind: 'partial', downloadedBytes: 1, totalBytes: 10, update } : null
        }
      });
      const launch =
        action === 'resume' ? runtime.update.resumeAppUpdateDownload : runtime.update.startAppUpdateDownload;
      const label = action === 'resume' ? '继续下载' : '下载并安装';
      const panel = jest.spyOn(updatePanel, 'MoreUpdatePanel');
      const { view, followLinkThen, goBack } = await renderWarmMore(runtime);
      const button = view.getByLabelText(label);
      const queued = panel.mock.calls.at(-1)![0].runtime[action];
      await followLinkThen(() => fireEvent.press(button));
      expect(launch).not.toHaveBeenCalled();
      await goBack();
      await act(async () => queued());
      expect(launch).not.toHaveBeenCalled();
      await fireEvent.press(view.getByLabelText(label));
      expect(launch).toHaveBeenCalledTimes(1);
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

  it('samples scrolling content below a separately measured glass header', async () => {
    const view = await render(
      <NavigationBackdropProvider>
        <MoreScreen {...moreProps()} />
        <NavigationGlass />
      </NavigationBackdropProvider>
    );
    const content = within(view.getByTestId('more-glass-content'));
    const header = view.getByTestId('more-glass-header');
    expect(within(header).getByText('我的')).toBeTruthy();
    expect(content.queryByText('我的')).toBeNull();
    expect(content.getByTestId('account-site-nodeseek')).toBeTruthy();
    const topGlass = view.getByTestId('navigation-glass-toolbar');
    const bottomGlass = view.getByTestId('navigation-glass');
    expect(topGlass.props.blurTarget.current).toBeTruthy();
    expect(topGlass.props.blurTarget.current).toBe(bottomGlass.props.blurTarget.current);
    expect(topGlass.props.blurMethod).toBe('dimezisViewport');
    await fireEvent(header, 'layout', { nativeEvent: { layout: { height: 104 } } });
    expect(StyleSheet.flatten(view.getByTestId('more-scroll').props.contentContainerStyle).paddingTop).toBe(104);
  });

  it('shows account controls directly above grouped personal settings', async () => {
    const view = await renderMore();

    expect(view.getByText('我的')).toBeTruthy();
    expect(view.queryByText('测试工具')).toBeNull();
    expect(view.getByTestId('account-site-nodeseek')).toBeTruthy();
    expectNoLabels(view, '展开账号中心', '收起账号中心');
    expect(view.getByTestId('more-content-sources')).toBeTruthy();
    expect(view.getByTestId('more-appearance')).toBeTruthy();
    expect(
      view.getByText('浅色 ·\u00A0界\u2060面\u00A0100% ·\u00A0阅\u2060读\u00A0100%', { normalizer: (text) => text })
    ).toBeTruthy();
    expect(view.getByRole('button', { name: '收藏' })).toBeTruthy();
    expect(view.getByRole('button', { name: '关注' })).toBeTruthy();
    expect(view.getByRole('button', { name: '历史' })).toBeTruthy();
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

  it('updates download progress without rerunning unrelated account and proxy layout consumers', async () => {
    const queryClient = createMoreTestQueryClient();
    const runtime = createMoreRouteRuntime();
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
    expect(mockWindowDimensionsCalls).toBe(0);
    const beforeProgress = mockWindowDimensionsCalls;

    for (let percent = 10; percent <= 100; percent += 10) {
      await act(async () => {
        runtime.update.downloadProgress.set(formatAppUpdateDownloadProgress('2.0.0', percent, 100));
      });
      expect(view.getByRole('button', { name: '暂停下载' }).props.accessibilityValue.now).toBe(percent);
    }
    expect(mockWindowDimensionsCalls - beforeProgress).toBe(0);

    await view.rerender(
      screen({
        ...runtime,
        reader: { ...reader, settings: { ...reader.settings, fontScale: 1.15 } }
      })
    );
    expect(view.getByText('115%')).toBeTruthy();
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
          observeBoard: (board) => controller.observeBoard(board, ticket)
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

  it('ignores a queued network mode change after returning from a warm topic link', async () => {
    const runtime = createMoreRouteRuntime({
      proxy: { proxyState: { enabled: false, activeId: null, profiles: [], dohUrl: 'https://dns.example/dns-query' } }
    });
    const { view, followLinkThen, goBack } = await renderWarmMore(runtime);
    await fireEvent.press(view.getByTestId('more-proxy'));
    const system = () => view.getByRole('radio', { name: /跟随系统/ });
    const queued = capturePress(system());
    await followLinkThen();
    await goBack();
    await act(async () => queued());
    expect(runtime.proxy.setNetworkMode).not.toHaveBeenCalled();
    await fireEvent.press(system());
    expect(runtime.proxy.setNetworkMode).toHaveBeenCalledWith('system');
  });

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
    let step = view.getByLabelText('增大阅读字号');
    while (StyleSheet.flatten(step.props.style)?.width === undefined) step = step.parent!;
    expect(StyleSheet.flatten(step.props.style)).toMatchObject({ width: 48, height: 48 });
    await fireEvent(slider, 'valueChange', 1.15);
    expect(view.getByText('115%')).toBeTruthy();
    expect(updateSettings).not.toHaveBeenCalled();

    await fireEvent.press(view.getByLabelText('收起外观'));
    expect(view.getByTestId('appearance-reading-font-scale-slider', { includeHiddenElements: true })).toBe(slider);
    expect(view.queryByLabelText('增大阅读字号')).toBeNull();
    expect(view.getAllByText('100%', { includeHiddenElements: true })).toBeTruthy();
    await fireEvent.press(view.getByLabelText('增大阅读字号', { includeHiddenElements: true }));
    await act(async () => {
      slider.props.onRNCSliderValueChange({ nativeEvent: { value: 1.3 } });
      slider.props.onRNCSliderSlidingComplete({ nativeEvent: { value: 1.3 } });
    });
    expect(view.getAllByText('100%', { includeHiddenElements: true })).toBeTruthy();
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

  it('keeps the selected site when all account sources are temporarily disabled', async () => {
    const enabled = moreProps({ account: { enabledSessionSources: ['linuxdo', 'nodeseek'] } });
    const view = await render(<MoreScreen {...enabled} />);

    await fireEvent.press(view.getByTestId('account-site-linuxdo'));

    await view.rerender(<MoreScreen {...moreProps({ account: { enabledSessionSources: [] } })} />);
    expect(view.getByText('尚未启用账号站点')).toBeTruthy();
    await view.rerender(<MoreScreen {...enabled} />);

    expect(view.getByTestId('account-site-linuxdo').props.accessibilityState.selected).toBe(true);
  });

  it.each(['verification', 'credential-fill'] as const)(
    'keeps the %s account selected after its surface closes',
    async (trigger) => {
      const initial = moreProps();
      const requested = moreProps({
        account:
          trigger === 'verification'
            ? { surfaces: { linuxdo: true } }
            : { center: { credentials: { pendingFillSite: 'linuxdo' } } }
      });
      const view = await render(<MoreScreen {...initial} />);

      await view.rerender(<MoreScreen {...requested} />);
      expect(view.getByTestId('account-site-linuxdo').props.accessibilityState.selected).toBe(true);
      await view.rerender(<MoreScreen {...initial} />);
      expect(view.getByTestId('account-site-linuxdo').props.accessibilityState.selected).toBe(true);
    }
  );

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

  it.each(['collapsed', 'inactive'] as const)(
    'pauses a retained pending level indicator while %s and resumes it without another read',
    async (hidden) => {
      const props = linuxDoProps({ busy: true });
      const view = await render(<MoreScreen {...props} />);
      const animatingIndicators = () =>
        view.root?.queryAll(
          (instance) => instance.props.accessibilityRole === 'progressbar' && instance.props.accessibilityState?.busy
        ) ?? [];
      await fireEvent.press(view.getByText('linux.do 等级'));
      const reading = view.getByText('加载中');
      expect(animatingIndicators().length).toBeGreaterThan(0);

      if (hidden === 'collapsed') await fireEvent.press(view.getByText('linux.do 等级'));
      else await view.rerender(<MoreScreen {...props} account={{ ...props.account, active: false }} />);

      expect(view.getByText('加载中', { includeHiddenElements: true })).toBe(reading);
      if (hidden === 'collapsed') expect(view.queryByText('加载中')).toBeNull();
      expect(props.account.center.linuxDoLevel.busy).toBe(true);
      expect(animatingIndicators()).toHaveLength(0);
      if (hidden === 'inactive') expect(view.getByLabelText('刷新中').props.accessibilityState.disabled).toBe(true);

      if (hidden === 'collapsed') await fireEvent.press(view.getByText('linux.do 等级'));
      else await view.rerender(<MoreScreen {...props} />);
      expect(view.getByText('加载中')).toBe(reading);
      expect(animatingIndicators().length).toBeGreaterThan(0);
      expect(props.account.center.linuxDoLevel.refresh).not.toHaveBeenCalled();
    }
  );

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
    expect(view.getByLabelText('重试等级', { includeHiddenElements: true })).toBe(retryLevel);
    await view.rerender(
      <MoreScreen {...props} account={{ ...props.account, enabledSessionSources: ['nodeseek', 'linuxdo'] }} />
    );
    await pressTestIds(view, 'account-site-nodeseek', 'account-site-linuxdo');
    expect(view.queryByLabelText('重试等级', { includeHiddenElements: true })).toBeNull();
    await fireEvent.press(view.getByText('linux.do 等级'));
    expect(view.getByLabelText('重试等级')).toBeTruthy();

    const withLinuxDoUser = (id: string) =>
      accountScreen(props, { read: { sessions: loggedInSessions({ linuxdo: linuxDoUser(id) }) } });
    const previousOwnerRetry = view.getByLabelText('重试等级');
    await view.rerender(withLinuxDoUser('next-owner'));
    const currentOwnerRetry = view.getByLabelText('重试等级');
    expect(currentOwnerRetry).not.toBe(previousOwnerRetry);
    await fireEvent.press(view.getByText('linux.do 等级'));
    expect(view.getByLabelText('重试等级', { includeHiddenElements: true })).toBe(currentOwnerRetry);
    await view.rerender(withLinuxDoUser('later-owner'));
    expect(view.queryByLabelText('重试等级', { includeHiddenElements: true })).toBeNull();
    await fireEvent.press(view.getByText('linux.do 等级'));
    expect(view.getByLabelText('重试等级')).toBeTruthy();
    expect(refreshLevel).toHaveBeenCalledTimes(2);
  });

  it('keeps the original retry and verified activity when Connect progress is unavailable', async () => {
    const error = 'Connect 当前登录会话不可用，请重试等级。';
    const profile = buildDiscourseLevelProfileFromSummary({ username: 'alice', trust_level: 3, days_visited: 42 });
    const refresh = jest.fn();
    const props = linuxDoProps({ error, profile, refresh });
    const view = await render(<MoreScreen {...props} />);
    await fireEvent.press(view.getByText('linux.do 等级'));
    expect(view.getByText(error)).toBeTruthy();
    expect(view.queryByRole('progressbar')).toBeNull();
    expect(view.queryByText(/通过 .* 项/)).toBeNull();
    await fireEvent.press(view.getByRole('tab', { name: '活跃数据' }));
    expect(view.getByText('42')).toBeTruthy();
    expect(view.getAllByText('—').length).toBeGreaterThan(0);
    await fireEvent.press(view.getByLabelText('重试等级'));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('reuses cached metric controls and resets low-frequency details across sources and user identities', async () => {
    const metricNodeSeekUser = (id: string) => nodeSeekUser(id, { username: `fixture-${id}` });
    const metricLinuxDoUser = linuxDoUser('metric-user');
    const nodeSeekProfile = (id: string) => ({
      ...metricNodeSeekUser(id),
      topicCount: 0,
      replyCount: 8,
      bio: `NS 资料 ${id}`
    });
    const linuxDoProfile = {
      ...metricLinuxDoUser,
      topicCount: 3,
      replyCount: 9,
      likesReceived: 7,
      timeRead: 600,
      bio: 'L 资料'
    };
    const getUserDetails = jest.fn<MoreAccount['read']['gateway']['getUserDetails']>(async ({ source, id }) =>
      source === 'linuxdo' ? linuxDoProfile : nodeSeekProfile(id)
    );
    const getOverview = jest.fn<MoreAccount['read']['gateway']['getNodeSeekAccountOverview']>(async ({ userId }) => ({
      source: 'nodeseek',
      userId,
      profile: nodeSeekProfile(userId),
      coin: 5,
      stardust: 2
    }));
    const getBoard = jest.fn<MoreAccount['read']['gateway']['getNodeSeekAttendanceBoard']>(async ({ userId }) =>
      emptyNodeSeekAttendanceBoard(userId)
    );
    const command = jest.fn<AccountCenter['command']>();
    const openCredits = jest.fn<AccountCenter['openCredits']>();
    const propsFor = (id: string) =>
      moreProps({
        account: {
          enabledSessionSources: ['nodeseek', 'linuxdo'],
          center: { command, openCredits },
          read: {
            sessions: loggedInSessions({ nodeseek: metricNodeSeekUser(id), linuxdo: metricLinuxDoUser }),
            gateway: {
              getReadPlan: authenticatedReadPlan('authenticated:metrics'),
              getUserDetails,
              getNodeSeekAccountOverview: getOverview,
              getNodeSeekAttendanceBoard: getBoard
            }
          }
        }
      });
    const view = await render(<MoreScreen {...propsFor('42')} />);

    await waitFor(() => expect(view.getByLabelText('回复 8')).toBeTruthy());
    await waitFor(() => expect(view.getByLabelText('鸡腿 5')).toBeTruthy());
    expect(view.queryByText('NS 资料 42', { includeHiddenElements: true })).toBeNull();
    await fireEvent.press(view.getByLabelText('更多资料'));
    const details = view.getByText('NS 资料 42');
    await fireEvent.press(view.getByLabelText('收起资料'));
    expect(view.getByText('NS 资料 42', { includeHiddenElements: true })).toBe(details);
    await fireEvent.press(view.getByTestId('account-site-linuxdo'));
    await waitFor(() => expect(view.getByLabelText('回复 9')).toBeTruthy());
    const linuxDoMetrics = ['主题 3', '回复 9', '获赞 7', '阅读时长 10 分'].map((label) => view.getByLabelText(label));
    expectNoLabels(view, '鸡腿 5', '星辰 2');
    for (const metric of linuxDoMetrics.slice(2)) {
      expect(metric.props.accessibilityRole).toBeUndefined();
      expect(metric.props.accessibilityHint).toBeUndefined();
      await fireEvent.press(metric);
    }
    expect(openCredits).not.toHaveBeenCalled();
    const replyMetric = view.getByLabelText('回复 9');
    expect(view.queryByText('L 资料', { includeHiddenElements: true })).toBeNull();
    await fireEvent.press(view.getByLabelText('更多资料'));
    expect(view.getByText('L 资料')).toBeTruthy();
    await fireEvent.press(view.getByTestId('account-site-nodeseek'));
    expect(view.getByLabelText('回复 8')).toBe(replyMetric);
    const nodeSeekMetrics = ['主题 0', '回复 8', '鸡腿 5', '星辰 2'].map((label) => view.getByLabelText(label));
    await fireEvent.press(view.getByLabelText('鸡腿 5'));
    expect(openCredits).toHaveBeenLastCalledWith({ userId: '42', currency: 'coin' });
    await fireEvent.press(view.getByLabelText('星辰 2'));
    expect(openCredits).toHaveBeenLastCalledWith({ userId: '42', currency: 'stardust' });
    expect(openCredits).toHaveBeenCalledTimes(2);
    expect(view.getByLabelText('更多资料').props.accessibilityState.expanded).toBe(false);
    expect(view.queryByText('NS 资料 42', { includeHiddenElements: true })).toBeNull();
    expect(view.queryByText('L 资料', { includeHiddenElements: true })).toBeNull();
    await fireEvent.press(view.getByTestId('account-site-linuxdo'));
    expect(view.getByLabelText('回复 9')).toBe(replyMetric);
    const cachedLinuxDoMetrics = ['主题 3', '回复 9', '获赞 7', '阅读时长 10 分'].map((label) =>
      view.getByLabelText(label)
    );
    await fireEvent.press(view.getByTestId('account-site-nodeseek'));
    expectCalledOnce({ getUserDetails, getOverview, getBoard });
    await fireEvent.press(view.getByLabelText('更多资料'));
    await view.rerender(<MoreScreen {...propsFor('43')} />);
    await waitFor(() => expect(view.getByLabelText('鸡腿 5')).toBeTruthy());
    expect(view.queryByText('NS 资料 42', { includeHiddenElements: true })).toBeNull();
    expect(view.queryByText('NS 资料 43', { includeHiddenElements: true })).toBeNull();
    expect(view.getByLabelText('更多资料').props.accessibilityState.expanded).toBe(false);
    await fireEvent.press(view.getByLabelText('回复 8'));
    expect(command).toHaveBeenLastCalledWith({
      type: 'open-user',
      user: metricNodeSeekUser('43'),
      initialTab: 'replies'
    });
    expect(cachedLinuxDoMetrics.map((metric, index) => metric === nodeSeekMetrics[index])).toEqual([
      true,
      true,
      true,
      true
    ]);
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
    for (const site of ['linuxdo', 'nodeseek'] as const) {
      commits.mockClear();
      mockWindowDimensionsCalls = 0;
      await view.rerender(panel(site, '42'));
      expect(mockWindowDimensionsCalls).toBe(1);
      expect(commits).toHaveBeenCalledTimes(1);
      expect(view.queryByText(`${site} 42`, { includeHiddenElements: true })).toBeNull();
    }
    await fireEvent.press(view.getByLabelText('更多资料'));
    expect(view.getByText('nodeseek 42')).toBeTruthy();
    for (const [site, id] of [
      ['linuxdo', '42'],
      ['linuxdo', '43']
    ] as const) {
      commits.mockClear();
      await view.rerender(panel(site, id));
      expect(commits).toHaveBeenCalledTimes(1);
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
    const slots = labels.map((label) => view.getByLabelText(`${label} 加载中`));
    expect(view.getAllByText('—')).toHaveLength(4);
    for (const slot of slots) {
      expect(slot.props.accessibilityState.busy).toBe(true);
      expect(StyleSheet.flatten(within(slot).getByText('—').props.style).color).toBe(defaultTheme.muted);
    }
    const shortcuts = ['我的主题', '我的帖子', '我的回复', '鸡腿流水', '星辰流水'];
    expectNoLabels(view, ...shortcuts);

    const partial = { ...data, profile: { ...user, topicCount: 0 } };
    await view.rerender(panel(partial));
    expect(view.getByLabelText(`${labels[0]} 0`)).toBe(slots[0]);
    expect(slots[0].props.accessibilityState.busy).toBe(false);
    expect(view.getAllByText('—')).toHaveLength(3);
    labels.slice(1).forEach((label, index) => {
      expect(view.getByLabelText(`${label} 加载中`)).toBe(slots[index + 1]);
    });

    await view.rerender(panel({ ...partial, busy: false, error: new Error('资料读取失败') }));
    labels.slice(1).forEach((label, index) => {
      expect(view.getByLabelText(`${label} 暂无数据`)).toBe(slots[index + 1]);
      expect(slots[index + 1].props.accessibilityState.busy).toBe(false);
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
      expect(view.getByLabelText(`${label} ${values[index]}`)).toBe(slots[index]);
      expect(slots[index].props.accessibilityState.busy).toBe(false);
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
    await waitFor(() => expect(view.getByLabelText('鸡腿 5')).toBe(coinSlot));
    expectNoLabels(view, '鸡腿流水', '星辰流水');
    expect(view.getByLabelText('星辰 暂无数据')).toBe(stardustSlot);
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
    const getUserDetails = jest.fn(async () => profile);
    const getNodeSeekAccountOverview = jest.fn(async () => ({
      source: 'nodeseek' as const,
      userId: '42',
      profile,
      coin: 0,
      stardust: 2,
      fans: 2
    }));
    const getNodeSeekAttendanceBoard = jest.fn(async () => emptyNodeSeekAttendanceBoard('42'));
    const props = nodeSeekProps(user, {
      getUserDetails,
      getNodeSeekAccountOverview,
      getNodeSeekAttendanceBoard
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
    expect(StyleSheet.flatten(view.getByLabelText('更多资料').props.style).minHeight).toBe(48);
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
    await pressTestIds(view, 'account-site-linuxdo', 'account-site-nodeseek');
    expect(getUserDetails).not.toHaveBeenCalled();
    expect(getNodeSeekAccountOverview).toHaveBeenCalledTimes(2);
    expect(getNodeSeekAttendanceBoard).toHaveBeenCalledTimes(2);
    await view.rerender(<MoreScreen {...props} />);
    expect(getNodeSeekAttendanceBoard).toHaveBeenCalledTimes(2);
    expect(getNodeSeekAccountOverview).toHaveBeenCalledTimes(2);
    expect(getUserDetails).not.toHaveBeenCalled();
    expect(view.getByLabelText('鸡腿 0')).toBeTruthy();
    getNodeSeekAccountOverview.mockRejectedValueOnce(new Error('NodeSeek 页面读取超时'));
    await fireEvent.press(view.getByLabelText('刷新账号'));
    await waitFor(() => expect(view.getByLabelText('重试资料')).toBeTruthy());
    expect(view.getByLabelText('主题 0')).toBeTruthy();
    expect(getUserDetails).not.toHaveBeenCalled();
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
      expect(StyleSheet.flatten(view.getByLabelText('主题 3').props.style).width).toBe('50%');
      expect(view.getByLabelText(`回复 ${replyCount}`).props.accessibilityRole).toBe('button');
      expect(view.queryByLabelText(`发言 ${replyCount}`)).toBeNull();
      expectNoLabels(view, '我的主题', '我的回复');
      await fireEvent.press(view.getByLabelText('主题 3'));
      expect(props.account.center.command).toHaveBeenLastCalledWith({ type: 'open-user', user, initialTab: 'topics' });
      await fireEvent.press(view.getByLabelText(`回复 ${replyCount}`));
      expect(props.account.center.command).toHaveBeenLastCalledWith({ type: 'open-user', user, initialTab: 'replies' });
    }
  );

  it('keeps the linux.do reply metric reachable when the reply count is unavailable', async () => {
    const { user, props } = linuxDoReplyProfile();
    const view = await render(<MoreScreen {...props} />);

    await waitFor(() => expect(view.getByLabelText('主题 3')).toBeTruthy());
    expectNoLabels(view, '回复 0', '我的回复');
    await fireEvent.press(view.getByLabelText('回复 暂无数据'));
    expect(props.account.center.command).toHaveBeenLastCalledWith({ type: 'open-user', user, initialTab: 'replies' });
  });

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

  it.each(['mode changes twice', 'initial discovery finishes'] as const)(
    'preserves measured source rows when screen-reader %s while collapsed',
    async (change) => {
      const discovery = Promise.withResolvers<boolean>();
      if (change === 'initial discovery finishes') mockIsScreenReaderEnabled.mockReturnValueOnce(discovery.promise);
      const updateSettings = jest.fn();
      const view = await render(contentSourceScreen(updateSettings, { expanded: false }));
      const heights = [56, 72, 64, 80];
      let y = 0;
      for (const [index, source] of INITIAL_SOURCE_ORDER.entries()) {
        await fireEvent(
          view.getByTestId(`content-source-row-${source}`, { includeHiddenElements: true }),
          'layout',
          layoutEvent(300, heights[index], y)
        );
        y += heights[index]!;
      }
      if (change === 'mode changes twice') {
        await act(async () => mockScreenReaderChangeListener?.(true));
        await act(async () => mockScreenReaderChangeListener?.(false));
      } else await act(async () => discovery.resolve(false));
      expect(updateSettings).not.toHaveBeenCalled();

      await fireEvent.press(view.getByLabelText('展开内容源'));
      const handle = view.getByLabelText('拖动排序：V2EX，第 1 项，共 4 项');
      expect(handle.props.gestureEnabled).toBe(true);
      await dragHandle(handle, 64);
      expect(updateSettings).toHaveBeenCalledTimes(1);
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

    const contentSourceToggle = view.getByLabelText('展开内容源');
    expect(contentSourceToggle.props.accessibilityState.expanded).toBe(false);
    expect(StyleSheet.flatten(contentSourceToggle.parent?.props.style)).toMatchObject({
      backgroundColor: 'transparent',
      borderRadius: 0,
      paddingHorizontal: 0
    });
    await fireEvent.press(contentSourceToggle);

    const sourceSwitches = getSourceSwitches(view);
    expect(sourceSwitches.map((control) => control.props.accessibilityLabel)).toEqual(sourceSwitchLabels());
    expect(sourceSwitches.every((control) => control.props.accessibilityState.checked === true)).toBe(true);
    const firstHandle = view.getByLabelText('拖动排序：V2EX，第 1 项，共 4 项');
    const lastHandle = view.getByLabelText('拖动排序：妖火，第 4 项，共 4 项');
    expect(StyleSheet.flatten(view.getByTestId('content-source-row-v2ex').props.style)).toMatchObject({
      marginHorizontal: 4
    });
    expect(firstHandle.props.accessibilityActions).toEqual([{ name: 'moveDown', label: '下移' }]);
    expect(lastHandle.props.accessibilityActions).toEqual([{ name: 'moveUp', label: '上移' }]);
    expect(StyleSheet.flatten(firstHandle.props.style)).toMatchObject({
      alignItems: 'flex-end',
      backgroundColor: 'transparent',
      height: 48,
      paddingRight: 3,
      width: 48
    });
    expect(StyleSheet.flatten(firstHandle.parent?.props.style)).toMatchObject({
      flexDirection: 'row',
      gap: 0
    });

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

  it('keeps settled rows on an array-shaped identity transform while other panels expand', async () => {
    const view = await renderMore();

    expect(view.queryByTestId('content-source-row-v2ex')).toBeNull();
    await fireEvent.press(view.getByLabelText('展开内容源'));
    expectIdentityRowTransforms(view);

    expect(view.getByTestId('more-diagnostics')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('展开备份 / 恢复'));
    expect(view.getByLabelText('导出备份文件')).toBeTruthy();
  });

  it('keeps drag frames off JS and persists the final source order once', async () => {
    const { view, updateSettings } = await renderMeasuredContentSources({ expanded: false });
    const handle = view.getByLabelText('拖动排序：V2EX，第 1 项，共 4 项');
    const restingStyle = StyleSheet.flatten(view.getByTestId('content-source-row-v2ex').props.style);
    expect(handle.props.gestureEnabled).toBe(true);
    await act(async () => {
      handle.props.onGestureStart({ translationY: 0 });
      for (let translationY = 1; translationY <= 20; translationY += 1) {
        handle.props.onGestureUpdate({ translationY });
      }
      for (const translationY of [120, 56, 168, 0, 120]) handle.props.onGestureUpdate({ translationY });
    });
    expect(mockDragRunsOnJS).toBe(false);
    expect(mockScheduleOnRN).toHaveBeenCalledTimes(1);
    const draggingStyle = StyleSheet.flatten(view.getByTestId('content-source-row-v2ex').props.style);
    expect(draggingStyle).toMatchObject({
      backgroundColor: defaultTheme.surface2,
      borderRadius: readerRadii.control,
      elevation: 2
    });
    expect(draggingStyle.borderTopWidth).toBe(restingStyle.borderTopWidth);
    expect(draggingStyle.marginHorizontal).toBe(restingStyle.marginHorizontal);
    expect(draggingStyle.paddingHorizontal).toBe(restingStyle.paddingHorizontal);
    expect(updateSettings).not.toHaveBeenCalled();

    await act(async () => {
      handle.props.onGestureFinalize({ canceled: false });
    });

    expect(mockScheduleOnRN).toHaveBeenCalledTimes(2);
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

  it('keeps each source on one native host across forward and reverse reorders', async () => {
    const { view, updateSettings, showOrder } = await renderMeasuredContentSources({ expanded: false });
    const v2exHost = view.getByTestId('content-source-row-v2ex');
    const linuxDoHost = view.getByTestId('content-source-row-linuxdo');
    const handle = view.getByLabelText('拖动排序：V2EX，第 1 项，共 4 项');
    await dragHandle(handle, 56, { finalize: false });
    const translations = mockSharedValues.filter((sharedValue) => sharedValue.value === 56);
    expect(translations).toHaveLength(1);
    const [dragTranslation] = translations;
    expect(dragTranslation?.value).toBe(56);

    mockDeferScheduleOnRN = true;
    await act(async () => {
      handle.props.onGestureFinalize({ canceled: false });
      handle.props.onGestureFinalize({ canceled: false });
    });

    expect(mockDeferredRNCalls).toHaveLength(1);
    expect(updateSettings).not.toHaveBeenCalled();
    expect(dragTranslation?.value).toBe(56);

    await flushDeferredRNCalls();
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(dragTranslation?.value).toBe(56);
    expect(StyleSheet.flatten(v2exHost.props.style).elevation).not.toBe(2);
    expect(StyleSheet.flatten(v2exHost.props.style).transform).toEqual([{ translateY: 56 }]);
    expect(StyleSheet.flatten(linuxDoHost.props.style).transform).toEqual([{ translateY: -56 }]);

    const swappedOrder = ['linuxdo', 'v2ex', 'nodeseek', 'yaohuo'] as const;
    await showOrder(swappedOrder);
    expect(getSourceSwitchLabels(view)).toEqual(sourceSwitchLabels());
    expectLabels(view, '拖动排序：linux.do，第 1 项，共 4 项', '拖动排序：V2EX，第 2 项，共 4 项');
    expect(view.getByTestId('content-source-row-v2ex')).toBe(v2exHost);
    expect(view.getByTestId('content-source-row-linuxdo')).toBe(linuxDoHost);
    expect(StyleSheet.flatten(view.getByTestId('content-source-row-v2ex').props.style)).toMatchObject({
      transform: [{ translateY: 56 }]
    });
    expect(StyleSheet.flatten(view.getByTestId('content-source-row-linuxdo').props.style)).toMatchObject({
      transform: [{ translateY: -56 }]
    });

    updateSettings.mockClear();
    await dragHandle(view.getByLabelText('拖动排序：V2EX，第 2 项，共 4 项'), -56);
    expect(updateSettings).toHaveBeenCalledWith(dropV2ex('linuxdo', swappedOrder));

    await view.rerender(contentSourceScreen(updateSettings, { expanded: false }));
    expect(view.getByTestId('content-source-row-v2ex')).toBe(v2exHost);
    expect(view.getByTestId('content-source-row-linuxdo')).toBe(linuxDoHost);
    expectIdentityRowTransforms(view, ['v2ex', 'linuxdo']);

    await fireEvent.press(view.getByLabelText('收起内容源'));
    expect(view.queryByTestId('content-source-row-v2ex')).toBeNull();
    await fireEvent.press(view.getByLabelText('展开内容源'));
    expect(getSourceSwitchLabels(view)).toEqual(sourceSwitchLabels());
    expectIdentityRowTransforms(view);

    await act(async () =>
      view.getByLabelText('拖动排序：V2EX，第 1 项，共 4 项').props.onGestureStart({ translationY: 0 })
    );
    expect(dragTranslation?.value).toBe(0);
  });

  it.each<[string, boolean | null | 'reject']>([
    ['screen-reader discovery is pending', null],
    ['screen-reader discovery fails', 'reject'],
    ['screen reader is enabled', true]
  ])('follows persisted preference order while %s', async (_case, screenReaderState) => {
    mockScreenReaderInitialState = screenReaderState;
    const { view, updateSettings, showOrder } = await renderMeasuredContentSources({ flush: true });

    await showOrder(ROTATED_SOURCE_ORDER);

    expect(getSourceSwitchLabels(view)).toEqual(sourceSwitchLabels(ROTATED_SOURCE_ORDER));
    expect(getSourceDragHandleLabels(view)).toEqual(sourceDragHandleLabels(ROTATED_SOURCE_ORDER));
    expect(view.getByLabelText('拖动排序：linux.do，第 1 项，共 4 项').props.gestureEnabled).toBe(false);
    expectIdentityRowTransforms(view, ROTATED_SOURCE_ORDER);
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('can drag unchanged rows after a TalkBack reorder remeasures only the two moved rows', async () => {
    const update = jest.fn();
    const order = readerData.settings.contentSources;
    const view = await render(contentSourceScreen(update, { contentSources: order }));
    await measureSourceRows(
      view,
      order.map(({ source }) => source)
    );
    await act(async () => mockScreenReaderChangeListener?.(true));
    await view.rerender(contentSourceScreen(update, { contentSources: [order[1]!, order[0]!, ...order.slice(2)] }));
    await measureSourceRow(view, order[1]!.source, 0);
    await measureSourceRow(view, order[0]!.source, 1);
    await act(async () => mockScreenReaderChangeListener?.(false));
    await dragHandle(view.getByLabelText('拖动排序：NodeSeek，第 3 项，共 4 项'), 56);
    expect(update).toHaveBeenCalledWith({
      kind: 'drop-source',
      source: 'nodeseek',
      target: 'yaohuo',
      fromOrder: ['linuxdo', 'v2ex', 'nodeseek', 'yaohuo']
    });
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
    expect(mockDeferredRNCalls).toHaveLength(2);

    await act(async () => {
      mockScreenReaderChangeListener?.(true);
      mockScreenReaderChangeListener?.(false);
    });
    await flushDeferredRNCalls();

    expect({
      persistedChanges: updateSettings.mock.calls.length,
      transforms: INITIAL_SOURCE_ORDER.map(
        (source) => StyleSheet.flatten(view.getByTestId(`content-source-row-${source}`).props.style).transform
      )
    }).toEqual({ persistedChanges: 0, transforms: [[], [], [], []] });
  });

  it.each(['recovery', 'restart-required', 'loading'] as const)(
    'disables source reordering while reader storage is %s',
    async (readerStatus) => {
      const { view, updateSettings: update } = await renderMeasuredContentSources({
        flush: true,
        readerStatus: 'ready'
      });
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

  it.each<[string, null | 'reject']>([
    ['screen-reader discovery is pending', null],
    ['screen-reader discovery fails', 'reject']
  ])('keeps drag writes disabled while %s', async (_case, screenReaderState) => {
    mockScreenReaderInitialState = screenReaderState;
    const { view, updateSettings } = await renderMeasuredContentSources({ flush: true });

    const handle = view.getByLabelText('拖动排序：V2EX，第 1 项，共 4 项');
    await dragHandle(handle, 112);

    expect({
      gestureEnabled: handle.props.gestureEnabled,
      persistedChanges: updateSettings.mock.calls.length
    }).toEqual({ gestureEnabled: false, persistedChanges: 0 });
  });

  it('opens each personal shortcut in its Library collection without a duplicate message entry', async () => {
    const open = jest.fn();
    const view = await renderMore({ utilities: { library: { open } } });

    for (const label of ['收藏', '关注', '历史']) {
      await fireEvent.press(view.getByRole('button', { name: label }));
    }
    expect(open.mock.calls).toEqual([['favorites'], ['users'], ['history']]);
    expect(StyleSheet.flatten(view.getByTestId('more-library-row').props.style)).toMatchObject({
      flexDirection: 'row',
      borderBottomWidth: StyleSheet.hairlineWidth
    });
    expect(view.queryByText('消息通知')).toBeNull();
  });

  it('checks in the header and keeps the same download control through progress updates', async () => {
    const onCheckAppUpdate = jest.fn();
    const onDownloadAppUpdate = jest.fn();
    const screen = (update: Partial<MoreScreenProps['update']> = {}) =>
      moreScreen({ update: { check: onCheckAppUpdate, start: onDownloadAppUpdate, ...update } });
    const view = await render(screen());

    expect(view.queryByText('有新版本')).toBeNull();
    const check = view.getByTestId('more-update-check');
    expect(view.queryByTestId('more-update-action')).toBeNull();
    await fireEvent.press(check);
    expect(onCheckAppUpdate).toHaveBeenCalledTimes(1);

    await view.rerender(screen({ phase: 'checking' }));
    expect(view.getByLabelText('检查中').props.accessibilityState.disabled).toBe(true);
    expect(view.getByTestId('more-update-check')).toBe(check);
    expect(view.queryByTestId('more-update-action')).toBeNull();

    const appUpdateInfo = createUpdateInfo({
      version: '1.4.0',
      versionCode: 68,
      notes: '## 更新内容\n\n- 优化版本检查\n\n## 问题修复\n\n- 修复已知问题'
    });
    await view.rerender(screen({ info: appUpdateInfo }));
    const action = view.getByRole('button', { name: '下载并安装' });
    expect(view.getByTestId('more-update-check')).toBeEnabled();
    expect(view.getByText(`当前版本 ${CURRENT_APP_VERSION} → 1.4.0`)).toBeTruthy();
    expect(view.getByLabelText(`当前版本 ${CURRENT_APP_VERSION}，更新至 1.4.0`)).toBeTruthy();
    expect(view.queryByText('1.4.0')).toBeNull();
    expect(view.getByRole('button', { name: '收起更新说明' })).toBeTruthy();
    expectTexts(view, '更新内容', '问题修复', '优化版本检查', '修复已知问题');
    await fireEvent.press(view.getByRole('button', { name: '收起更新说明' }));
    expect(view.queryByText('修复已知问题')).toBeNull();
    await fireEvent.press(view.getByLabelText('下载并安装'));
    expect(onDownloadAppUpdate).toHaveBeenCalledTimes(1);

    await view.rerender(
      screen({
        phase: 'downloading',
        progress: createAppUpdateProgress({
          title: '正在下载 1.4.0',
          downloadedBytes: 1024,
          totalBytes: 2048,
          percent: 50,
          percentLabel: '50%',
          sizeLabel: '1 KB / 2 KB'
        }),
        info: appUpdateInfo
      })
    );
    expectTexts(view, '1 KB / 2 KB', '50%');
    expect(view.queryByTestId('more-update-check')).toBeNull();
    expect(view.queryByText('修复已知问题')).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '展开更新说明' }));
    expect(view.getByText('修复已知问题')).toBeTruthy();
    expect(view.getByText(`当前版本 ${CURRENT_APP_VERSION} → 1.4.0`)).toBeTruthy();
    expect(view.queryByLabelText('下载中')).toBeNull();
    const pause = view.getByRole('button', { name: '暂停下载' });
    expect(pause === action).toBe(true);
    expect(pause.props.accessibilityState.disabled).toBe(false);
    expect(pause.props.accessibilityValue).toMatchObject({ now: 50, text: '1 KB / 2 KB，50%' });
    const height = StyleSheet.flatten(pause.props.style).minHeight;
    const hitSlop = pause.props.hitSlop;
    expect(height + (hitSlop?.top ?? 0) + (hitSlop?.bottom ?? 0)).toBeGreaterThanOrEqual(48);
  });

  it('routes proxy, diagnostic and backup actions and exposes their busy gates', async () => {
    const onExportBackupFile = jest.fn();
    const onExportDiagnosticLog = jest.fn();
    const onImportBackupFile = jest.fn();
    const onShowNetworkProxyPanelChange = jest.fn();
    const view = await renderMore({
      utilities: {
        backup: { exportFile: onExportBackupFile, importFile: onImportBackupFile },
        diagnostics: { exportLog: onExportDiagnosticLog },
        proxy: { open: () => onShowNetworkProxyPanelChange(true) }
      }
    });

    await fireEvent.press(view.getByText('网络设置'));
    expect(onShowNetworkProxyPanelChange).toHaveBeenCalledWith(true);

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

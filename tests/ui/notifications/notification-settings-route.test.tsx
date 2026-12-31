import {
  renderWithQuery,
  type FocusTestStackParamList,
  FocusTestStack,
  routeRuntime
} from './notificationRouteFixture';
import {
  createLoggedInSession,
  projectTestAccountSessions,
  createSiteSessionStates
} from '../../helpers/accountSessions';
import { describe, expect, it, jest } from '@jest/globals';
import * as settingsScreen from '@/features/notifications/NotificationSettingsScreen';
import { createNavigationContainerRef, NavigationContainer, StackActions } from '@react-navigation/native';
import { Linking, Text } from 'react-native';
import { AppDialog } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  useNotificationsRuntime,
  type NotificationOperationOutcome
} from '@/features/notifications/useNotificationsRuntime';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { useAppDeepLinkNavigation } from '@/app/useAppDeepLinkNavigation';
import type { Topic } from '@/domain/forum/models';
import { notificationSources } from '@/domain/forum/sourceCatalog';
import { formatDateTime } from '@/domain/forum/presentation';
import { NotificationSettingsRoute } from '@/features/notifications/NotificationSettingsRoute';
import {
  NotificationRouteRuntimeProvider,
  type NotificationRouteRuntimeValue
} from '@/features/notifications/NotificationRouteRuntime';
import { defaultNotificationState } from '@/platform/notifications/notificationStore';
import {
  notificationPermissionGranted,
  requestNotificationPermission,
  syncNotificationBackgroundRegistration
} from '@/platform/notifications/notificationSystem';
import { act, fireEvent, waitFor } from '../render';
import { expectCalledOnce, expectNoCalls, expectNoTexts } from '../checks';
import { testForumUser } from '../../helpers/topicFixtures';

function notificationSettingsDefaults() {
  return {
    appActive: true,
    hasCommittedSourceSettings: true,
    visibleNotificationSources: notificationSources,
    persistedNotificationAccess: { enabled: notificationSources, disableCounts: {} },
    getLinuxDoUserAgent: () => 'test',
    getNodeSeekUserAgent: () => 'test',
    checkRestoredAccount: jest.fn(() => undefined),
    requestAccountRecheck: jest.fn(() => undefined),
    openSource: () => true,
    notify: jest.fn(),
    remoteReady: false,
    sessionsReady: true,
    sessionEpochs: initialForumSessionEpochs
  };
}

async function renderNotificationSettings(openSystemSettings?: NotificationRouteRuntimeValue['openSystemSettings']) {
  const navigation = createNavigationContainerRef<FocusTestStackParamList>();
  const subscription = Linking.addEventListener('url', () => {});
  const addEventListener = jest.fn<typeof Linking.addEventListener>(() => subscription);
  const linking = { addEventListener, getInitialURL: async () => null };
  const pushTopic = (destination: { topic: Topic }) => {
    if (!navigation.isReady()) return false;
    navigation.dispatch(StackActions.push('Topic', destination));
    return true;
  };
  const sessions = projectTestAccountSessions(createSiteSessionStates());
  const ignore = jest.fn();
  function Harness() {
    const onReady = useAppDeepLinkNavigation(linking, pushTopic, {
      onDiscourseAuthRedirect: () => undefined,
      onInitialUrlRead: () => undefined
    });
    const runtime = useNotificationsRuntime({
      ...notificationSettingsDefaults(),
      fetcher: async () => new Response('{}'),
      onSessionExpired: ignore,
      privateAccessAllowed: () => false,
      sessions
    });
    return (
      <NotificationRouteRuntimeProvider
        value={{ ...routeRuntime(runtime.gateway), ...runtime, ...(openSystemSettings ? { openSystemSettings } : {}) }}
      >
        <NavigationContainer ref={navigation} onReady={onReady}>
          <FocusTestStack.Navigator initialRouteName="NotificationSettings">
            <FocusTestStack.Screen name="NotificationSettings" component={NotificationSettingsRoute} />
            <FocusTestStack.Screen name="Topic">{() => <Text>新打开的主题</Text>}</FocusTestStack.Screen>
          </FocusTestStack.Navigator>
        </NavigationContainer>
        <AppDialogHost />
      </NotificationRouteRuntimeProvider>
    );
  }
  const view = await renderWithQuery(<Harness />);
  const followLink = () => {
    const [[, onUrl]] = addEventListener.mock.calls;
    onUrl({ url: 'https://linux.do/t/176543' });
    expect(navigation.getCurrentRoute()?.name).toBe('Topic');
  };
  return { view, navigation, followLink };
}

function prepareNotificationOptIn() {
  let persisted = defaultNotificationState();
  persisted.sources.nodeseek.identityKey = 'nodeseek:42';
  const read = jest.mocked(AsyncStorage.getItem);
  const write = jest.mocked(AsyncStorage.setItem);
  const probe = jest.mocked(notificationPermissionGranted);
  const permission = jest.mocked(requestNotificationPermission);
  const syncBackground = jest.mocked(syncNotificationBackgroundRegistration);
  read.mockClear().mockImplementation(async () => JSON.stringify(persisted));
  write.mockClear().mockImplementation(async (_key, value) => {
    persisted = JSON.parse(value);
  });
  probe.mockReset().mockResolvedValue(false);
  permission.mockReset();
  syncBackground.mockClear();

  const sessions = projectTestAccountSessions(
    createSiteSessionStates({
      nodeseek: createLoggedInSession('nodeseek', {
        currentUser: testForumUser('nodeseek', '42', 'alice')
      })
    })
  );
  const alert = jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
  const globalChanges: Promise<NotificationOperationOutcome>[] = [];
  function SettingsHarness({ notify }: { notify: jest.Mock }) {
    const runtime = useNotificationsRuntime({
      ...notificationSettingsDefaults(),
      fetcher: async () => new Response(JSON.stringify({ data: [] })),
      onSessionExpired: jest.fn(),
      privateAccessAllowed: () => true,
      sessions
    });
    const setGlobalEnabled = (enabled: boolean) => {
      const change = runtime.setGlobalEnabled(enabled);
      globalChanges.push(change);
      return change;
    };
    return (
      <NotificationRouteRuntimeProvider
        value={{ ...routeRuntime(runtime.gateway), ...runtime, notify, setGlobalEnabled }}
      >
        <NavigationContainer>
          <FocusTestStack.Navigator initialRouteName="NotificationSettings">
            <FocusTestStack.Screen name="NotificationSettings" component={NotificationSettingsRoute} />
          </FocusTestStack.Navigator>
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>
    );
  }

  return {
    SettingsHarness,
    globalChanges,
    alert,
    write,
    probe,
    permission,
    syncBackground,
    get persisted() {
      return persisted;
    },
    restore() {
      read.mockImplementation(async () => null);
      write.mockImplementation(async () => undefined);
      probe.mockReset().mockResolvedValue(false);
      permission.mockReset().mockResolvedValue(false);
      alert.mockRestore();
    }
  };
}

function settingsRoute(runtime: NotificationRouteRuntimeValue) {
  return (
    <NotificationRouteRuntimeProvider value={runtime}>
      <NavigationContainer>
        <FocusTestStack.Navigator>
          <FocusTestStack.Screen name="NotificationSettings" component={NotificationSettingsRoute} />
        </FocusTestStack.Navigator>
      </NavigationContainer>
    </NotificationRouteRuntimeProvider>
  );
}

describe('notification settings route', () => {
  it('shows the last background failure and success for the current account only', async () => {
    const runtime = routeRuntime();
    runtime.state.globalEnabled = true;
    runtime.permission = 'granted';
    runtime.backgroundEnabled = true;
    const sessions = (id: string) =>
      projectTestAccountSessions(
        createSiteSessionStates({
          nodeseek: createLoggedInSession('nodeseek', { currentUser: testForumUser('nodeseek', id, 'alice') }),
          linuxdo: createLoggedInSession('linuxdo', { currentUser: testForumUser('linuxdo', 'bob', 'bob') })
        })
      );
    const at = '2026-12-31T06:15:00.000Z';
    const lastSuccessAt = '2026-12-31T06:00:00.000Z';
    const { sources } = runtime.state;
    sources.nodeseek.intentEnabled = true;
    sources.linuxdo.intentEnabled = true;
    sources.nodeseek.identityKey = 'nodeseek:42';
    sources.linuxdo.identityKey = 'linuxdo:bob';
    sources.nodeseek.backgroundCheck = { at, outcome: 'verification', lastSuccessAt };
    sources.linuxdo.backgroundCheck = { at, outcome: 'chat-incomplete', lastSuccessAt };
    const view = await renderWithQuery(settingsRoute({ ...runtime, sessions: sessions('42') }));
    expect(view.getByText(`后台检查失败 · ${formatDateTime(at)}`)).toBeTruthy();
    expect(view.getByText('请先完成原站验证')).toBeTruthy();
    expect(view.getByText(`上次成功 · ${formatDateTime(lastSuccessAt)}`)).toBeTruthy();
    expect(view.getByText(`后台检查部分完成 · ${formatDateTime(at)}`)).toBeTruthy();
    expect(view.getByText('普通通知已检查，聊天消息未能完整检查')).toBeTruthy();
    expect(view.getByText(`上次完整成功 · ${formatDateTime(lastSuccessAt)}`)).toBeTruthy();
    await view.rerender(settingsRoute({ ...runtime, sessions: sessions('other') }));
    expect(view.queryByText('请先完成原站验证')).toBeNull();
    expect(view.queryByText(/上次成功/)).toBeNull();
    expect(view.getByText('普通通知已检查，聊天消息未能完整检查')).toBeTruthy();
  });

  it.each(['same', 'changed'] as const)(
    'verifies the restored account before enabling its source (%s)',
    async (status) => {
      const runtime = routeRuntime();
      runtime.sessions.nodeseek = {
        ...runtime.sessions.nodeseek,
        identityTrust: 'unknown',
        restoredAccountPending: true
      };
      const check = Promise.withResolvers<Awaited<ReturnType<typeof runtime.reconcileAccountStatus>>>();
      runtime.reconcileAccountStatus = jest.fn(() => check.promise);
      const view = await renderWithQuery(settingsRoute(runtime));
      expect(runtime.reconcileAccountStatus).not.toHaveBeenCalled();
      await fireEvent(view.getByTestId('notification-source-switch-nodeseek'), 'valueChange', true);
      expect(runtime.reconcileAccountStatus).toHaveBeenCalledWith('nodeseek');
      expect(runtime.setSourceEnabled).not.toHaveBeenCalled();
      await act(async () => check.resolve({ status, session: createLoggedInSession('nodeseek') }));
      expect(runtime.setSourceEnabled).toHaveBeenCalledTimes(status === 'same' ? 1 : 0);
    }
  );

  it('claims a settings operation before two switch events can start the same change', async () => {
    const runtime = routeRuntime();
    runtime.state = { ...defaultNotificationState(), hasOptedIn: true };
    const pending = Promise.withResolvers<NotificationOperationOutcome>();
    runtime.setGlobalEnabled = jest.fn(() => pending.promise);
    const view = await renderWithQuery(settingsRoute(runtime));
    const toggle = view.getByTestId('notification-global-switch').props.onChange;
    const event = { nativeEvent: { value: true } };
    await act(async () => {
      toggle(event);
      toggle(event);
    });
    expect(runtime.setGlobalEnabled).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve('granted'));
  });
  it('cancels notification opt-in on Android Back and leaving settings without requesting permission', async () => {
    const permission = jest.mocked(requestNotificationPermission).mockClear();
    const write = jest.mocked(AsyncStorage.setItem).mockClear();
    const { view, navigation, followLink } = await renderNotificationSettings();
    const requestOptIn = async () => {
      const toggle = await view.findByTestId('notification-global-switch');
      await waitFor(() => expect(toggle.props.accessibilityState.disabled).toBe(false));
      await fireEvent(toggle, 'valueChange', true);
      expect(view.getByText('开启 Android 消息通知')).toBeTruthy();
    };
    await requestOptIn();
    await fireEvent(view.getByTestId('app-dialog'), 'requestClose');
    expect(view.queryByTestId('app-dialog')).toBeNull();
    await requestOptIn();
    await act(followLink);
    expect(view.queryByTestId('app-dialog')).toBeNull();
    await act(() => navigation.goBack());
    await requestOptIn();
    await fireEvent.press(view.getByRole('button', { name: '取消' }));
    expect(view.queryByTestId('app-dialog')).toBeNull();
    expectNoCalls({ permission, write });
  });

  it.each(['left', 'returned', 'current'] as const)(
    'applies first Android notification opt-in once with current settings focus after %s',
    async (transition) => {
      let persisted = defaultNotificationState();
      const read = jest.mocked(AsyncStorage.getItem);
      const write = jest.mocked(AsyncStorage.setItem);
      const permission = jest.mocked(requestNotificationPermission);
      read.mockClear().mockImplementation(async () => JSON.stringify(persisted));
      write.mockClear().mockImplementation(async (_key, value) => {
        persisted = JSON.parse(value);
      });
      const permissionResult = Promise.withResolvers<boolean>();
      permission.mockClear().mockReturnValue(permissionResult.promise);
      const alert = jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
      const { view, navigation, followLink } = await renderNotificationSettings();
      const requestOptIn = async () => {
        const toggle = await view.findByTestId('notification-global-switch');
        await waitFor(() => expect(toggle.props.accessibilityState.disabled).toBe(false));
        await fireEvent(toggle, 'valueChange', true);
        expect(alert.mock.calls.at(-1)?.[0]).toBe('开启 Android 消息通知');
        const accept = alert.mock.calls.at(-1)?.[2]?.find(({ text }) => text === '继续')?.onPress;
        expect(accept).toBeDefined();
        return accept!;
      };
      try {
        let confirm = await requestOptIn();
        expect(persisted.hasOptedIn).toBe(false);
        expect(permission).not.toHaveBeenCalled();
        if (transition !== 'current') {
          await act(async () => {
            followLink();
            if (transition === 'left') confirm();
          });
          await act(async () => navigation.goBack());
          expect(navigation.getCurrentRoute()?.name).toBe('NotificationSettings');
          if (transition === 'returned') await act(async () => confirm());
          expect(persisted.globalEnabled).toBe(false);
          expect(persisted.hasOptedIn).toBe(false);
          expectNoCalls({ write, permission });
          confirm = await requestOptIn();
        }
        await act(async () => {
          confirm();
          confirm();
        });
        await waitFor(() => expect(permission).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(persisted.androidPermissionRequestStarted).toBe(true));
        expect(write).toHaveBeenCalledTimes(2);
        expect(persisted).toMatchObject({
          globalEnabled: true,
          hasOptedIn: true,
          androidPermissionRequestStarted: true
        });
        await act(async () => {
          followLink();
          permissionResult.resolve(true);
        });
        expect(persisted.globalEnabled).toBe(true);
        expect(permission).toHaveBeenCalledTimes(1);
        expect(write).toHaveBeenCalledTimes(2);
      } finally {
        permissionResult.resolve(false);
        await view.unmount();
        read.mockImplementation(async () => null);
        write.mockImplementation(async () => undefined);
        permission.mockReset().mockResolvedValue(false);
        alert.mockRestore();
      }
    }
  );

  it('retries a failed background registration from settings without another permission prompt', async () => {
    const fixture = prepareNotificationOptIn();
    const { SettingsHarness, probe, syncBackground } = fixture;
    Object.assign(fixture.persisted, { globalEnabled: true, hasOptedIn: true, androidPermissionRequestStarted: true });
    fixture.persisted.sources.nodeseek.intentEnabled = true;
    probe.mockResolvedValue(true);
    syncBackground.mockRejectedValueOnce(new Error('registration unavailable'));
    const view = await renderWithQuery(<SettingsHarness notify={jest.fn()} />);
    try {
      const retry = await view.findByText('重试通知初始化');
      expect(syncBackground).toHaveBeenCalledTimes(1);
      expect(view.getByText('后台当前暂停')).toBeTruthy();
      await fireEvent.press(retry);
      await waitFor(() => expectNoTexts(view, '后台当前暂停', '重试通知初始化'));
      expect(syncBackground).toHaveBeenCalledTimes(2);
      expect(syncBackground).toHaveBeenLastCalledWith(expect.objectContaining({ shouldRun: true }));
      expectNoCalls({ permission: fixture.permission, write: fixture.write });
    } finally {
      await view.unmount();
      fixture.restore();
    }
  });

  it('keeps first opt-in settings usable on native permission exception and recovers via retry initialization', async () => {
    const fixture = prepareNotificationOptIn();
    const { SettingsHarness, alert, probe, permission, syncBackground } = fixture;
    permission.mockRejectedValueOnce(new Error('native permission bridge failed'));
    const notify = jest.fn();
    const view = await renderWithQuery(<SettingsHarness notify={notify} />);
    try {
      const toggle = await view.findByTestId('notification-global-switch');
      await waitFor(() => expect(toggle.props.accessibilityState.disabled).toBe(false));
      syncBackground.mockClear();

      await fireEvent(toggle, 'valueChange', true);
      expect(alert).toHaveBeenCalledTimes(1);
      const accept = alert.mock.calls[0]?.[2]?.find(({ text }) => text === '继续')?.onPress;
      expect(accept).toBeDefined();
      await act(async () => {
        accept?.();
      });

      await waitFor(() => expect(view.getByText('系统通知权限读取失败，请重试；站内消息仍可使用。')).toBeTruthy());
      expect(view.getByText('重试通知初始化')).toBeTruthy();
      expectNoTexts(view, '系统通知权限未开启', '打开系统设置');
      expect(fixture.persisted).toMatchObject({
        globalEnabled: true,
        hasOptedIn: true,
        sources: {
          nodeseek: expect.objectContaining({ intentEnabled: true }),
          linuxdo: expect.objectContaining({ intentEnabled: true }),
          yaohuo: expect.objectContaining({ intentEnabled: true })
        }
      });
      expect(syncBackground).toHaveBeenCalled();
      for (const [registration] of syncBackground.mock.calls)
        expect(registration).toMatchObject({ permissionGranted: false, shouldRun: false });

      // Toggling off and back on must not re-open the first-time confirmation or permission prompt.
      await fireEvent(view.getByTestId('notification-global-switch'), 'valueChange', false);
      await waitFor(() => expect(view.getByTestId('notification-global-switch').props.value).toBe(false));
      await fireEvent(view.getByTestId('notification-global-switch'), 'valueChange', true);
      await waitFor(() => expect(view.getByTestId('notification-global-switch').props.value).toBe(true));
      expectCalledOnce({ alert, permission });
      expect(notify).toHaveBeenNthCalledWith(2, '系统通知权限读取失败，已保留你的设置，请重试通知初始化');
      expect(notify).not.toHaveBeenCalledWith('系统通知权限未开启，已保留你的设置');

      // Retrying initialization re-reads permission and clears the error on success.
      probe.mockResolvedValueOnce(true);
      await fireEvent.press(view.getByText('重试通知初始化'));
      await waitFor(() => expect(view.queryByText('重试通知初始化')).toBeNull());
      expect(view.queryByText('系统通知权限读取失败，请重试；站内消息仍可使用。')).toBeNull();
      await waitFor(() =>
        expect(syncBackground).toHaveBeenLastCalledWith({
          permissionGranted: true,
          eligibleSources: ['nodeseek'],
          shouldRun: true
        })
      );
    } finally {
      await view.unmount();
      fixture.restore();
    }
  });

  it.each(['global', 'source', 'system'] as const)(
    'ignores a queued %s notification settings action after a warm link and permits a fresh action',
    async (action) => {
      const defaults = defaultNotificationState();
      const before = {
        ...defaults,
        globalEnabled: true,
        hasOptedIn: true,
        androidPermissionRequestStarted: true,
        sources: { ...defaults.sources, nodeseek: { ...defaults.sources.nodeseek, intentEnabled: true } }
      };
      let persisted = before;
      const read = jest.mocked(AsyncStorage.getItem);
      const write = jest.mocked(AsyncStorage.setItem);
      read.mockClear().mockImplementation(async () => JSON.stringify(persisted));
      write.mockClear().mockImplementation(async (_key, value) => {
        persisted = JSON.parse(value);
      });
      const openSystemSettings = jest.fn(async () => undefined);
      const screen = jest.spyOn(settingsScreen, 'NotificationSettingsScreen');
      const { view, navigation, followLink } = await renderNotificationSettings(openSystemSettings);
      const perform = async (includeHiddenElements = false) => {
        if (action === 'system') {
          await fireEvent.press(view.getByRole('button', { name: '打开系统设置', includeHiddenElements }));
          return;
        }
        const testId = action === 'global' ? 'notification-global-switch' : 'notification-source-switch-nodeseek';
        await fireEvent(view.getByTestId(testId, { includeHiddenElements }), 'valueChange', false);
      };
      try {
        const toggle = await view.findByTestId('notification-global-switch');
        await waitFor(() => expect(toggle.props.accessibilityState.disabled).toBe(false));
        expect(toggle.props.value).toBe(true);
        const previous = screen.mock.calls.at(-1)![0];
        await act(async () => {
          followLink();
          await perform(true);
        });
        expect(persisted).toEqual(before);
        expectNoCalls({ write, openSystemSettings });

        await act(() => navigation.goBack());
        await act(async () => {
          if (action === 'system') previous.onOpenSystemSettings();
          else if (action === 'global') previous.onToggleGlobal(false);
          else previous.onToggleSource('nodeseek', false);
        });
        expectNoCalls({ write, openSystemSettings });
        await perform();
        if (action === 'system') {
          expect(openSystemSettings).toHaveBeenCalledTimes(1);
          expect(write).not.toHaveBeenCalled();
        } else {
          await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
          expect(persisted.globalEnabled).toBe(action !== 'global');
          expect(persisted.sources.nodeseek.intentEnabled).toBe(action !== 'source');
        }
      } finally {
        await view.unmount();
        screen.mockRestore();
        read.mockImplementation(async () => null);
        write.mockImplementation(async () => undefined);
      }
    }
  );
});

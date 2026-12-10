import { type FocusTestStackParamList, FocusTestStack, routeRuntime } from './notificationRouteFixture';
import { projectTestAccountSessions } from '../../helpers/accountSessions';
import { describe, expect, it, jest } from '@jest/globals';
import { createNavigationContainerRef, NavigationContainer, StackActions } from '@react-navigation/native';
import { Alert, Linking, Text } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  useNotificationsRuntime,
  type NotificationOperationOutcome
} from '@/features/notifications/useNotificationsRuntime';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { useAppDeepLinkNavigation } from '@/app/useAppDeepLinkNavigation';
import type { Topic } from '@/domain/forum/models';
import { notificationSources } from '@/domain/forum/sourceCatalog';
import { createSiteSessionStates } from '@/domain/session/siteSessionState';
import { NotificationSettingsRoute } from '@/features/notifications/NotificationSettingsRoute';
import {
  NotificationRouteRuntimeProvider,
  type NotificationRouteRuntimeValue
} from '@/features/notifications/NotificationRouteRuntime';
import { defaultNotificationState } from '@/platform/notifications/notificationStore';
import {
  ensureMessageNotificationChannel,
  notificationPermissionGranted,
  requestNotificationPermission,
  syncNotificationBackgroundRegistration
} from '@/platform/notifications/notificationSystem';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { act, fireEvent, render, waitFor } from '../render';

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
    const onReady = useAppDeepLinkNavigation(linking, pushTopic);
    const runtime = useNotificationsRuntime({
      appActive: true,
      contentSourcesReady: true,
      enabledNotificationSources: notificationSources,
      fetcher: async () => new Response('{}'),
      getLinuxDoUserAgent: () => 'test',
      getNodeSeekUserAgent: () => 'test',
      onSessionExpired: ignore,
      requestAccountRecheck: jest.fn(() => undefined),
      openSource: () => true,
      privateAccessAllowed: () => false,
      remoteReady: false,
      sessionEpochs: initialForumSessionEpochs,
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
      </NotificationRouteRuntimeProvider>
    );
  }
  const view = await render(<Harness />, { wrapper: QueryTestWrapper });
  const followLink = () => {
    const [[, onUrl]] = addEventListener.mock.calls;
    onUrl({ url: 'https://linux.do/t/176543' });
    expect(navigation.getCurrentRoute()?.name).toBe('Topic');
  };
  return { view, navigation, followLink };
}

describe('notification settings route', () => {
  it('claims a settings operation before two switch events can start the same change', async () => {
    const runtime = routeRuntime({} as NotificationRouteRuntimeValue['gateway']);
    runtime.state = { ...defaultNotificationState(), hasOptedIn: true };
    const pending = Promise.withResolvers<NotificationOperationOutcome>();
    runtime.setGlobalEnabled = jest.fn(() => pending.promise);
    const view = await render(
      <NotificationRouteRuntimeProvider value={runtime}>
        <NavigationContainer>
          <FocusTestStack.Navigator>
            <FocusTestStack.Screen name="NotificationSettings" component={NotificationSettingsRoute} />
          </FocusTestStack.Navigator>
        </NavigationContainer>
      </NotificationRouteRuntimeProvider>,
      { wrapper: QueryTestWrapper }
    );
    const toggle = view.getByTestId('notification-global-switch').props.onChange;
    const event = { nativeEvent: { value: true } };
    await act(async () => {
      toggle(event);
      toggle(event);
    });
    expect(runtime.setGlobalEnabled).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve({ status: 'completed', granted: true }));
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
      const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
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
          expect(write).not.toHaveBeenCalled();
          expect(permission).not.toHaveBeenCalled();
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

  it.each(['left', 'returned'] as const)(
    'does not publish permission feedback to a settings visit after it is %s',
    async (visit) => {
      const runtime = routeRuntime({} as NotificationRouteRuntimeValue['gateway']);
      runtime.state = { ...defaultNotificationState(), hasOptedIn: true };
      const pending = Promise.withResolvers<NotificationOperationOutcome>();
      runtime.setGlobalEnabled = jest.fn(() => pending.promise);
      const navigation = createNavigationContainerRef<FocusTestStackParamList>();
      const view = await render(
        <NotificationRouteRuntimeProvider value={runtime}>
          <NavigationContainer ref={navigation}>
            <FocusTestStack.Navigator initialRouteName="NotificationSettings">
              <FocusTestStack.Screen name="NotificationSettings" component={NotificationSettingsRoute} />
              <FocusTestStack.Screen name="Other">{() => <Text>其他页面</Text>}</FocusTestStack.Screen>
            </FocusTestStack.Navigator>
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>,
        { wrapper: QueryTestWrapper }
      );
      try {
        await fireEvent(view.getByTestId('notification-global-switch'), 'valueChange', true);
        expect(runtime.setGlobalEnabled).toHaveBeenCalledTimes(1);
        await act(async () => navigation.navigate('Other'));
        expect(navigation.getCurrentRoute()?.name).toBe('Other');
        if (visit === 'returned') await act(async () => navigation.goBack());
        await act(async () => pending.resolve({ status: 'completed', granted: false }));
        expect(runtime.notify).not.toHaveBeenCalled();
      } finally {
        pending.resolve({ status: 'completed', granted: false });
        await view.unmount();
      }
    }
  );

  it('keeps first opt-in settings usable on native permission exception and recovers via retry initialization', async () => {
    const initial = defaultNotificationState();
    initial.sources.nodeseek.identityKey = 'nodeseek:42';
    let persisted = initial;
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
    permission.mockReset().mockRejectedValueOnce(new Error('native permission bridge failed'));
    syncBackground.mockClear();

    const notify = jest.fn();
    const sessions = projectTestAccountSessions(
      createSiteSessionStates({
        nodeseek: {
          site: 'nodeseek',
          status: 'logged-in',
          cookieSummary: [],
          isVerifying: false,
          currentUser: { source: 'nodeseek', id: '42', username: 'alice', url: 'https://www.nodeseek.com/space/42' }
        }
      })
    );
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const navigation = createNavigationContainerRef<FocusTestStackParamList>();
    function Harness() {
      const runtime = useNotificationsRuntime({
        appActive: true,
        contentSourcesReady: true,
        enabledNotificationSources: notificationSources,
        fetcher: async () => new Response(JSON.stringify({ data: [] })),
        getLinuxDoUserAgent: () => 'test',
        getNodeSeekUserAgent: () => 'test',
        onSessionExpired: jest.fn(),
        requestAccountRecheck: jest.fn(() => undefined),
        openSource: () => true,
        privateAccessAllowed: () => true,
        remoteReady: false,
        sessionEpochs: initialForumSessionEpochs,
        sessions
      });
      return (
        <NotificationRouteRuntimeProvider value={{ ...routeRuntime(runtime.gateway), ...runtime, notify }}>
          <NavigationContainer ref={navigation}>
            <FocusTestStack.Navigator initialRouteName="NotificationSettings">
              <FocusTestStack.Screen name="NotificationSettings" component={NotificationSettingsRoute} />
            </FocusTestStack.Navigator>
          </NavigationContainer>
        </NotificationRouteRuntimeProvider>
      );
    }
    const view = await render(<Harness />, { wrapper: QueryTestWrapper });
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
      expect(view.queryByText('系统通知权限未开启')).toBeNull();
      expect(view.queryByText('打开系统设置')).toBeNull();
      expect(notify).not.toHaveBeenCalledWith('系统通知权限未开启，已保留你的设置');
      expect(persisted).toMatchObject({
        globalEnabled: true,
        hasOptedIn: true,
        sources: {
          nodeseek: expect.objectContaining({ intentEnabled: true }),
          linuxdo: expect.objectContaining({ intentEnabled: true }),
          yaohuo: expect.objectContaining({ intentEnabled: true })
        }
      });
      expect(syncBackground).toHaveBeenCalled();
      for (const call of syncBackground.mock.calls) expect(call[1]).toBe(false);

      // Toggling off and back on must not re-open the first-time confirmation or permission prompt.
      await fireEvent(view.getByTestId('notification-global-switch'), 'valueChange', false);
      await waitFor(() => expect(view.getByTestId('notification-global-switch').props.value).toBe(false));
      await fireEvent(view.getByTestId('notification-global-switch'), 'valueChange', true);
      await waitFor(() => expect(view.getByTestId('notification-global-switch').props.value).toBe(true));
      expect(alert).toHaveBeenCalledTimes(1);
      expect(permission).toHaveBeenCalledTimes(1);

      // Retrying initialization re-reads permission and clears the error on success.
      probe.mockResolvedValueOnce(true);
      await fireEvent.press(view.getByText('重试通知初始化'));
      await waitFor(() => expect(view.queryByText('重试通知初始化')).toBeNull());
      expect(view.queryByText('系统通知权限读取失败，请重试；站内消息仍可使用。')).toBeNull();
      await waitFor(() =>
        expect(syncBackground).toHaveBeenLastCalledWith(
          expect.objectContaining({ globalEnabled: true, hasOptedIn: true }),
          true,
          ['nodeseek']
        )
      );
    } finally {
      await view.unmount();
      read.mockImplementation(async () => null);
      write.mockImplementation(async () => undefined);
      probe.mockReset().mockResolvedValue(false);
      permission.mockReset().mockResolvedValue(false);
      alert.mockRestore();
    }
  });

  it.each(['granted', 'denied', 'bridge-exception'] as const)(
    'recovers Android permission on a replaced settings screen after interruption during channel creation and suppresses stale toasts (%s)',
    async (outcome) => {
      const initial = defaultNotificationState();
      initial.sources.nodeseek.identityKey = 'nodeseek:42';
      let persisted: Record<string, unknown> = initial as unknown as Record<string, unknown>;
      const read = jest.mocked(AsyncStorage.getItem);
      const write = jest.mocked(AsyncStorage.setItem);
      const channel = jest.mocked(ensureMessageNotificationChannel);
      const probe = jest.mocked(notificationPermissionGranted);
      const permission = jest.mocked(requestNotificationPermission);
      const syncBackground = jest.mocked(syncNotificationBackgroundRegistration);
      read.mockClear().mockImplementation(async () => JSON.stringify(persisted));
      write.mockClear().mockImplementation(async (_key, value) => {
        persisted = JSON.parse(value);
      });
      probe.mockReset().mockResolvedValue(false);
      channel.mockReset();
      permission.mockReset();
      syncBackground.mockClear();

      const oldChannelPending = Promise.withResolvers<void>();
      channel.mockReturnValueOnce(oldChannelPending.promise).mockResolvedValue(undefined);
      if (outcome === 'granted') permission.mockResolvedValueOnce(true);
      else if (outcome === 'denied') permission.mockResolvedValueOnce(false);
      else permission.mockRejectedValueOnce(new Error('native permission bridge failed'));

      const oldNotify = jest.fn();
      const newNotify = jest.fn();
      const sessions = projectTestAccountSessions(
        createSiteSessionStates({
          nodeseek: {
            site: 'nodeseek',
            status: 'logged-in',
            cookieSummary: [],
            isVerifying: false,
            currentUser: { source: 'nodeseek', id: '42', username: 'alice', url: 'https://www.nodeseek.com/space/42' }
          }
        })
      );
      const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
      function SettingsHarness({ notify }: { notify: jest.Mock }) {
        const runtime = useNotificationsRuntime({
          appActive: true,
          contentSourcesReady: true,
          enabledNotificationSources: notificationSources,
          fetcher: async () => new Response(JSON.stringify({ data: [] })),
          getLinuxDoUserAgent: () => 'test',
          getNodeSeekUserAgent: () => 'test',
          onSessionExpired: jest.fn(),
          requestAccountRecheck: jest.fn(() => undefined),
          openSource: () => true,
          privateAccessAllowed: () => true,
          remoteReady: false,
          sessionEpochs: initialForumSessionEpochs,
          sessions
        });
        return (
          <NotificationRouteRuntimeProvider value={{ ...routeRuntime(runtime.gateway), ...runtime, notify }}>
            <NavigationContainer>
              <FocusTestStack.Navigator initialRouteName="NotificationSettings">
                <FocusTestStack.Screen name="NotificationSettings" component={NotificationSettingsRoute} />
              </FocusTestStack.Navigator>
            </NavigationContainer>
          </NotificationRouteRuntimeProvider>
        );
      }

      const oldView = await render(<SettingsHarness notify={oldNotify} />, { wrapper: QueryTestWrapper });
      let newView: Awaited<ReturnType<typeof render>> | undefined;
      try {
        const oldToggle = await oldView.findByTestId('notification-global-switch');
        await waitFor(() => expect(oldToggle.props.accessibilityState.disabled).toBe(false));

        // First regress cancel confirmation: canceling alert persists nothing and calls no OS/channel APIs.
        await fireEvent(oldToggle, 'valueChange', true);
        expect(alert).toHaveBeenCalledTimes(1);
        const cancel = alert.mock.calls[0]?.[2]?.find(({ text }) => text === '取消')?.onPress;
        await act(async () => cancel?.());
        expect(write).not.toHaveBeenCalled();
        expect(channel).not.toHaveBeenCalled();
        expect(permission).not.toHaveBeenCalled();
        expect(oldNotify).not.toHaveBeenCalled();

        // Confirm opt-in; pause during channel creation BEFORE OS permission API is called.
        await fireEvent(oldToggle, 'valueChange', true);
        expect(alert).toHaveBeenCalledTimes(2);
        const accept = alert.mock.calls[1]?.[2]?.find(({ text }) => text === '继续')?.onPress;
        await act(async () => accept?.());
        await waitFor(() => expect(channel).toHaveBeenCalledTimes(1));
        expect(permission).not.toHaveBeenCalled();
        expect(persisted).toMatchObject({
          globalEnabled: true,
          hasOptedIn: true,
          androidPermissionRequestStarted: false
        });

        // Replace runtime + settings screen BEFORE OS call is issued.
        newView = await render(<SettingsHarness notify={newNotify} />, { wrapper: QueryTestWrapper });
        expect(await newView.findByText('继续申请权限')).toBeTruthy();
        expect(newView.queryByText('打开系统设置')).toBeNull();

        // Late channel completion on stale old runtime must not issue OS call, toast, or register background.
        const syncBeforeStaleChannel = syncBackground.mock.calls.length;
        await act(async () => {
          oldChannelPending.resolve();
          await Promise.resolve();
        });
        expect(permission).not.toHaveBeenCalled();
        expect(oldNotify).not.toHaveBeenCalled();
        expect(syncBackground.mock.calls).toHaveLength(syncBeforeStaleChannel);
        expect(persisted.androidPermissionRequestStarted).toBe(false);

        // User taps "继续申请权限" on the active replacement screen -> exactly 1 OS permission request.
        await fireEvent.press(newView.getByText('继续申请权限'));
        await waitFor(() => expect(permission).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(persisted.androidPermissionRequestStarted).toBe(true));

        if (outcome === 'granted') {
          await waitFor(() => expect(newView!.queryByText('继续申请权限')).toBeNull());
          expect(newView.queryByText('打开系统设置')).toBeNull();
          expect(newNotify).not.toHaveBeenCalled();
          await waitFor(() =>
            expect(syncBackground).toHaveBeenLastCalledWith(
              expect.objectContaining({
                globalEnabled: true,
                hasOptedIn: true,
                androidPermissionRequestStarted: true
              }),
              true,
              ['nodeseek']
            )
          );
        } else if (outcome === 'denied') {
          await waitFor(() => expect(newView!.getByText('打开系统设置')).toBeTruthy());
          expect(newView.queryByText('继续申请权限')).toBeNull();
          expect(newNotify).toHaveBeenCalledWith('系统通知权限未开启，已保留你的设置');
          expect(syncBackground).toHaveBeenLastCalledWith(
            expect.objectContaining({ globalEnabled: true, androidPermissionRequestStarted: true }),
            false,
            ['nodeseek']
          );
        } else {
          await waitFor(() => expect(newView!.getByText('重试通知初始化')).toBeTruthy());
          expect(newView.queryByText('继续申请权限')).toBeNull();
          expect(newView.queryByText('打开系统设置')).toBeNull();
          expect(newNotify).toHaveBeenCalledWith('系统通知权限读取失败，已保留你的设置，请重试通知初始化');
          expect(syncBackground).toHaveBeenLastCalledWith(
            expect.objectContaining({ globalEnabled: true, androidPermissionRequestStarted: true }),
            false,
            ['nodeseek']
          );
        }
        expect(oldNotify).not.toHaveBeenCalled();

        // Regress disabling notifications on active screen: persists globalEnabled=false and preserves started flag.
        const notifyCallsBeforeDisable = newNotify.mock.calls.length;
        await fireEvent(newView.getByTestId('notification-global-switch'), 'valueChange', false);
        await waitFor(() => expect(persisted.globalEnabled).toBe(false));
        expect(persisted).toMatchObject({
          globalEnabled: false,
          hasOptedIn: true,
          androidPermissionRequestStarted: true
        });
        expect(newNotify).toHaveBeenCalledTimes(notifyCallsBeforeDisable);
        expect(permission).toHaveBeenCalledTimes(1);
      } finally {
        oldChannelPending.resolve();
        await newView?.unmount();
        await oldView.unmount();
        read.mockImplementation(async () => null);
        write.mockImplementation(async () => undefined);
        channel.mockReset().mockResolvedValue(undefined);
        probe.mockReset().mockResolvedValue(false);
        permission.mockReset().mockResolvedValue(false);
        alert.mockRestore();
      }
    }
  );

  it.each(['denied', 'bridge-exception'] as const)(
    'suppresses stale screen toasts and keeps process-wide OS permission requests at 1 when replaced after OS call (%s)',
    async (lateOutcome) => {
      const initial = defaultNotificationState();
      initial.sources.nodeseek.identityKey = 'nodeseek:42';
      let persisted: Record<string, unknown> = initial as unknown as Record<string, unknown>;
      const read = jest.mocked(AsyncStorage.getItem);
      const write = jest.mocked(AsyncStorage.setItem);
      const channel = jest.mocked(ensureMessageNotificationChannel);
      const probe = jest.mocked(notificationPermissionGranted);
      const permission = jest.mocked(requestNotificationPermission);
      const syncBackground = jest.mocked(syncNotificationBackgroundRegistration);
      read.mockClear().mockImplementation(async () => JSON.stringify(persisted));
      write.mockClear().mockImplementation(async (_key, value) => {
        persisted = JSON.parse(value);
      });
      channel.mockReset().mockResolvedValue(undefined);
      probe.mockReset().mockResolvedValue(false);
      permission.mockReset();
      syncBackground.mockClear();

      const osPending = Promise.withResolvers<boolean>();
      permission.mockReturnValueOnce(osPending.promise);

      const oldNotify = jest.fn();
      const newNotify = jest.fn();
      const sessions = projectTestAccountSessions(
        createSiteSessionStates({
          nodeseek: {
            site: 'nodeseek',
            status: 'logged-in',
            cookieSummary: [],
            isVerifying: false,
            currentUser: { source: 'nodeseek', id: '42', username: 'alice', url: 'https://www.nodeseek.com/space/42' }
          }
        })
      );
      const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
      function SettingsHarness({ notify }: { notify: jest.Mock }) {
        const runtime = useNotificationsRuntime({
          appActive: true,
          contentSourcesReady: true,
          enabledNotificationSources: notificationSources,
          fetcher: async () => new Response(JSON.stringify({ data: [] })),
          getLinuxDoUserAgent: () => 'test',
          getNodeSeekUserAgent: () => 'test',
          onSessionExpired: jest.fn(),
          requestAccountRecheck: jest.fn(() => undefined),
          openSource: () => true,
          privateAccessAllowed: () => true,
          remoteReady: false,
          sessionEpochs: initialForumSessionEpochs,
          sessions
        });
        return (
          <NotificationRouteRuntimeProvider value={{ ...routeRuntime(runtime.gateway), ...runtime, notify }}>
            <NavigationContainer>
              <FocusTestStack.Navigator initialRouteName="NotificationSettings">
                <FocusTestStack.Screen name="NotificationSettings" component={NotificationSettingsRoute} />
              </FocusTestStack.Navigator>
            </NavigationContainer>
          </NotificationRouteRuntimeProvider>
        );
      }

      const oldView = await render(<SettingsHarness notify={oldNotify} />, { wrapper: QueryTestWrapper });
      let newView: Awaited<ReturnType<typeof render>> | undefined;
      try {
        const oldToggle = await oldView.findByTestId('notification-global-switch');
        await waitFor(() => expect(oldToggle.props.accessibilityState.disabled).toBe(false));
        await fireEvent(oldToggle, 'valueChange', true);
        const accept = alert.mock.calls[0]?.[2]?.find(({ text }) => text === '继续')?.onPress;
        await act(async () => accept?.());
        await waitFor(() => expect(permission).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(persisted.androidPermissionRequestStarted).toBe(true));

        // Replace runtime + screen AFTER OS permission call was issued.
        newView = await render(<SettingsHarness notify={newNotify} />, { wrapper: QueryTestWrapper });
        expect(await newView.findByText('打开系统设置')).toBeTruthy();
        expect(newView.queryByText('继续申请权限')).toBeNull();

        const syncCallsBeforeLateSettlement = syncBackground.mock.calls.length;
        await act(async () => {
          if (lateOutcome === 'denied') osPending.resolve(false);
          else osPending.reject(new Error('late bridge exception'));
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        });

        expect(permission).toHaveBeenCalledTimes(1);
        expect(oldNotify).not.toHaveBeenCalled();
        expect(newNotify).not.toHaveBeenCalled();
        expect(syncBackground.mock.calls).toHaveLength(syncCallsBeforeLateSettlement);
        expect(persisted).toMatchObject({
          globalEnabled: true,
          hasOptedIn: true,
          androidPermissionRequestStarted: true
        });
      } finally {
        osPending.resolve(false);
        await newView?.unmount();
        await oldView.unmount();
        read.mockImplementation(async () => null);
        write.mockImplementation(async () => undefined);
        channel.mockReset().mockResolvedValue(undefined);
        probe.mockReset().mockResolvedValue(false);
        permission.mockReset().mockResolvedValue(false);
        alert.mockRestore();
      }
    }
  );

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
        await act(async () => {
          followLink();
          await perform(true);
        });
        expect(persisted).toEqual(before);
        expect(write).not.toHaveBeenCalled();
        expect(openSystemSettings).not.toHaveBeenCalled();

        await act(() => navigation.goBack());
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
        read.mockImplementation(async () => null);
        write.mockImplementation(async () => undefined);
      }
    }
  );
});

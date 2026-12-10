import { captureDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import { getPermissionsAsync, requestPermissionsAsync } from 'expo-notifications';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  registered: false,
  dismiss: vi.fn(async () => undefined),
  handler: vi.fn(),
  nativeDismiss: vi.fn(async (_identifier: string) => undefined),
  nativePresent: vi.fn(async (identifier: string) => identifier),
  getChannel: vi.fn<() => Promise<{ importance: number } | null>>(async () => null),
  register: vi.fn(async () => undefined),
  schedule: vi.fn(async ({ identifier }: { identifier: string }) => identifier),
  setChannel: vi.fn(async () => undefined),
  unregister: vi.fn(async () => undefined)
}));

vi.mock('react-native', () => ({
  Linking: { openSettings: vi.fn(async () => undefined) },
  NativeModules: {
    NotificationDigestModule: {
      dismiss: mocks.nativeDismiss,
      present: mocks.nativePresent
    }
  },
  Platform: { OS: 'android' }
}));
vi.mock('expo-background-task', () => ({
  registerTaskAsync: mocks.register,
  unregisterTaskAsync: mocks.unregister
}));
vi.mock('expo-task-manager', () => ({
  isTaskRegisteredAsync: vi.fn(async () => mocks.registered)
}));
vi.mock('expo-notifications', () => ({
  AndroidImportance: { DEFAULT: 5, NONE: 2 },
  AndroidNotificationVisibility: { PRIVATE: 'private' },
  dismissNotificationAsync: mocks.dismiss,
  getPermissionsAsync: vi.fn(async () => ({ granted: false })),
  getNotificationChannelAsync: mocks.getChannel,
  requestPermissionsAsync: vi.fn(async () => ({ granted: false })),
  scheduleNotificationAsync: mocks.schedule,
  setNotificationHandler: mocks.handler,
  setNotificationChannelAsync: mocks.setChannel
}));

import { defaultNotificationState } from './notificationStore';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import {
  dismissSourceNotification,
  dismissSourceNotificationExact,
  ensureMessageNotificationChannel,
  installMessageNotificationHandler,
  notificationPermissionGranted,
  requestNotificationPermission,
  presentSourceNotification,
  reconcileSourceNotificationSlots,
  syncNotificationBackgroundRegistration
} from './notificationSystem';

beforeEach(() => {
  mocks.registered = false;
  vi.clearAllMocks();
});

describe('Android notification system', () => {
  it('reads permission silently and prepares the channel before requesting permission', async () => {
    await expect(notificationPermissionGranted()).resolves.toBe(false);
    expect(getPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(requestPermissionsAsync).not.toHaveBeenCalled();
    expect(mocks.setChannel).not.toHaveBeenCalled();

    await expect(requestNotificationPermission()).resolves.toBe(false);
    expect(mocks.setChannel).toHaveBeenCalledBefore(vi.mocked(requestPermissionsAsync));
  });

  it('shares a single in-flight OS permission request across concurrent callers and resets after settlement', async () => {
    const firstPending = Promise.withResolvers<{ granted: boolean }>();
    vi.mocked(requestPermissionsAsync).mockReturnValueOnce(firstPending.promise as never);

    const callerA = requestNotificationPermission();
    const callerB = requestNotificationPermission();
    await vi.waitFor(() => expect(requestPermissionsAsync).toHaveBeenCalledTimes(1));
    expect(requestPermissionsAsync).toHaveBeenCalledTimes(1);

    firstPending.resolve({ granted: true });
    await expect(Promise.all([callerA, callerB])).resolves.toEqual([true, true]);
    expect(requestPermissionsAsync).toHaveBeenCalledTimes(1);

    // After settlement, a subsequent failure is also shared single-flight and resets cleanly.
    const secondPending = Promise.withResolvers<{ granted: boolean }>();
    vi.mocked(requestPermissionsAsync).mockReturnValueOnce(secondPending.promise as never);
    const callerC = requestNotificationPermission();
    const callerD = requestNotificationPermission();
    await vi.waitFor(() => expect(requestPermissionsAsync).toHaveBeenCalledTimes(2));

    const bridgeError = new Error('permission bridge failed');
    secondPending.reject(bridgeError);
    await expect(callerC).rejects.toBe(bridgeError);
    await expect(callerD).rejects.toBe(bridgeError);
    expect(requestPermissionsAsync).toHaveBeenCalledTimes(2);
  });
  it('requires the Android message channel for both silent and requested permission', async () => {
    const allowed = { granted: true, status: 'granted' } as Awaited<ReturnType<typeof getPermissionsAsync>>;
    vi.mocked(getPermissionsAsync).mockResolvedValueOnce(allowed).mockResolvedValueOnce(allowed);
    vi.mocked(requestPermissionsAsync).mockResolvedValueOnce(allowed);
    mocks.getChannel.mockResolvedValueOnce({ importance: 2 }).mockResolvedValueOnce({ importance: 2 });
    await expect(notificationPermissionGranted()).resolves.toBe(false);
    await expect(requestNotificationPermission()).resolves.toBe(false);
    expect(mocks.getChannel).toHaveBeenCalledWith('message-notifications');
    await expect(notificationPermissionGranted()).resolves.toBe(true);
  });
  it('records a failed registration and a later successful registration without exposing the failure text', async () => {
    const state = defaultNotificationState();
    state.globalEnabled = true;
    state.sources.nodeseek = { ...state.sources.nodeseek, intentEnabled: true, identityKey: 'nodeseek:PRIVATE_USER' };
    mocks.register.mockRejectedValueOnce(new Error('PRIVATE_REGISTRATION'));
    const events = captureDiagnosticEvents();
    try {
      await expect(syncNotificationBackgroundRegistration(state, true, ['nodeseek'])).rejects.toThrow(
        'PRIVATE_REGISTRATION'
      );
      await syncNotificationBackgroundRegistration(state, true, ['nodeseek']);
    } finally {
      setDiagnosticWriter(null);
    }
    expect(events).toContainEqual(
      expect.objectContaining({ operation: 'notification-registration', phase: 'finish', outcome: 'failure' })
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        operation: 'notification-registration',
        phase: 'finish',
        outcome: 'success',
        state: 'register'
      })
    );
    expect(JSON.stringify(events)).not.toContain('PRIVATE_');
  });
  it('registers only with permission, user intent, and a bound account identity', async () => {
    const state = defaultNotificationState();
    state.globalEnabled = true;
    state.sources.nodeseek = {
      ...state.sources.nodeseek,
      intentEnabled: true,
      identityKey: 'nodeseek:7'
    };

    await expect(syncNotificationBackgroundRegistration(state, true, ['nodeseek'])).resolves.toBe(true);
    expect(mocks.register).toHaveBeenCalledWith('wz-message-notifications', { minimumInterval: 15 });

    mocks.registered = true;
    await expect(syncNotificationBackgroundRegistration(state, false, ['nodeseek'])).resolves.toBe(false);
    expect(mocks.unregister).toHaveBeenCalledWith('wz-message-notifications');
  });

  it('leaves background registration at the latest requested intent', async () => {
    const enabled = defaultNotificationState();
    enabled.globalEnabled = true;
    enabled.sources.nodeseek = {
      ...enabled.sources.nodeseek,
      intentEnabled: true,
      identityKey: 'nodeseek:7'
    };
    const disabled = { ...enabled, globalEnabled: false };
    let releaseRegistration!: () => void;
    const registrationBlocked = new Promise<void>((resolve) => {
      releaseRegistration = resolve;
    });
    let registrationStarted!: () => void;
    const registrationDidStart = new Promise<void>((resolve) => {
      registrationStarted = resolve;
    });
    mocks.register.mockImplementationOnce(async () => {
      registrationStarted();
      await registrationBlocked;
      mocks.registered = true;
    });
    mocks.unregister.mockImplementationOnce(async () => {
      mocks.registered = false;
    });

    const enableOperation = syncNotificationBackgroundRegistration(enabled, true, ['nodeseek']);
    await registrationDidStart;
    const disableOperation = syncNotificationBackgroundRegistration(disabled, true, ['nodeseek']);
    releaseRegistration();
    await Promise.all([enableOperation, disableOperation]);

    expect(mocks.registered).toBe(false);
    expect(mocks.unregister).toHaveBeenCalledWith('wz-message-notifications');

    mocks.registered = true;
    let releaseUnregistration!: () => void;
    const unregistrationBlocked = new Promise<void>((resolve) => {
      releaseUnregistration = resolve;
    });
    let unregistrationStarted!: () => void;
    const unregistrationDidStart = new Promise<void>((resolve) => {
      unregistrationStarted = resolve;
    });
    mocks.unregister.mockImplementationOnce(async () => {
      unregistrationStarted();
      await unregistrationBlocked;
      mocks.registered = false;
    });
    mocks.register.mockImplementationOnce(async () => {
      mocks.registered = true;
    });

    const disableAgain = syncNotificationBackgroundRegistration(disabled, true, ['nodeseek']);
    await unregistrationDidStart;
    const enableAgain = syncNotificationBackgroundRegistration(enabled, true, ['nodeseek']);
    releaseUnregistration();
    await Promise.all([disableAgain, enableAgain]);

    expect(mocks.registered).toBe(true);
    expect(mocks.register).toHaveBeenCalledTimes(2);
  });

  it.each(['fulfilled', 'rejected'] as const)(
    'keeps captured registration intent and observer order during diagnostic reentry after %s',
    async (outcome) => {
      const enabled = defaultNotificationState();
      enabled.globalEnabled = true;
      enabled.sources.nodeseek = { ...enabled.sources.nodeseek, intentEnabled: true, identityKey: 'nodeseek:7' };
      const disabled = { ...enabled, globalEnabled: false };
      const failure = new Error('registration failed after applying');
      const events: string[] = [];
      let intents = 0;
      let finishes = 0;
      let nested: ReturnType<typeof syncNotificationBackgroundRegistration> | undefined;
      mocks.register.mockImplementationOnce(async () => {
        events.push('register');
        mocks.registered = true;
        if (outcome === 'rejected') throw failure;
      });
      mocks.unregister.mockImplementationOnce(async () => {
        events.push('unregister');
        mocks.registered = false;
      });
      setDiagnosticWriter((event) => {
        if (event.operation !== 'notification-registration') return;
        if (event.phase === 'intent') {
          events.push(`intent:${++intents}`);
          if (intents === 1) {
            nested = syncNotificationBackgroundRegistration(disabled, true, ['nodeseek']);
            disabled.globalEnabled = true;
          }
        } else if (event.phase === 'finish') {
          events.push(`finish:${++finishes}`);
        }
      });
      const observe = (result: boolean | Error) => {
        events.push('observer');
        queueMicrotask(() => events.push('observer:microtask'));
        return result;
      };

      try {
        const outer = syncNotificationBackgroundRegistration(enabled, true, ['nodeseek']);
        expect(await outer.then(observe, observe)).toBe(outcome === 'fulfilled' ? true : failure);
        expect(await nested).toBe(false);
      } finally {
        setDiagnosticWriter(null);
      }

      expect(events).toEqual([
        'intent:1',
        'register',
        'finish:1',
        'observer',
        'intent:2',
        'observer:microtask',
        'unregister',
        'finish:2'
      ]);
      expect(mocks.registered).toBe(false);
    }
  );

  it('does not register when the only intended source is not currently eligible', async () => {
    const state = defaultNotificationState();
    state.globalEnabled = true;
    state.sources.linuxdo = {
      ...state.sources.linuxdo,
      intentEnabled: true,
      identityKey: 'linuxdo:7'
    };

    await expect(syncNotificationBackgroundRegistration(state, true, [])).resolves.toBe(false);
    expect(mocks.register).not.toHaveBeenCalled();
  });

  it('presents local message notifications while the app is foregrounded', async () => {
    installMessageNotificationHandler();
    const handler = mocks.handler.mock.calls[0]?.[0] as {
      handleNotification(): Promise<Record<string, boolean>>;
    };

    await expect(handler.handleNotification()).resolves.toEqual({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false
    });
  });

  it('presents a staged digest without dismissing the current digest', async () => {
    const identityIdentifier = 'wz-message-nodeseek-nodeseek%3A7';
    await ensureMessageNotificationChannel();
    await presentSourceNotification(
      'nodeseek',
      { title: 'NodeSeek', body: '张三回复了你的主题', data: { source: 'nodeseek' } },
      `${identityIdentifier}-a`,
      async () => undefined
    );

    expect(mocks.setChannel).toHaveBeenCalledWith(
      'message-notifications',
      expect.objectContaining({ lockscreenVisibility: 'private', lightColor: '#1677FF' })
    );
    expect(mocks.dismiss).not.toHaveBeenCalled();
    expect(mocks.nativePresent).toHaveBeenCalledWith(
      `${identityIdentifier}-a`,
      'NodeSeek',
      '张三回复了你的主题',
      'nodeseek'
    );
    expect(mocks.schedule).not.toHaveBeenCalled();

    await dismissSourceNotification('nodeseek', undefined, 'nodeseek:7');
    expect(mocks.nativeDismiss.mock.calls.map(([identifier]) => identifier)).toEqual([
      identityIdentifier,
      `${identityIdentifier}-a`,
      `${identityIdentifier}-b`,
      'wz-message-nodeseek'
    ]);
    expect(mocks.dismiss).not.toHaveBeenCalled();
  });

  it.each(['synchronously', 'asynchronously'] as const)(
    'surfaces a %s failed Android dismissal after attempting every slot and allows a retry',
    async (failure) => {
      const rejection = new Error('无法撤销消息通知');
      if (failure === 'synchronously') {
        mocks.nativeDismiss.mockImplementationOnce(() => {
          throw rejection;
        });
      } else {
        mocks.nativeDismiss.mockRejectedValueOnce(rejection);
      }
      const args = ['nodeseek', 'wz-message-nodeseek-nodeseek%3A7-a', 'nodeseek:7'] as const;

      await expect(dismissSourceNotification(...args)).rejects.toMatchObject({ errors: [rejection] });
      expect(mocks.nativeDismiss).toHaveBeenCalledTimes(4);
      await expect(dismissSourceNotification(...args)).resolves.toBeUndefined();
      expect(mocks.nativeDismiss.mock.calls.slice(4)).toEqual(mocks.nativeDismiss.mock.calls.slice(0, 4));
    }
  );

  it('resolves presentation only after native notify acknowledges the exact identifier', async () => {
    const nativeAcknowledgement = Promise.withResolvers<string>();
    mocks.nativePresent.mockReturnValueOnce(nativeAcknowledgement.promise);
    let settled = false;

    const presentation = presentSourceNotification(
      'nodeseek',
      { title: 'NodeSeek', body: '张三回复了你的主题', data: { source: 'nodeseek' } },
      'wz-message-nodeseek-nodeseek%3A7-a',
      async () => undefined
    ).finally(() => {
      settled = true;
    });

    await vi.waitFor(() => expect(mocks.setChannel).toHaveBeenCalled());
    await Promise.resolve();
    expect(settled).toBe(false);

    nativeAcknowledgement.resolve('wz-message-nodeseek-nodeseek%3A7-a');
    await expect(presentation).resolves.toBe('wz-message-nodeseek-nodeseek%3A7-a');
  });

  it('dismisses only the exact transactional identifier and surfaces native failure', async () => {
    const exactIdentifier = 'wz-message-nodeseek-nodeseek%3A7-a';

    await dismissSourceNotificationExact(exactIdentifier);

    expect(mocks.nativeDismiss).toHaveBeenCalledWith(exactIdentifier);
    expect(mocks.nativeDismiss).not.toHaveBeenCalledWith('wz-message-nodeseek');
    expect(mocks.dismiss).not.toHaveBeenCalled();

    mocks.nativeDismiss.mockRejectedValueOnce(new Error('cancel failed'));
    await expect(dismissSourceNotificationExact(exactIdentifier)).rejects.toThrow('cancel failed');
  });

  it('reconciles known crash slots against the Store current identifier', async () => {
    const currentIdentifier = 'wz-message-nodeseek-nodeseek%3A7-a';

    await reconcileSourceNotificationSlots('nodeseek', 'nodeseek:7', currentIdentifier);

    expect(mocks.nativeDismiss.mock.calls.map(([identifier]) => identifier)).toEqual([
      'wz-message-nodeseek-nodeseek%3A7',
      'wz-message-nodeseek-nodeseek%3A7-b',
      'wz-message-nodeseek'
    ]);
    expect(mocks.nativeDismiss).not.toHaveBeenCalledWith(currentIdentifier);
  });
});

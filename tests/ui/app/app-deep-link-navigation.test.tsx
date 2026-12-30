import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { actResolveAndWait } from '../../helpers/actAndWait';
import { Linking } from 'react-native';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
afterEach(() => setDiagnosticWriter(null));

const mockPushTopicRoute = jest.fn<typeof import('@/app/appNavigation').pushTopicRoute>(() => true);
const mockAddEventListener =
  jest.fn<(type: 'url', listener: (event: { url: string }) => void) => { remove: () => void }>();
const mockGetInitialURL = jest.fn<() => Promise<string | null>>();
import { useAppDeepLinkNavigation } from '@/app/useAppDeepLinkNavigation';

function renderMockNavigation() {
  const linking = {
    addEventListener: mockAddEventListener,
    getInitialURL: mockGetInitialURL
  } as unknown as Pick<typeof Linking, 'addEventListener' | 'getInitialURL'>;
  return renderHook(() =>
    useAppDeepLinkNavigation(linking, mockPushTopicRoute, {
      onDiscourseAuthRedirect: () => undefined,
      onInitialUrlRead: () => undefined
    })
  );
}

function captureUrlEvents() {
  const events: { onUrl?: (event: { url: string }) => void } = {};
  mockAddEventListener.mockImplementation((_type, listener) => {
    events.onUrl = listener;
    return { remove: jest.fn() };
  });
  return events;
}

function internalTopicLink(topicUrl: string) {
  return `exp+wz-android://open-topic?url=${encodeURIComponent(topicUrl)}`;
}

describe('app deep-link navigation', () => {
  it('separates the app topic scheme from the Discourse callback on cold and warm launches', async () => {
    const events = captureUrlEvents();
    const auth = jest.fn();
    const ready = jest.fn();
    mockGetInitialURL.mockResolvedValue('exp+wz-android://auth_redirect');
    const hook = await renderHook(() =>
      useAppDeepLinkNavigation(
        { addEventListener: mockAddEventListener, getInitialURL: mockGetInitialURL } as unknown as Pick<
          typeof Linking,
          'addEventListener' | 'getInitialURL'
        >,
        mockPushTopicRoute,
        {
          onDiscourseAuthRedirect: auth,
          onInitialUrlRead: ready
        }
      )
    );
    try {
      await waitFor(() => expect(ready).toHaveBeenCalledWith(false));
      events.onUrl?.({ url: 'discourse://open-topic?url=https%3A%2F%2Flinux.do%2Ft%2F123' });
      events.onUrl?.({ url: 'exp+wz-android://auth_redirect' });
      expect(auth).not.toHaveBeenCalled();
      expect(mockPushTopicRoute).not.toHaveBeenCalled();
      events.onUrl?.({ url: 'discourse://auth_redirect' });
      expect(auth).toHaveBeenCalledTimes(1);
      events.onUrl?.({ url: internalTopicLink('https://linux.do/t/some-topic/123') });
      expect(mockPushTopicRoute).toHaveBeenCalledTimes(1);
    } finally {
      await hook.unmount();
    }
  });

  it('records an initial URL failure without the rejected URL or message', async () => {
    const recordedEvents = captureDiagnosticEvents();
    mockGetInitialURL.mockRejectedValue(new Error('https://secret.invalid/private'));
    mockAddEventListener.mockReturnValue({ remove: jest.fn() });
    const hook = await renderMockNavigation();
    await waitFor(() =>
      expect(recordedEvents).toContainEqual(
        expect.objectContaining({ operation: 'deep-link', outcome: 'failure', phase: 'finish' })
      )
    );
    expect(JSON.stringify(recordedEvents)).not.toContain('secret.invalid');
    await act(async () => hook.unmount());
  });
  beforeEach(() => {
    mockAddEventListener.mockReset();
    mockGetInitialURL.mockReset();
    mockPushTopicRoute.mockReset();
  });

  it('ignores events from a retired subscription without disturbing the current destination', async () => {
    const initial = Promise.withResolvers<string | null>();
    const subscription = Linking.addEventListener('url', () => {});
    const addEventListener = jest.fn<typeof Linking.addEventListener>(() => subscription);
    const onDiscourseAuthRedirect = jest.fn();
    const hook = await renderHook(
      (linking: Pick<typeof Linking, 'addEventListener' | 'getInitialURL'>) =>
        useAppDeepLinkNavigation(linking, mockPushTopicRoute, {
          onDiscourseAuthRedirect,
          onInitialUrlRead: () => undefined
        }),
      { initialProps: { addEventListener, getInitialURL: () => initial.promise } }
    );
    try {
      const retired = addEventListener.mock.calls[0]![1];
      mockPushTopicRoute.mockReturnValue(false);
      await hook.rerender({ addEventListener, getInitialURL: async () => 'https://linux.do/t/new/222/9' });
      await waitFor(() => expect(mockPushTopicRoute).toHaveBeenCalledTimes(1));
      mockPushTopicRoute.mockReturnValue(true);
      await act(async () => {
        retired({ url: 'https://linux.do/t/old/111/3' });
        retired({ url: 'discourse://auth_redirect?from=retired' });
        initial.resolve('https://linux.do/t/first/333/3');
        hook.result.current();
      });
      expect(onDiscourseAuthRedirect).not.toHaveBeenCalled();
      expect(mockPushTopicRoute.mock.calls.map(([destination]) => destination.topic.id)).toEqual(['222', '222']);
    } finally {
      initial.resolve(null);
      await hook.unmount();
      subscription.remove();
    }
  });

  it.each(['auth', 'topic', 'empty', 'failure'] as const)(
    'keeps a warm login redirect in charge of startup when the initial URL returns %s',
    async (result) => {
      const initial = Promise.withResolvers<string | null>();
      const subscription = Linking.addEventListener('url', () => {});
      const addEventListener = jest.fn<typeof Linking.addEventListener>(() => subscription);
      const linking = { addEventListener, getInitialURL: () => initial.promise };
      const onDiscourseAuthRedirect = jest.fn();
      const onInitialAuthDeepLinkSettled = jest.fn();
      mockPushTopicRoute.mockReturnValue(true);
      const hook = await renderHook(() =>
        useAppDeepLinkNavigation(linking, mockPushTopicRoute, {
          onDiscourseAuthRedirect,
          onInitialUrlRead: onInitialAuthDeepLinkSettled
        })
      );
      try {
        await act(async () => {
          addEventListener.mock.calls[0]![1]({ url: 'discourse://auth_redirect?from=warm' });
          if (result === 'failure') initial.reject(new Error('initial URL unavailable'));
          else if (result === 'auth') initial.resolve('discourse://auth_redirect?from=cold');
          else initial.resolve(result === 'topic' ? 'https://linux.do/t/new/222/9' : null);
        });
        expect(onDiscourseAuthRedirect.mock.calls).toEqual([[expect.objectContaining({ origin: 'warm' })]]);
        expect(onInitialAuthDeepLinkSettled.mock.calls).toEqual([[true]]);
        expect(mockPushTopicRoute).toHaveBeenCalledTimes(result === 'topic' ? 1 : 0);
      } finally {
        initial.resolve(null);
        await hook.unmount();
        subscription.remove();
      }
    }
  );

  it('delivers a queued topic once through the latest navigation callback', async () => {
    const linking = {
      addEventListener: Linking.addEventListener.bind(Linking),
      getInitialURL: jest.fn(async () => 'https://linux.do/t/new/222/9')
    };
    mockPushTopicRoute.mockReturnValue(false);
    const hook = await renderHook(
      (push: typeof mockPushTopicRoute) =>
        useAppDeepLinkNavigation(linking, push, {
          onDiscourseAuthRedirect: () => undefined,
          onInitialUrlRead: () => undefined
        }),
      {
        initialProps: mockPushTopicRoute
      }
    );
    await waitFor(() => expect(mockPushTopicRoute).toHaveBeenCalledTimes(1));
    const push = jest.fn<typeof import('@/app/appNavigation').pushTopicRoute>(() => true);
    await hook.rerender(push);
    expect(linking.getInitialURL).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
    await act(async () => {
      hook.result.current();
      hook.result.current();
    });
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0]?.[0].topic.id).toBe('222');
  });

  it('keeps a newer queued destination when a previous navigation returns late', async () => {
    const subscription = Linking.addEventListener('url', () => {});
    const addEventListener = jest.fn<typeof Linking.addEventListener>(() => subscription);
    const linking = { addEventListener, getInitialURL: async () => null };
    const hook = await renderHook(() =>
      useAppDeepLinkNavigation(linking, mockPushTopicRoute, {
        onDiscourseAuthRedirect: () => undefined,
        onInitialUrlRead: () => undefined
      })
    );
    try {
      const onUrl = addEventListener.mock.calls[0]![1];
      mockPushTopicRoute
        .mockImplementationOnce(() => {
          onUrl({ url: 'https://linux.do/t/new/222/9' });
          return false;
        })
        .mockReturnValueOnce(false)
        .mockReturnValue(true);
      await act(async () => {
        onUrl({ url: 'https://linux.do/t/old/111/3' });
        hook.result.current();
      });
      expect(mockPushTopicRoute.mock.calls.map(([destination]) => destination.topic.id)).toEqual(['111', '222', '222']);
    } finally {
      await hook.unmount();
      subscription.remove();
    }
  });

  it.each([false, true])(
    'keeps a newer warm destination when the initial URL resolves late (ready=%s)',
    async (ready) => {
      const initial = Promise.withResolvers<string | null>();
      mockGetInitialURL.mockReturnValue(initial.promise);
      const events = captureUrlEvents();
      mockPushTopicRoute.mockReturnValue(ready);
      const hook = await renderMockNavigation();
      try {
        await act(async () => events.onUrl?.({ url: 'https://linux.do/t/new/222/9' }));
        await act(async () => initial.resolve('https://linux.do/t/old/111/3'));
        mockPushTopicRoute.mockReturnValue(true);
        await act(async () => hook.result.current());
        const destination = expect.objectContaining({
          topic: expect.objectContaining({ source: 'linuxdo', id: '222' }),
          location: { kind: 'reply', target: { floor: 9 } }
        });
        expect(mockPushTopicRoute.mock.calls).toEqual(ready ? [[destination]] : [[destination], [destination]]);
      } finally {
        await act(async () => {
          initial.resolve(null);
          await hook.unmount();
        });
      }
    }
  );

  it('keeps the initial destination when a newer URL is unsupported', async () => {
    const initial = Promise.withResolvers<string | null>();
    mockGetInitialURL.mockReturnValue(initial.promise);
    const events = captureUrlEvents();
    mockPushTopicRoute.mockReturnValue(true);
    const hook = await renderMockNavigation();
    try {
      await act(async () => events.onUrl?.({ url: 'https://example.com/t/unsupported/222' }));
      await act(async () => initial.resolve('https://linux.do/t/initial/111/3'));
      expect(mockPushTopicRoute).toHaveBeenCalledTimes(1);
      expect(mockPushTopicRoute).toHaveBeenLastCalledWith(
        expect.objectContaining({ topic: expect.objectContaining({ id: '111' }) })
      );
    } finally {
      await actResolveAndWait(initial, () => hook.unmount(), null);
    }
  });
});

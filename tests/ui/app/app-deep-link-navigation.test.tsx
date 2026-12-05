import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { Linking } from 'react-native';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
afterEach(() => setDiagnosticWriter(null));

const mockPushTopicRoute = jest.fn<typeof import('@/app/appNavigation').pushTopicRoute>(() => true);
const mockAddEventListener =
  jest.fn<(type: 'url', listener: (event: { url: string }) => void) => { remove: () => void }>();
const mockGetInitialURL = jest.fn<() => Promise<string | null>>();
import { useAppDeepLinkNavigation } from '@/app/useAppDeepLinkNavigation';

const destinationCases: [
  label: string,
  url: string,
  topic: { source: string; id: string },
  targetReply: { floor?: number; commentId?: number; pageHint?: number }
][] = [
  [
    'NodeSeek',
    'https://www.nodeseek.com/post-123-16#155',
    { source: 'nodeseek', id: '123' },
    { floor: 155, pageHint: 16 }
  ],
  ['linux.do', 'https://linux.do/t/topic/456/90', { source: 'linuxdo', id: '456' }, { floor: 90 }],
  ['V2EX', 'https://www.v2ex.com/t/789?p=2#r_1200', { source: 'v2ex', id: '789' }, { commentId: 1200, pageHint: 2 }],
  [
    '妖火',
    'https://www.yaohuo.me/bbs/book_re.aspx?id=321&classid=177&tofloor=90',
    { source: 'yaohuo', id: '321' },
    { floor: 90 }
  ]
];

function internalTopicLink(topicUrl: string) {
  return `exp+wz-android://open-topic?url=${encodeURIComponent(topicUrl)}`;
}

describe('app deep-link navigation', () => {
  it('does not navigate when the initial URL resolves after unmount', async () => {
    const initial = Promise.withResolvers<string | null>();
    const subscription = Linking.addEventListener('url', () => {});
    const remove = jest.spyOn(subscription, 'remove');
    const linking: Pick<typeof Linking, 'addEventListener' | 'getInitialURL'> = {
      addEventListener: () => subscription,
      getInitialURL: () => initial.promise
    };
    mockPushTopicRoute.mockReturnValue(true);
    const hook = await renderHook(() => useAppDeepLinkNavigation(linking, mockPushTopicRoute));
    try {
      await hook.unmount();
      await act(async () => initial.resolve('https://linux.do/t/late/111/3'));
      expect(remove).toHaveBeenCalledTimes(1);
      expect(mockPushTopicRoute).not.toHaveBeenCalled();
    } finally {
      initial.resolve(null);
    }
  });

  it('records an initial URL failure without the rejected URL or message', async () => {
    const recordedEvents = captureDiagnosticEvents();
    mockGetInitialURL.mockRejectedValue(new Error('https://secret.invalid/private'));
    mockAddEventListener.mockReturnValue({ remove: jest.fn() });
    const hook = await renderHook(() =>
      useAppDeepLinkNavigation(
        { addEventListener: mockAddEventListener, getInitialURL: mockGetInitialURL } as unknown as Pick<
          typeof Linking,
          'addEventListener' | 'getInitialURL'
        >,
        mockPushTopicRoute
      )
    );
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

  it.each(destinationCases)(
    'sends the complete %s destination to the Topic route',
    async (_, url, topic, targetReply) => {
      let onUrl: ((event: { url: string }) => void) | undefined;
      mockGetInitialURL.mockResolvedValue(null);
      mockAddEventListener.mockImplementation((_type, listener) => {
        onUrl = listener;
        return { remove: jest.fn() };
      });
      mockPushTopicRoute.mockReturnValue(true);

      const linking = {
        addEventListener: mockAddEventListener,
        getInitialURL: mockGetInitialURL
      } as unknown as Pick<typeof Linking, 'addEventListener' | 'getInitialURL'>;
      const hook = await renderHook(() => useAppDeepLinkNavigation(linking, mockPushTopicRoute));
      await waitFor(() => expect(onUrl).toBeDefined());

      await act(async () => onUrl?.({ url: internalTopicLink(url) }));

      expect(mockPushTopicRoute).toHaveBeenCalledWith(
        expect.objectContaining({
          topic: expect.objectContaining(topic),
          location: { kind: 'reply', target: targetReply }
        })
      );
      await act(async () => hook.unmount());
    }
  );

  it.each(destinationCases.slice(0, 2))(
    'opens the current %s Custom Tab topic URL directly',
    async (_, url, topic, targetReply) => {
      let onUrl: ((event: { url: string }) => void) | undefined;
      mockGetInitialURL.mockResolvedValue(null);
      mockAddEventListener.mockImplementation((_type, listener) => {
        onUrl = listener;
        return { remove: jest.fn() };
      });
      mockPushTopicRoute.mockReturnValue(true);

      const linking = {
        addEventListener: mockAddEventListener,
        getInitialURL: mockGetInitialURL
      } as unknown as Pick<typeof Linking, 'addEventListener' | 'getInitialURL'>;
      const hook = await renderHook(() => useAppDeepLinkNavigation(linking, mockPushTopicRoute));
      await waitFor(() => expect(onUrl).toBeDefined());

      await act(async () => onUrl?.({ url }));

      expect(mockPushTopicRoute).toHaveBeenCalledWith(
        expect.objectContaining({
          topic: expect.objectContaining(topic),
          location: { kind: 'reply', target: targetReply }
        })
      );
      await act(async () => hook.unmount());
    }
  );

  it('replays a cold-start Custom Tab topic after navigation becomes ready', async () => {
    const remove = jest.fn();
    const [, url, topic, targetReply] = destinationCases[1];
    mockGetInitialURL.mockResolvedValue(url);
    mockAddEventListener.mockReturnValue({ remove });
    mockPushTopicRoute.mockReturnValueOnce(false).mockReturnValue(true);

    const linking = {
      addEventListener: mockAddEventListener,
      getInitialURL: mockGetInitialURL
    } as unknown as Pick<typeof Linking, 'addEventListener' | 'getInitialURL'>;
    const hook = await renderHook(() => useAppDeepLinkNavigation(linking, mockPushTopicRoute));
    await waitFor(() => expect(mockPushTopicRoute).toHaveBeenCalledTimes(1));

    await act(async () => hook.result.current());
    expect(mockPushTopicRoute).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        topic: expect.objectContaining(topic),
        location: { kind: 'reply', target: targetReply }
      })
    );
    await act(async () => hook.unmount());
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'keeps a newer warm destination when the initial URL resolves late (ready=%s)',
    async (ready) => {
      let resolveInitial!: (url: string | null) => void;
      let onUrl: ((event: { url: string }) => void) | undefined;
      mockGetInitialURL.mockReturnValue(
        new Promise((resolve) => {
          resolveInitial = resolve;
        })
      );
      mockAddEventListener.mockImplementation((_type, listener) => {
        onUrl = listener;
        return { remove: jest.fn() };
      });
      mockPushTopicRoute.mockReturnValue(ready);
      const linking = {
        addEventListener: mockAddEventListener,
        getInitialURL: mockGetInitialURL
      } as unknown as Pick<typeof Linking, 'addEventListener' | 'getInitialURL'>;
      const hook = await renderHook(() => useAppDeepLinkNavigation(linking, mockPushTopicRoute));
      try {
        await act(async () => onUrl?.({ url: 'https://linux.do/t/new/222/9' }));
        await act(async () => resolveInitial('https://linux.do/t/old/111/3'));
        mockPushTopicRoute.mockReturnValue(true);
        await act(async () => hook.result.current());
        expect(mockPushTopicRoute).toHaveBeenLastCalledWith(
          expect.objectContaining({
            topic: expect.objectContaining({ source: 'linuxdo', id: '222' }),
            location: { kind: 'reply', target: { floor: 9 } }
          })
        );
        expect(mockPushTopicRoute).not.toHaveBeenCalledWith(
          expect.objectContaining({ topic: expect.objectContaining({ id: '111' }) })
        );
      } finally {
        await act(async () => {
          resolveInitial(null);
          await hook.unmount();
        });
      }
    }
  );

  it('discards a queued destination when a newer warm link opens immediately', async () => {
    let onUrl: ((event: { url: string }) => void) | undefined;
    mockGetInitialURL.mockResolvedValue('https://linux.do/t/old/111/3');
    mockAddEventListener.mockImplementation((_type, listener) => {
      onUrl = listener;
      return { remove: jest.fn() };
    });
    mockPushTopicRoute.mockReturnValueOnce(false).mockReturnValue(true);
    const linking = {
      addEventListener: mockAddEventListener,
      getInitialURL: mockGetInitialURL
    } as unknown as Pick<typeof Linking, 'addEventListener' | 'getInitialURL'>;
    const hook = await renderHook(() => useAppDeepLinkNavigation(linking, mockPushTopicRoute));
    try {
      await waitFor(() => expect(mockPushTopicRoute).toHaveBeenCalledTimes(1));
      await act(async () => onUrl?.({ url: 'https://linux.do/t/new/222/9' }));
      await act(async () => hook.result.current());
      expect(mockPushTopicRoute).toHaveBeenCalledTimes(2);
      expect(mockPushTopicRoute).toHaveBeenLastCalledWith(
        expect.objectContaining({ topic: expect.objectContaining({ id: '222' }) })
      );
    } finally {
      await act(async () => hook.unmount());
    }
  });

  it('keeps the initial destination when a newer URL is unsupported', async () => {
    const initial = Promise.withResolvers<string | null>();
    let onUrl: ((event: { url: string }) => void) | undefined;
    mockGetInitialURL.mockReturnValue(initial.promise);
    mockAddEventListener.mockImplementation((_type, listener) => {
      onUrl = listener;
      return { remove: jest.fn() };
    });
    mockPushTopicRoute.mockReturnValue(true);
    const linking = {
      addEventListener: mockAddEventListener,
      getInitialURL: mockGetInitialURL
    } as unknown as Pick<typeof Linking, 'addEventListener' | 'getInitialURL'>;
    const hook = await renderHook(() => useAppDeepLinkNavigation(linking, mockPushTopicRoute));
    try {
      await act(async () => onUrl?.({ url: 'https://example.com/t/unsupported/222' }));
      await act(async () => initial.resolve('https://linux.do/t/initial/111/3'));
      expect(mockPushTopicRoute).toHaveBeenCalledTimes(1);
      expect(mockPushTopicRoute).toHaveBeenLastCalledWith(
        expect.objectContaining({ topic: expect.objectContaining({ id: '111' }) })
      );
    } finally {
      await act(async () => {
        initial.resolve(null);
        await hook.unmount();
      });
    }
  });

  it.each([
    'https://www.google.com/search?q=site%3Alinux.do+codex',
    'https://linux.do/u/alice',
    'https://example.com/t/topic/456'
  ])('rejects a non-topic Custom Tab URL: %s', async (url) => {
    let onUrl: ((event: { url: string }) => void) | undefined;
    mockGetInitialURL.mockResolvedValue(null);
    mockAddEventListener.mockImplementation((_type, listener) => {
      onUrl = listener;
      return { remove: jest.fn() };
    });

    const linking = {
      addEventListener: mockAddEventListener,
      getInitialURL: mockGetInitialURL
    } as unknown as Pick<typeof Linking, 'addEventListener' | 'getInitialURL'>;
    const hook = await renderHook(() => useAppDeepLinkNavigation(linking, mockPushTopicRoute));
    await waitFor(() => expect(onUrl).toBeDefined());

    await act(async () => onUrl?.({ url }));
    expect(mockPushTopicRoute).not.toHaveBeenCalled();
    await act(async () => hook.unmount());
  });

  it('replays the complete cold-start destination after navigation becomes ready', async () => {
    const remove = jest.fn();
    const [, url, topic, targetReply] = destinationCases[0];
    mockGetInitialURL.mockResolvedValue(internalTopicLink(url));
    mockAddEventListener.mockReturnValue({ remove });
    mockPushTopicRoute.mockReturnValueOnce(false).mockReturnValue(true);

    const linking = {
      addEventListener: mockAddEventListener,
      getInitialURL: mockGetInitialURL
    } as unknown as Pick<typeof Linking, 'addEventListener' | 'getInitialURL'>;
    const hook = await renderHook(() => useAppDeepLinkNavigation(linking, mockPushTopicRoute));
    await waitFor(() => expect(mockPushTopicRoute).toHaveBeenCalledTimes(1));

    await act(async () => hook.result.current());
    expect(mockPushTopicRoute).toHaveBeenCalledTimes(2);
    expect(mockPushTopicRoute).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        topic: expect.objectContaining(topic),
        location: { kind: 'reply', target: targetReply }
      })
    );
    expect(mockPushTopicRoute).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        topic: expect.objectContaining(topic),
        location: { kind: 'reply', target: targetReply }
      })
    );

    await act(async () => hook.unmount());
    expect(remove).toHaveBeenCalledTimes(1);
  });
});

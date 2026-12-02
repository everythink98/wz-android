import { postedMessages } from '../composerHostMessages';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { ComposerHostMessage } from '@/ui/composer/structuredComposerBridge';
import { act, fireEvent, render, waitFor } from '../render';
import { QueryTestWrapper } from '../QueryTestWrapper';
import {
  composerProofState,
  createComposerTransport,
  TopicSubmissionFixture,
  type ComposerTransport
} from '../composerSubmissionFixture';

// Native sheet geometry and WebView DOM rendering remain device evidence.
jest.mock('react-native-reanimated', () => ({
  ...jest.requireActual<typeof import('react-native-reanimated')>('react-native-reanimated'),
  __esModule: true,
  useAnimatedReaction: () => {}
}));
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<typeof import('react-native-safe-area-context')>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 24, bottom: 16, left: 0, right: 0 }),
  useSafeAreaFrame: () => ({ x: 0, y: 0, width: 360, height: 800 })
}));

describe('large composer documents under repeated interaction', () => {
  const transports: ComposerTransport[] = [];
  beforeEach(async () => {
    jest.clearAllMocks();
    await AsyncStorage.clear();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await act(async () => transports.splice(0).forEach((transport) => transport.dispose()));
  });

  it.each(['nodeseek', 'linuxdo'] as const)(
    '%s keeps 128 KiB drafts intact and sends once during 100 presses across three reopen cycles',
    async (source) => {
      const modeRead = Promise.withResolvers<void>();
      const read = AsyncStorage.getItem.bind(AsyncStorage);
      const preferenceKey = `wz:composer:mode:${source}`;
      const storage = jest
        .spyOn(AsyncStorage, 'getItem')
        .mockImplementation((key) => (key === preferenceKey ? modeRead.promise.then(() => read(key)) : read(key)));
      const transport = createComposerTransport('success', true);
      transports.push(transport);
      const view = await render(<TopicSubmissionFixture source={source} transport={transport} />, {
        wrapper: QueryTestWrapper
      });
      let snapshotRequests = 0;
      const acknowledgedEpochs = new WeakMap<ReturnType<typeof view.getByTestId>, number>();
      for (let round = 0; round < 3; round++) {
        transport.hold = true;
        await fireEvent.press(view.getByText('填入测试草稿'));
        await fireEvent.press(view.getByText('打开测试回复'));
        const webView = view.getByTestId('structured-composer-webview', { includeHiddenElements: true });
        const messages = (): ComposerHostMessage[] => postedMessages(webView);
        const previousEpoch = acknowledgedEpochs.get(webView);
        if (previousEpoch === undefined) await fireEvent(webView, 'loadEnd');
        if (round === 0) {
          expect(storage).toHaveBeenCalledWith(preferenceKey);
          expect(messages().some((message) => message.type === 'INIT')).toBe(false);
          await act(async () => modeRead.resolve());
        }
        const documentEpoch = await waitFor(() => {
          const init = messages().findLast((message) => message.type === 'INIT');
          expect(init?.payload).toMatchObject({ site: source, intentKind: 'reply' });
          expect(init!.payload.documentEpoch).toBeGreaterThan(previousEpoch ?? -1);
          return init!.payload.documentEpoch!;
        });
        acknowledgedEpochs.set(webView, documentEpoch);
        const send = (type: string, payload: object, onMessage = webView.props.onMessage) =>
          onMessage({ nativeEvent: { data: JSON.stringify({ type, payload: { documentEpoch, ...payload } }) } });
        await act(async () => send('READY', { revision: 0 }));
        const start = messages().length;
        for (let press = 0; press < 100; press++) await fireEvent.press(view.getByLabelText('发送回复'));
        const requests = messages()
          .slice(start)
          .filter((message) => message.type === 'REQUEST_SNAPSHOT');
        snapshotRequests += requests.length;
        expect(requests).toHaveLength(1);
        const markdown = `round-${round}\n${'Pressure test document\n'.repeat(6500)}`.slice(0, 128 * 1024);
        const snapshot = {
          revision: 1,
          markdown,
          mode: 'rich',
          isEmpty: false,
          validationIssues: [],
          pendingNodeSeekPolls: []
        };
        await act(async () => {
          for (const request of requests) send('SNAPSHOT', { requestId: request.payload.requestId, snapshot });
        });
        await waitFor(() => expect(transport.requests).toHaveLength(round + 1));
        expect(composerProofState(view)).toEqual({ visible: true, content: markdown, busy: true });
        const body = transport.requests[round]!.body;
        expect(source === 'nodeseek' ? JSON.parse(body).content : new URLSearchParams(body).get('raw')).toBe(markdown);
        await act(async () => transport.release());
        await waitFor(() =>
          expect(messages().findLast((message) => message.type === 'REQUEST_SNAPSHOT')?.payload.submission).toEqual({
            documentEpoch
          })
        );
        const settlement = messages().findLast((message) => message.type === 'REQUEST_SNAPSHOT')!;
        const submittedDocumentHandler = webView.props.onMessage;
        await act(async () => send('SNAPSHOT', { requestId: settlement.payload.requestId, snapshot }));
        await waitFor(() => expect(composerProofState(view)).toEqual({ visible: false, content: '', busy: false }));
        await act(async () => {
          for (let late = 0; late < 100; late++)
            send('SNAPSHOT', { snapshot: { ...snapshot, revision: late + 2 } }, submittedDocumentHandler);
        });
        expect(composerProofState(view).content).toBe('');
        expect(transport.confirmations).toBe(round + 1);
      }
      console.info(
        JSON.stringify({
          workload: 'composer-stress',
          source,
          draftCharacters: 128 * 1024,
          presses: 300,
          snapshotRequests,
          posts: transport.requests.length
        })
      );
    },
    30_000
  );
});

import { act, renderHook, waitFor } from '@testing-library/react-native';
import { actAndWait } from '../../helpers/actAndWait';
import type { ReadGateway } from '@/sources/readGateway';
import { useForumCatalogRuntime, type ForumCatalogRuntimeOptions } from '@/app/useForumCatalogRuntime';
import { discourseEmojiQuery, titleEmojiQuery } from '@/forum/emojiCatalog';
import { useEmojiCatalog } from '@/platform/query/emojiCatalog';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { sourceValues, type Source } from '@/domain/forum/sourceCatalog';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { createSessionReadPlan } from '../sessionReadPlan';

const getReadPlan = createSessionReadPlan({
  getIdentityBarriers: () => [],
  getIdentityTrust: () => 'none',
  getSessionEpochs: () => initialForumSessionEpochs,
  getSourceEnabled: () => true
});

type CategoryPage = Awaited<ReturnType<ReadGateway['getCategories']>>;

function renderCatalog(
  getCategories: (request: { source: Source; signal: AbortSignal }) => Promise<CategoryPage>,
  options: () => Omit<ForumCatalogRuntimeOptions, 'readGateway'>
) {
  const readGateway = { getReadPlan, getCategories } as ReadGateway;
  return renderHook(() => useForumCatalogRuntime({ ...options(), readGateway }), { wrapper: QueryTestWrapper });
}

describe('forum catalog runtime', () => {
  it.each(['title', 'topic'])(
    'keeps emoji retries with the visible topic when %s subscribes first (TOPIC-01)',
    async (first) => {
      jest.useFakeTimers();
      const pending = Promise.withResolvers<void>();
      const title = jest.fn(async () => {
        await pending.promise;
        throw new Error('offline');
      });
      const topic = jest.fn(async () => {
        throw new Error('offline');
      });
      // A cached topic can mount before its list receives the focus change.
      const hook = await renderHook(
        (screen: string) => {
          useEmojiCatalog(titleEmojiQuery(title, screen !== 'topic'));
          useEmojiCatalog(discourseEmojiQuery('linuxdo', topic, screen !== 'title'));
        },
        { initialProps: first, wrapper: QueryTestWrapper }
      );
      try {
        await hook.rerender('both');
        await act(async () => pending.resolve());
        await hook.rerender(first === 'title' ? 'topic' : 'title');
        await act(async () => jest.advanceTimersByTimeAsync(1000));
        expect(topic).toHaveBeenCalledTimes(first === 'title' ? 2 : 1);
        expect(title).toHaveBeenCalledTimes(1);
      } finally {
        await hook.unmount();
        jest.useRealTimers();
      }
    }
  );

  it('leaves preparation and source deadlines to the gateway instead of canceling catalogs at five seconds', async () => {
    jest.useFakeTimers();
    let requestSignal: AbortSignal | undefined;
    const getCategories = jest.fn(({ signal }: { signal: AbortSignal }) => {
      requestSignal = signal;
      return new Promise<CategoryPage>((resolve, reject) => {
        const timer = setTimeout(
          () => resolve({ items: [{ source: 'v2ex', id: 'tech', name: '技术' }], errors: {} }),
          11_400
        );
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          },
          { once: true }
        );
      });
    });
    const onSettled = jest.fn();
    const hook = await renderCatalog(getCategories, () => ({ active: true, enabledFeedSources: ['v2ex'], onSettled }));
    try {
      await actAndWait(() => jest.advanceTimersByTimeAsync(7_400));
      expect(requestSignal?.aborted).toBe(false);
      expect(onSettled).toHaveBeenLastCalledWith(false);
      await actAndWait(() => jest.advanceTimersByTimeAsync(4_001));
      expect(hook.result.current.categories).toEqual([{ source: 'v2ex', id: 'tech', name: '技术' }]);
      expect(onSettled).toHaveBeenLastCalledWith(true);
    } finally {
      await act(async () => hook.unmount());
      jest.useRealTimers();
    }
  });

  it('owns shared categories on Search and cancels them after leaving both readers', async () => {
    const signals: AbortSignal[] = [];
    const getCategories = jest.fn(({ signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      return new Promise<{ items: never[]; errors: Record<string, never> }>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    let active = true;
    const hook = await renderCatalog(getCategories, () => ({ active, enabledFeedSources: sourceValues }));

    await waitFor(() => expect(signals).toHaveLength(4));
    expect(signals.every((signal) => !signal.aborted)).toBe(true);

    active = false;
    await hook.rerender({});

    await waitFor(() => expect(signals.every((signal) => signal.aborted)).toBe(true));
  });

  it('cancels only disabled sources while retaining the other catalog requests', async () => {
    const requests: { source: Source; signal: AbortSignal }[] = [];
    const getCategories = jest.fn(({ source, signal }: { source: Source; signal: AbortSignal }) => {
      requests.push({ source, signal });
      return new Promise<{ items: never[]; errors: Record<string, never> }>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      });
    });
    let enabledFeedSources: readonly Source[] = ['v2ex', 'nodeseek'];
    const hook = await renderCatalog(getCategories, () => ({ active: true, enabledFeedSources }));

    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests.map(({ source }) => source).sort()).toEqual(['nodeseek', 'v2ex']);

    enabledFeedSources = ['v2ex'];
    await hook.rerender({});

    await waitFor(() => expect(requests.find(({ source }) => source === 'nodeseek')?.signal.aborted).toBe(true));
    expect(requests.find(({ source }) => source === 'v2ex')?.signal.aborted).toBe(false);
    expect(requests).toHaveLength(2);
  });
});

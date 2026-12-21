import { act, renderHook, waitFor } from '@testing-library/react-native';
import { actAndWait } from '../../helpers/actAndWait';
import type { ReadGateway } from '@/sources/readGateway';
import { useForumCatalogRuntime, type ForumCatalogRuntimeOptions } from '@/app/useForumCatalogRuntime';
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

  it('keeps post metadata ready while deferring unrelated catalogs until the first Feed is visible', async () => {
    const getCategories = jest.fn(async ({ source }: { source: Source }) => ({
      items: [{ source, id: 'general', name: `${source} category` }],
      errors: {}
    }));
    let deferSecondary = true;
    const onSettled = jest.fn();
    const hook = await renderCatalog(getCategories, () => ({
      active: true,
      deferSecondary,
      enabledFeedSources: sourceValues,
      onSettled
    }));
    await waitFor(() => expect(hook.result.current.categories).toHaveLength(2));
    expect(getCategories.mock.calls.map(([request]) => request.source).sort()).toEqual(['linuxdo', 'yaohuo']);
    expect(onSettled).toHaveBeenLastCalledWith(false);
    deferSecondary = false;
    await act(async () => hook.rerender({}));
    await waitFor(() => expect(hook.result.current.categories).toHaveLength(4));
    expect(getCategories).toHaveBeenCalledTimes(4);
    expect(onSettled).toHaveBeenLastCalledWith(true);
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

  it('does not read aggregate categories for an empty source set', async () => {
    const getCategories = jest.fn(async () => ({ items: [], errors: {} }));
    const hook = await renderCatalog(getCategories, () => ({ active: true, enabledFeedSources: [] }));

    await act(async () => Promise.resolve());

    expect(getCategories).not.toHaveBeenCalled();
    expect(hook.result.current.categories).toEqual([]);
  });

  it('reuses catalogs when only source order changes', async () => {
    const getCategories = jest.fn(async () => ({ items: [], errors: {} }));
    let enabledFeedSources: readonly Source[] = ['v2ex', 'nodeseek'];
    const hook = await renderCatalog(getCategories, () => ({ active: true, enabledFeedSources }));
    await waitFor(() => expect(getCategories).toHaveBeenCalledTimes(2));

    enabledFeedSources = ['nodeseek', 'v2ex'];
    await hook.rerender({});

    expect(getCategories).toHaveBeenCalledTimes(2);
  });
});

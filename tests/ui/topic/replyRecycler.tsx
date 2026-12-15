import { expect, jest } from '@jest/globals';
import React from 'react';
import { ScrollView, type ScrollViewInstance } from 'react-native';
import { renderHook } from '@testing-library/react-native';
import { useRecyclerViewController } from '@shopify/flash-list/dist/recyclerview/hooks/useRecyclerViewController';
import { createNativeScrollAnchor } from '../shared/nativeScrollAnchor';
import { RecyclerViewManager } from '@shopify/flash-list/dist/recyclerview/RecyclerViewManager';
import { act, render } from '../render';

type ReplyScrollManager = Pick<
  RecyclerViewManager<unknown>,
  'getWindowSize' | 'getDataLength' | 'getMaxScrollOffset' | 'getAbsoluteLastScrollOffset'
>;

// Drive the real controller with the layout and native callbacks under test.
export async function mountReplyScroller(
  manager: ReplyScrollManager,
  scroller: { scrollTo: (options: { y: number; animated?: boolean }) => void; scrollToEnd?: () => void },
  scrollBy?: (delta: number) => void
) {
  const nativeAnchor = createNativeScrollAnchor(scrollBy);
  const hook = await renderHook(() =>
    useRecyclerViewController(
      manager as RecyclerViewManager<unknown>,
      null,
      { current: scroller } as unknown as Parameters<typeof useRecyclerViewController>[2],
      nativeAnchor.ref
    )
  );
  nativeAnchor.connect(hook.result.current);
  return { hook, nativeAnchor };
}

export function prepareReplyRecycler<T>(
  manager: RecyclerViewManager<T>,
  rows: () => readonly T[],
  heightFor: (row: T) => number,
  firstIndex: number
) {
  manager.updateLayoutParams({ width: 320, height: 800 }, 0);
  manager.processDataUpdate();
  const measure = () =>
    manager.modifyChildrenLayout(
      [...manager.getRenderStack().values()].map(({ index }) => ({
        index,
        dimensions: { width: 320, height: heightFor(rows()[index]!) }
      })),
      rows().length
    );
  for (let pass = 0; pass < 12 && !manager.getIsFirstLayoutComplete(); pass++) measure();
  expect(manager.getIsFirstLayoutComplete()).toBe(true);
  manager.isFirstPaintOnUiComplete = true;
  const scroll = { offset: manager.getLayout(firstIndex).y + 16 };
  manager.updateScrollOffset(scroll.offset);
  measure();
  async function mount() {
    const scroller = React.createRef<ScrollViewInstance>();
    const nativeView = await render(<ScrollView ref={scroller} />);
    const mountedScroller = scroller.current;
    if (!mountedScroller) throw new Error('Expected the recycler fixture scroll view to mount.');
    const nativeScroll = jest.spyOn(mountedScroller, 'scrollTo').mockImplementation((options) => {
      if (typeof options === 'object') scroll.offset = options.y ?? scroll.offset;
    });
    const nativeAnchor = createNativeScrollAnchor((delta) => {
      scroll.offset += delta;
    });
    const hook = await renderHook(() =>
      useRecyclerViewController(manager, null, { current: mountedScroller }, nativeAnchor.ref)
    );
    nativeAnchor.connect(hook.result.current);
    async function settle(capture: (stage: string) => void) {
      for (let pass = 1; pass <= 6; pass++) {
        let needsLayout = false;
        await act(() => {
          needsLayout = measure();
        });
        capture(`measure-${pass}`);
        if (needsLayout) continue;
        await act(() => hook.result.current.applyOffsetCorrection());
        capture(`correction-${pass}`);
        await act(() => {
          expect(
            hook.result.current.acceptScrollOffset(
              scroll.offset,
              pass,
              manager.getMaxScrollOffset(),
              nativeAnchor.stamp()
            )
          ).toBe(true);
          manager.updateScrollOffset(scroll.offset);
          hook.result.current.computeFirstVisibleIndexForOffsetCorrection();
        });
        capture(`native-ack-${pass}`);
        break;
      }
      expect(manager.pendingDataUpdate).toBeUndefined();
    }
    async function unmount() {
      await hook.unmount();
      nativeScroll.mockRestore();
      await nativeView.unmount();
    }
    return { hook, nativeAnchor, nativeScroll, settle, unmount };
  }
  return { scroll, measure, mount };
}

type MeasuredRow = { key: string; height: number };

export function measuredReplyList(
  readRows: () => MeasuredRow[],
  shouldAnchorItem: (row: MeasuredRow) => boolean,
  height: number,
  firstItemOffset = 0
) {
  const props = () => ({
    data: readRows(),
    keyExtractor: (row: MeasuredRow) => row.key,
    renderItem: () => null,
    maintainVisibleContentPosition: { shouldAnchorItem }
  });
  const manager = new RecyclerViewManager(props());
  manager.updateLayoutParams({ width: 320, height }, firstItemOffset);
  manager.processDataUpdate();
  const measure = () => {
    const data = readRows();
    return manager.modifyChildrenLayout(
      data.map(({ height }, index) => ({ index, dimensions: { width: 320, height } })),
      data.length
    );
  };
  measure();
  function updateRows() {
    manager.updateProps(props());
    manager.processDataUpdate();
  }
  async function mount(scrollBy: (delta: number) => void) {
    const nativeAnchor = createNativeScrollAnchor(scrollBy);
    const hook = await renderHook(() =>
      useRecyclerViewController(
        manager,
        null,
        { current: null } as unknown as Parameters<typeof useRecyclerViewController>[2],
        nativeAnchor.ref
      )
    );
    nativeAnchor.connect(hook.result.current);
    return { hook, nativeAnchor };
  }
  return { manager, measure, updateRows, mount };
}

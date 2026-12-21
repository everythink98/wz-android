import { expect, jest } from '@jest/globals';
import React from 'react';
import { ScrollView, type ScrollViewInstance } from 'react-native';
import { renderHook } from '@testing-library/react-native';
import { useRecyclerViewController } from '@shopify/flash-list/dist/recyclerview/hooks/useRecyclerViewController';
import { createNativeScrollAnchor } from '../shared/nativeScrollAnchor';
import { RecyclerViewManager } from '@shopify/flash-list/dist/recyclerview/RecyclerViewManager';
import { act, render } from '../render';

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

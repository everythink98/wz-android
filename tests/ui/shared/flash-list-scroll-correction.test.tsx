import { describe, expect, it, jest } from '@jest/globals';
import { act, render, renderHook } from '@testing-library/react-native';
import { createRef, Suspense, useState, type ReactNode } from 'react';
import { ScrollView, type ScrollViewInstance } from 'react-native';
import { ScrollAnchor, type ScrollAnchorRef } from '@shopify/flash-list/dist/recyclerview/components/ScrollAnchor';
import { RecyclerViewManager } from '@shopify/flash-list/dist/recyclerview/RecyclerViewManager';
import {
  useRecyclerViewController,
  type ScrollCorrectionStamp
} from '@shopify/flash-list/dist/recyclerview/hooks/useRecyclerViewController';
import { createNativeScrollAnchor } from './nativeScrollAnchor';

function createList(initialScrollIndex?: number) {
  const data = Array.from({ length: 20 }, (_, index) => ({ id: String(index) }));
  const manager = new RecyclerViewManager({
    data,
    initialScrollIndex,
    keyExtractor: (item) => item.id,
    renderItem: null,
    drawDistance: 200
  });
  manager.updateLayoutParams({ width: 320, height: 300 }, 0);
  manager.modifyChildrenLayout(
    data.map((_, index) => ({ index, dimensions: { width: 320, height: 120 } })),
    data.length
  );
  manager.isFirstPaintOnUiComplete = true;
  return { data, manager };
}

const stamp = (cycleId: number, requestId: number, correction = 0): ScrollCorrectionStamp => ({
  cycleId,
  requestId,
  correction,
  viewportLength: 300
});

describe('FlashList layout correction', () => {
  it.each(['drag', 'scrollToOffset', 'scrollToTop'] as const)(
    'does not restore the initial index after %s takes over',
    async (takeover) => {
      jest.useFakeTimers();
      const { manager } = createList(5);
      const scrollView = createRef<ScrollViewInstance>();
      const view = await render(<ScrollView ref={scrollView} />);
      if (!scrollView.current) throw new Error('Expected mounted scroll view');
      const scrollTo = jest.spyOn(scrollView.current, 'scrollTo').mockImplementation(() => undefined);
      const hook = await renderHook(() => useRecyclerViewController(manager, null, scrollView, { current: null }));
      try {
        const { applyInitialScrollIndex, beginScrollInteraction, handlerMethods } = hook.result.current;
        await act(() => applyInitialScrollIndex());
        expect(scrollTo).toHaveBeenLastCalledWith({ x: 0, y: 600, animated: false });

        await act(() => {
          if (takeover === 'drag') beginScrollInteraction('drag', 1, 300);
          else if (takeover === 'scrollToOffset') handlerMethods.scrollToOffset({ offset: 300 });
          else handlerMethods.scrollToTop();
        });
        scrollTo.mockClear();
        await act(() => applyInitialScrollIndex());
        await act(() => jest.runOnlyPendingTimersAsync());
        expect(scrollTo).not.toHaveBeenCalled();
      } finally {
        await hook.unmount();
        await view.unmount();
        manager.dispose();
        jest.useRealTimers();
      }
    }
  );

  it.each(['missed', 'reset'])('uses the native viewport after a %s correction', async (failure) => {
    const { data, manager } = createList();
    const scrollBy = jest.fn<(delta: number) => void>();
    const anchor = createNativeScrollAnchor(scrollBy);
    const hook = await renderHook(() => useRecyclerViewController(manager, null, { current: null }, anchor.ref));
    anchor.connect(hook.result.current);
    function scroll(offset: number, timestamp: number, snapshot: ScrollCorrectionStamp) {
      if (!hook.result.current.acceptScrollOffset(offset, timestamp, manager.getMaxScrollOffset(), snapshot)) return;
      manager.updateScrollOffset(offset);
      hook.result.current.computeFirstVisibleIndexForOffsetCorrection();
    }
    try {
      await act(() => scroll(1200, 1, stamp(1, 0)));
      expect(manager.getEngagedIndices().includes(0)).toBe(false);
      await act(() => {
        manager.modifyChildrenLayout([{ index: 0, dimensions: { width: 320, height: 180 } }], data.length);
        hook.result.current.applyOffsetCorrection();
        if (failure === 'reset') scroll(1260, 2, stamp(1, anchor.requestId, 60));
      });
      expect(scrollBy).toHaveBeenCalledWith(60);
      await act(() => {
        const nativeOffset = failure === 'reset' ? 1260 : 1200;
        const resync = stamp(2, anchor.requestId);
        hook.result.current.syncScrollOffset(nativeOffset, 3, manager.getMaxScrollOffset(), resync);
        hook.result.current.beginScrollInteraction('drag', 4, nativeOffset, resync);
        scroll(0, 5, resync);
      });
      expect(manager.computeVisibleIndices().includes(0)).toBe(true);
    } finally {
      await hook.unmount();
      manager.dispose();
    }
  });

  it('uses a new cycle snapshot as soon as the old request is cancelled', async () => {
    const { data, manager } = createList();
    const anchor = createNativeScrollAnchor();
    const hook = await renderHook(() => useRecyclerViewController(manager, null, { current: null }, anchor.ref));
    anchor.connect(hook.result.current);
    const controller = hook.result.current;
    try {
      await act(() => {
        controller.syncScrollOffset(1200, 1, manager.getMaxScrollOffset(), stamp(1, 0));
        manager.modifyChildrenLayout([{ index: 0, dimensions: { width: 320, height: 180 } }], data.length);
        controller.applyOffsetCorrection();
      });
      expect(manager.getAbsoluteLastScrollOffset()).toBe(1260);
      const reset = stamp(2, 0);
      await act(() => controller.syncScrollOffset(1200, 2, manager.getMaxScrollOffset(), reset));
      expect(manager.getAbsoluteLastScrollOffset()).toBe(1260);
      await act(() => controller.cancelScrollAnchor());
      expect(manager.getAbsoluteLastScrollOffset()).toBe(1200);
      expect(controller.getPendingScroll()).toBeUndefined();
      expect(controller.acceptScrollOffset(1260, 3, manager.getMaxScrollOffset(), stamp(1, 1, 60))).toBe(false);
    } finally {
      await hook.unmount();
      manager.dispose();
    }
  });

  it('adopts a later physical layout correction within the same mounted request', async () => {
    const { manager } = createList();
    const anchor = createNativeScrollAnchor();
    const sync = jest.fn();
    manager.props.onScrollPositionSync = sync;
    const hook = await renderHook(() => useRecyclerViewController(manager, null, { current: null }, anchor.ref));
    try {
      await act(() => {
        hook.result.current.syncScrollOffset(450, 1, manager.getMaxScrollOffset(), stamp(1, 0, 0));
        hook.result.current.syncScrollOffset(474, 2, manager.getMaxScrollOffset(), stamp(1, 0, 24));
      });
      expect(sync).toHaveBeenCalledTimes(2);
      expect(sync).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 474, correction: 24 }));
    } finally {
      await hook.unmount();
      manager.dispose();
    }
  });

  it('ignores a duplicate receipt after the reader has moved in the same cycle', async () => {
    const { data, manager } = createList();
    const anchor = createNativeScrollAnchor();
    const hook = await renderHook(() => useRecyclerViewController(manager, null, { current: null }, anchor.ref));
    anchor.connect(hook.result.current);
    const controller = hook.result.current;
    try {
      await act(() => {
        controller.syncScrollOffset(1200, 1, manager.getMaxScrollOffset(), stamp(1, 0));
        manager.modifyChildrenLayout([{ index: 0, dimensions: { width: 320, height: 180 } }], data.length);
        controller.applyOffsetCorrection();
        controller.syncScrollOffset(1200, 2, manager.getMaxScrollOffset(), stamp(1, anchor.requestId));
      });
      expect(manager.getAbsoluteLastScrollOffset()).toBe(1200);
      const confirmed = stamp(1, anchor.requestId);
      await act(() => {
        if (controller.acceptScrollOffset(1240, 3, manager.getMaxScrollOffset(), confirmed)) {
          manager.updateScrollOffset(1240);
        }
        controller.syncScrollOffset(1200, 3, manager.getMaxScrollOffset(), confirmed);
      });
      expect(manager.getAbsoluteLastScrollOffset()).toBe(1240);
      expect(controller.acceptScrollOffset(1180, 4, manager.getMaxScrollOffset(), stamp(1, 0))).toBe(false);
    } finally {
      await hook.unmount();
      manager.dispose();
    }
  });

  it.each(['before', 'after'])(
    'preserves the scroll authority when Suspense hides the anchor %s it commits',
    async (when) => {
      const { data, manager } = createList();
      const anchorRef = createRef<ScrollAnchorRef>();
      const hook = await renderHook(() => useRecyclerViewController(manager, null, { current: null }, anchorRef));
      const controller = hook.result.current;
      const suspended = new Promise<never>(() => {});
      function Freeze({ frozen, children }: { frozen: boolean; children: ReactNode }) {
        if (frozen) throw suspended;
        return children;
      }
      let setFrozen: (frozen: boolean) => void = () => {
        throw new Error('Freeze boundary has not rendered');
      };
      function AnchorBoundary() {
        const [frozen, changeFrozen] = useState(false);
        setFrozen = changeFrozen;
        return (
          <Suspense fallback={null}>
            <Freeze frozen={frozen}>
              <ScrollAnchor scrollAnchorRef={anchorRef} horizontal={false} onCommit={controller.commitScrollAnchor} />
            </Freeze>
          </Suspense>
        );
      }
      const view = await render(<AnchorBoundary />);
      try {
        await act(() => controller.syncScrollOffset(1200, 1, manager.getMaxScrollOffset(), stamp(1, 0)));
        await act(() => {
          manager.modifyChildrenLayout([{ index: 0, dimensions: { width: 320, height: 180 } }], data.length);
          controller.applyOffsetCorrection();
          if (when === 'before') setFrozen(true);
        });
        if (when === 'after') await act(() => setFrozen(true));

        const accepted = controller.acceptScrollOffset(1220, 2, manager.getMaxScrollOffset(), stamp(1, 0));
        expect(accepted).toBe(when === 'before');
        if (accepted) manager.updateScrollOffset(1220);
        expect(manager.getAbsoluteLastScrollOffset()).toBe(when === 'before' ? 1220 : 1260);

        await act(() => setFrozen(false));
        expect(controller.getPendingScroll()).toBe('correction');
        expect(controller.acceptScrollOffset(0, 3, manager.getMaxScrollOffset(), stamp(1, 0))).toBe(false);
        await act(() => controller.syncScrollOffset(1280, 4, manager.getMaxScrollOffset(), stamp(1, 1, 60)));
        expect(manager.getAbsoluteLastScrollOffset()).toBe(1280);
        expect(controller.getPendingScroll()).toBeUndefined();
      } finally {
        await view.unmount();
        await hook.unmount();
        manager.dispose();
      }
    }
  );

  it('keeps the replacement anchor pending until its own request has been mounted', async () => {
    const { data, manager } = createList();
    const anchorRef = createRef<ScrollAnchorRef>();
    const hook = await renderHook(() => useRecyclerViewController(manager, null, { current: null }, anchorRef));
    const controller = hook.result.current;
    const anchor = (key: string) => (
      <ScrollAnchor key={key} scrollAnchorRef={anchorRef} horizontal={false} onCommit={controller.commitScrollAnchor} />
    );
    const view = await render(anchor('previous'));
    try {
      await act(() => {
        controller.syncScrollOffset(1200, 1, manager.getMaxScrollOffset(), stamp(1, 0));
        manager.modifyChildrenLayout([{ index: 0, dimensions: { width: 320, height: 180 } }], data.length);
        controller.applyOffsetCorrection();
      });
      await view.rerender(anchor('replacement'));
      await act(() => {
        controller.syncScrollOffset(940, 2, manager.getMaxScrollOffset(), stamp(2, 1));
        controller.syncScrollOffset(960, 3, manager.getMaxScrollOffset(), stamp(1, 1));
      });
      expect(controller.getPendingScroll()).toBe('correction');
      expect(manager.getAbsoluteLastScrollOffset()).toBe(1260);
      await act(() => controller.syncScrollOffset(1000, 4, manager.getMaxScrollOffset(), stamp(2, 2)));
      expect(manager.getAbsoluteLastScrollOffset()).toBe(1000);
      expect(controller.getPendingScroll()).toBeUndefined();
    } finally {
      await view.unmount();
      await hook.unmount();
      manager.dispose();
    }
  });
});

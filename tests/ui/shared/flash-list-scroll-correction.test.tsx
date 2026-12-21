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
import { createNativeScrollAnchor, measuredList } from './nativeScrollAnchor';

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

// An insertion can reach the data, measured layout and native scroll view on different frames.
async function scrollingList(defaultPolicy = false) {
  const head = { key: 'head', height: 320 },
    controls = { key: 'controls', height: 64 },
    earlier = { key: 'earlier', height: 264 };
  const content = { key: 'current', height: 64 };
  const tail = [content, { key: 'tail', height: 640 }];
  let rows = [head, controls, ...tail];
  const { manager, mount, updateRows, measure } = measuredList(
    () => rows,
    defaultPolicy ? undefined : (row) => row !== controls,
    160
  );
  const screen = { y: head.height + (defaultPolicy ? 0 : controls.height) + 16, pending: 0, mounted: 0 };
  manager.updateScrollOffset(screen.y);
  const move = jest.fn((dy: number) => {
    screen.pending += dy;
  });
  const { hook, nativeAnchor: anchor } = await mount(move, {
    scrollTo: ({ y, animated }) => {
      if (!animated) screen.y = y;
    }
  });
  const controller = hook.result.current;
  const remember = () => controller.computeFirstVisibleIndexForOffsetCorrection();
  const logical = () => manager.getAbsoluteLastScrollOffset();
  const y = (row = content) => manager.getLayout(rows.indexOf(row)).y - screen.y;
  const layout = () => {
    measure();
    controller.applyOffsetCorrection();
  };
  function mountDelta() {
    screen.y += screen.pending;
    screen.pending = 0;
    screen.mounted = anchor.requestId;
  }
  function scroll(value: number, time: number, id = screen.mounted) {
    if (!controller.acceptScrollOffset(value, time, manager.getMaxScrollOffset(), anchor.stamp(id))) return false;
    manager.updateScrollOffset(value);
    screen.y = value;
    remember();
    return true;
  }
  function commit(time = 100) {
    layout();
    mountDelta();
    expect(scroll(screen.y, time)).toBe(true);
  }
  function prepend(keepControl = false) {
    rows = keepControl ? [head, controls, earlier, ...tail] : [head, earlier, ...tail];
    updateRows();
  }
  remember();
  return {
    anchor,
    controller,
    remember,
    logical,
    y,
    layout,
    measure,
    mountDelta,
    scroll,
    commit,
    prepend,
    head,
    earlier,
    screen,
    move,
    insertMore: () => {
      rows = [head, controls, { key: 'more', height: 64 }, earlier, ...tail];
      updateRows();
    },
    append: () => {
      rows = [...rows, { key: 'last', height: 64 }];
      updateRows();
    }
  };
}

describe('scroll ownership across native layout commits', () => {
  it('anchors the first visible row by default', async () => {
    const x = await scrollingList(true);
    x.prepend(true);
    x.commit();
    for (const dy of [60, 40]) {
      x.head.height += dy;
      x.commit();
    }
    expect(x.move.mock.calls).toEqual([[60], [40]]);
  });

  it.each(['before layout', 'after layout', 'movement', 'new drag'] as const)(
    'retains the old offset through a prepend with %s',
    async (change) => {
      const x = await scrollingList();
      const originalY = x.y();
      x.prepend(true);
      if (change !== 'before layout') x.measure();
      const movement = change === 'movement' || change === 'new drag' ? 10 : 0;
      x.screen.y -= movement;
      if (change === 'new drag')
        expect(x.controller.beginScrollInteraction('drag', 1, x.screen.y, x.anchor.stamp(0))).toBe(true);
      else expect(x.scroll(x.screen.y, 1)).toBe(true);
      const expected = originalY + movement;
      x.commit();
      expect(x.y()).toBe(expected);
      for (const dy of [60, 40]) {
        x.head.height += dy;
        x.commit();
        expect(x.y()).toBe(expected);
      }
      expect(x.move.mock.calls).toEqual([[264], [60], [40]]);
    }
  );

  it('honors a command between prepend and correction', async () => {
    const x = await scrollingList();
    x.prepend(true);
    x.measure();
    x.controller.handlerMethods.scrollToOffset({ offset: 0, animated: false });
    x.remember();
    x.layout();
    expect(x.move).not.toHaveBeenCalled();
    expect([x.logical(), x.screen.y]).toEqual([0, 0]);
  });

  it('keeps the reader movement between two prepends when the first receipt is late', async () => {
    const x = await scrollingList();
    const before = x.y();
    x.prepend(true);
    x.layout();
    expect(x.screen.pending).toBe(264);
    x.mountDelta();
    x.insertMore();
    x.measure();
    expect(x.scroll(x.screen.y - 10, 1)).toBe(true);
    x.commit(2);
    expect(x.y()).toBe(before + 10);
    expect(x.move.mock.calls).toEqual([[264], [64]]);
  });

  it('settles a zero-diff append before the reader enters the inserted row', async () => {
    const x = await scrollingList();
    x.prepend(true);
    x.measure();
    expect(x.scroll(x.screen.y, 1)).toBe(true);
    x.commit();
    x.append();
    x.measure();
    x.remember();
    x.layout();
    expect(x.screen.pending).toBe(0);
    expect(x.scroll(x.head.height + 64 + 16, 101)).toBe(true);
    x.earlier.height += 60;
    x.commit(102);
    expect(x.y(x.earlier)).toBe(-16);
    expect(x.move.mock.calls).toEqual([[264]]);
  });

  it.each([
    ['drag', 'offset'],
    ['momentum', 'offset'],
    ['idle', 'offset'],
    ['drag', 'ack'],
    ['momentum', 'ack'],
    ['drag', 'takeover'],
    ['momentum', 'takeover']
  ] as const)('follows the reader after %s with a delayed %s', async (phase, arrival) => {
    const x = await scrollingList();
    const { controller, screen, anchor } = x;
    expect(controller.beginScrollInteraction(phase === 'idle' ? 'drag' : phase, 1, screen.y, anchor.stamp(0))).toBe(
      true
    );
    if (phase === 'idle') expect(controller.endScrollInteraction('drag', 2)).toBe('sync');
    const before = x.y();
    x.prepend();
    x.layout();
    expect(screen.pending).toBe(200);
    screen.y -= 10;
    const stale = screen.y;
    if (arrival === 'ack') x.mountDelta();
    if (arrival === 'takeover')
      expect(controller.beginScrollInteraction('drag', 2, screen.y, anchor.stamp(0))).toBe(true);
    expect(x.scroll(stale, 3, 0)).toBe(false);
    x.earlier.height += 60;
    x.commit(4);
    expect(x.y()).toBe(before + 10);
    expect(screen.y - stale).toBe(260);
    let time = 5;
    for (const height of [364, 224]) {
      x.earlier.height = height;
      x.layout();
      expect(x.scroll(screen.y, time++)).toBe(false);
      x.mountDelta();
      expect(x.scroll(screen.y, time++)).toBe(true);
      expect(controller.getPendingScroll()).toBeUndefined();
      expect(x.y()).toBe(before + 10);
    }
    expect(x.scroll(x.head.height + 16, time++)).toBe(true);
    x.earlier.height = 364;
    x.layout();
    expect(screen.pending).toBe(0);
    expect(x.y(x.earlier)).toBe(-16);
    expect(controller.beginScrollInteraction('drag', time++, screen.y, anchor.stamp(screen.mounted))).toBe(true);
    expect(x.scroll(screen.y - 12, time++)).toBe(true);
    x.head.height += 60;
    x.commit(time++);
    expect(x.y(x.earlier)).toBe(-4);
    expect(controller.endScrollInteraction('drag', time)).toBe('sync');
  });

  it.each([false, true])('lets an explicit scroll replace the anchor (animated=%s)', async (animated) => {
    const x = await scrollingList();
    x.prepend();
    x.commit();
    x.controller.handlerMethods.scrollToOffset({ offset: 0, animated });
    x.remember();
    x.head.height += 60;
    x.move.mockClear();
    x.layout();
    if (animated) {
      expect(x.scroll(100, 401)).toBe(true);
      x.head.height += 40;
      x.layout();
      expect(x.scroll(0, 402)).toBe(true);
    }
    expect(x.move).not.toHaveBeenCalled();
    expect([x.logical(), x.screen.y]).toEqual([0, 0]);
  });

  it('ignores the last momentum end and older drag events after a new touch', async () => {
    const x = await scrollingList();
    const { controller, screen, anchor } = x;
    x.prepend();
    x.commit();
    expect(controller.beginScrollInteraction('momentum', 200, screen.y, anchor.stamp())).toBe(true);
    expect(controller.beginScrollInteraction('drag', 300, screen.y, anchor.stamp())).toBe(true);
    x.remember();
    expect(controller.endScrollInteraction('momentum', 301)).toBe('ignore');
    expect(controller.endScrollInteraction('drag', 299)).toBe('ignore');
    expect(controller.beginScrollInteraction('momentum', 302)).toBe(false);
    const before = x.y();
    x.head.height += 60;
    x.commit(303);
    expect(x.y()).toBe(before);
    expect(x.scroll(screen.y + 32, 304)).toBe(true);
    expect(controller.endScrollInteraction('drag', 305)).toBe('sync');
  });

  it.each(['drag', 'zero-distance'] as const)('keeps the anchor for %s at the native offset', async (action) => {
    const x = await scrollingList();
    const { controller, screen } = x;
    if (action === 'drag') {
      screen.y -= 24;
      controller.beginScrollInteraction('drag', 1, screen.y);
    }
    const before = x.y();
    x.prepend();
    x.commit();
    if (action === 'zero-distance') {
      controller.handlerMethods.scrollToOffset({ offset: x.logical(), animated: true });
      x.remember();
    }
    for (const dy of [60, 40]) {
      x.head.height += dy;
      x.commit();
      expect(x.y()).toBe(before);
    }
    expect(x.move.mock.calls).toEqual([[200], [60], [40]]);
  });

  it.each(['resize', 'rounding', 'reader'] as const)('follows the reached row during %s', async (change) => {
    const x = await scrollingList();
    const before = x.y();
    x.prepend();
    x.commit();
    if (change === 'rounding') expect(x.scroll(x.screen.y + 0.001, 101)).toBe(true);
    if (change === 'reader') expect(x.scroll(x.head.height + 16, 101)).toBe(true);
    for (const height of [324, 224]) {
      x.earlier.height = height;
      x.commit(102);
      if (change === 'reader') expect(x.y(x.earlier)).toBe(-16);
      else expect(x.y()).toBeCloseTo(before, 2);
    }
  });

  it('rejects stale layouts until the current native stamp hands off to a new drag', async () => {
    const x = await scrollingList();
    const { controller, screen, anchor } = x;
    const before = x.y();
    x.prepend();
    let time = 10;
    for (const [height, delta] of [
      [264, 200],
      [324, 60],
      [224, -100]
    ]) {
      x.earlier.height = height;
      x.layout();
      x.mountDelta();
      x.remember();
      expect(x.y()).toBe(before);
      if (delta > 0) {
        expect(x.scroll(x.logical() - delta, time, 0)).toBe(false);
        expect(x.scroll(x.logical() + 0.001, time + 10, 0)).toBe(false);
      }
      time += 160;
    }
    expect(controller.beginScrollInteraction('drag', 300, screen.y, anchor.stamp())).toBe(true);
    expect(x.scroll(screen.y - 100, 299)).toBe(false);
    expect(x.scroll(x.head.height + 16, 301)).toBe(true);
    expect(controller.endScrollInteraction('drag', 299)).toBe('ignore');
    expect(controller.beginScrollInteraction('drag', 298)).toBe(false);
    expect(controller.endScrollInteraction('drag', 302)).toBe('sync');
    x.earlier.height = 344;
    x.commit(303);
    expect(x.y(x.earlier)).toBe(-16);
  });
});

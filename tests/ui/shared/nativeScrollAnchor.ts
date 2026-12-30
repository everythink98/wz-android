import { jest } from '@jest/globals';
import { renderHook } from '@testing-library/react-native';
import type { FlashListProps } from '@shopify/flash-list';
import { RecyclerViewManager } from '@shopify/flash-list/dist/recyclerview/RecyclerViewManager';
import * as measureLayout from '@shopify/flash-list/dist/recyclerview/utils/measureLayout';
import {
  useRecyclerViewController,
  type ScrollCorrectionStamp
} from '@shopify/flash-list/dist/recyclerview/hooks/useRecyclerViewController';

export function scrollStamp(cycleId: number, requestId: number, correction = 0): ScrollCorrectionStamp {
  return { cycleId, requestId, correction, viewportLength: 300 };
}

/** Represents the layout a test's native scroll view has mounted and the numbers its events report. */
function createNativeScrollAnchor(move: (delta: number) => void = () => {}) {
  type Commit = ReturnType<typeof useRecyclerViewController>['commitScrollAnchor'];
  const owner = {};
  let position = 0;
  let requestId = 0;
  let onCommit: Commit | undefined;
  return {
    ref: {
      current: {
        scrollBy(delta: number, id: number) {
          move(delta);
          position += delta;
          requestId = id;
          onCommit?.(owner, { position, requestId });
        }
      }
    },
    connect(controller: Pick<ReturnType<typeof useRecyclerViewController>, 'commitScrollAnchor'>) {
      onCommit = controller.commitScrollAnchor;
      onCommit(owner, { position, requestId });
    },
    get requestId() {
      return requestId;
    },
    stamp(id = requestId) {
      return scrollStamp(1, id);
    }
  };
}

type Scroller = { scrollTo: (options: { y: number; animated?: boolean }) => void; scrollToEnd?: () => void };

export function useScrollController<T>(
  manager: RecyclerViewManager<T>,
  scroller: Scroller | null,
  anchorRef: Parameters<typeof useRecyclerViewController>[3] = { current: null }
) {
  return useRecyclerViewController(
    manager,
    null,
    { current: scroller } as unknown as Parameters<typeof useRecyclerViewController>[2],
    anchorRef
  );
}

type ScrollManager = Pick<
  RecyclerViewManager<unknown>,
  'getWindowSize' | 'getDataLength' | 'getMaxScrollOffset' | 'getAbsoluteLastScrollOffset'
>;

// Only use synchronous commits when anchor mounting itself is not under test.
export async function mountScroller(
  manager: ScrollManager,
  scroller: Scroller | null,
  scrollBy?: (delta: number) => void
) {
  const nativeAnchor = createNativeScrollAnchor(scrollBy);
  const hook = await renderHook(() =>
    useScrollController(manager as RecyclerViewManager<unknown>, scroller, nativeAnchor.ref)
  );
  nativeAnchor.connect(hook.result.current);
  return { hook, nativeAnchor };
}

type Viewport = { width: number; height: number };

// Keep FlashList's own render and frame scheduling. Only supply the missing native measurements.
export function mockListMeasurements(viewport: Viewport, rowHeight: number) {
  const origin = { x: 0, y: 0, width: viewport.width };
  jest.spyOn(measureLayout, 'measureParentSize').mockImplementation(() => ({ ...viewport }));
  jest.spyOn(measureLayout, 'measureFirstChildLayout').mockImplementation(() => ({ ...origin, height: 0 }));
  jest.spyOn(measureLayout, 'measureItemLayout').mockImplementation(() => ({ ...origin, height: rowHeight }));
}

export function createListManager<T>(props: FlashListProps<T>, viewport: Viewport, firstItemOffset = 0) {
  const manager = new RecyclerViewManager(props);
  // FlashList applies drawDistance during updateProps, including on the initial render.
  manager.updateProps(props);
  manager.updateLayoutParams(viewport, firstItemOffset);
  manager.processDataUpdate();
  return manager;
}

export function layoutRows<T>(props: FlashListProps<T>, viewport: Viewport, rowHeight: number, firstItemOffset = 0) {
  const manager = createListManager(props, viewport, firstItemOffset);
  const rows = props.data ?? [];
  manager.modifyChildrenLayout(
    rows.map((_, index) => ({ index, dimensions: { width: viewport.width, height: rowHeight } })),
    rows.length
  );
  return manager;
}

export function growFirstRow<T>(manager: RecyclerViewManager<T>, delta: number) {
  const { width, height } = manager.getLayout(0);
  manager.modifyChildrenLayout([{ index: 0, dimensions: { width, height: height + delta } }], manager.getDataLength());
}

type MeasuredRow = { key: string; height: number };

export function measuredList(
  readProps: () => {
    data: MeasuredRow[];
    maintainVisibleContentPosition: FlashListProps<MeasuredRow>['maintainVisibleContentPosition'];
  },
  height: number,
  firstItemOffset = 0
) {
  const props = () => ({
    ...readProps(),
    keyExtractor: (row: MeasuredRow) => row.key,
    renderItem: () => null
  });
  const manager = createListManager(props(), { width: 320, height }, firstItemOffset);
  const measure = () => {
    const { data } = readProps();
    return manager.modifyChildrenLayout(
      data.map(({ height }, index) => ({ index, dimensions: { width: 320, height } })),
      data.length
    );
  };
  measure();
  manager.isFirstPaintOnUiComplete = true;
  function updateRows() {
    manager.updateProps(props());
    manager.processDataUpdate();
  }
  function mount(scrollBy: (delta: number) => void, scroller: Scroller | null = null) {
    return mountScroller(manager, scroller, scrollBy);
  }
  return { manager, measure, updateRows, mount };
}

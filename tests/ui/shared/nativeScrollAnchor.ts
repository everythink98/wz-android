import { renderHook } from '@testing-library/react-native';
import { RecyclerViewManager } from '@shopify/flash-list/dist/recyclerview/RecyclerViewManager';
import {
  useRecyclerViewController,
  type ScrollCorrectionStamp
} from '@shopify/flash-list/dist/recyclerview/hooks/useRecyclerViewController';

/** Represents the layout a test's native scroll view has mounted and the numbers its events report. */
export function createNativeScrollAnchor(move: (delta: number) => void = () => {}) {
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
    stamp(id = requestId, options: Partial<Omit<ScrollCorrectionStamp, 'requestId'>> = {}): ScrollCorrectionStamp {
      return { cycleId: 1, requestId: id, viewportLength: 300, correction: 0, ...options };
    }
  };
}

type ScrollManager = Pick<
  RecyclerViewManager<unknown>,
  'getWindowSize' | 'getDataLength' | 'getMaxScrollOffset' | 'getAbsoluteLastScrollOffset'
>;

// Drive the real controller with the layout and native callbacks under test.
export async function mountScroller(
  manager: ScrollManager,
  scroller: null | { scrollTo: (options: { y: number; animated?: boolean }) => void; scrollToEnd?: () => void },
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

type MeasuredRow = { key: string; height: number };

export function measuredList(
  readRows: () => MeasuredRow[],
  shouldAnchorItem: ((row: MeasuredRow, index: number) => boolean) | undefined,
  height: number,
  firstItemOffset = 0
) {
  const props = () => ({
    data: readRows(),
    keyExtractor: (row: MeasuredRow) => row.key,
    renderItem: () => null,
    maintainVisibleContentPosition: shouldAnchorItem ? { shouldAnchorItem } : undefined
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
  manager.isFirstPaintOnUiComplete = true;
  function updateRows() {
    manager.updateProps(props());
    manager.processDataUpdate();
  }
  function mount(scrollBy: (delta: number) => void, scroller: Parameters<typeof mountScroller>[1] = null) {
    return mountScroller(manager, scroller, scrollBy);
  }
  return { manager, measure, updateRows, mount };
}

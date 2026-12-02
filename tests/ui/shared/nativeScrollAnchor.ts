import type {
  ScrollCorrectionStamp,
  useRecyclerViewController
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

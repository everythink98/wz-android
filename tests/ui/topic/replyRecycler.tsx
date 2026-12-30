import { expect } from '@jest/globals';
import type { FlashListProps } from '@shopify/flash-list';
import { createListManager, mountScroller } from '../shared/nativeScrollAnchor';
import { act } from '../render';

export function prepareReplyRecycler<T>(props: FlashListProps<T>, heightFor: (row: T) => number, firstIndex: number) {
  const manager = createListManager(props, { width: 320, height: 800 });
  const measure = () => {
    const rows = manager.props.data!;
    return manager.modifyChildrenLayout(
      [...manager.getRenderStack().values()].map(({ index }) => ({
        index,
        dimensions: { width: 320, height: heightFor(rows[index]!) }
      })),
      rows.length
    );
  };
  for (let pass = 0; pass < 12 && !manager.getIsFirstLayoutComplete(); pass++) measure();
  expect(manager.getIsFirstLayoutComplete()).toBe(true);
  manager.isFirstPaintOnUiComplete = true;
  const scroll = { offset: manager.getLayout(firstIndex).y + 16 };
  manager.updateScrollOffset(scroll.offset);
  measure();
  async function mount() {
    const { hook, nativeAnchor } = await mountScroller(
      manager,
      {
        scrollTo({ y }) {
          scroll.offset = y;
        }
      },
      (delta) => {
        scroll.offset += delta;
      }
    );
    await act(() => hook.result.current.computeFirstVisibleIndexForOffsetCorrection());
    async function settle(check: (stage: string) => void) {
      for (let pass = 1; pass <= 6; pass++) {
        let needsLayout = false;
        await act(() => {
          needsLayout = measure();
        });
        check(`measure-${pass}`);
        if (needsLayout) continue;
        await act(() => hook.result.current.applyOffsetCorrection());
        check(`correction-${pass}`);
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
        check(`native-ack-${pass}`);
        expect(hook.result.current.getPendingScroll()).toBeUndefined();
        return;
      }
      throw new Error('Recycler did not settle after six layout passes');
    }
    return { hook, settle };
  }
  return { manager, scroll, measure, mount };
}

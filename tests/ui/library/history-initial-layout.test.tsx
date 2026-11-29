import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { act, render } from '@testing-library/react-native';
import { FlashList } from '@shopify/flash-list';
import { Text } from 'react-native';

jest.mock('@shopify/flash-list/dist/recyclerview/utils/measureLayout', () => ({
  ...jest.requireActual<typeof import('@shopify/flash-list/dist/recyclerview/utils/measureLayout')>(
    '@shopify/flash-list/dist/recyclerview/utils/measureLayout'
  ),
  measureParentSize: () => ({ width: 360, height: 595 }),
  measureFirstChildLayout: () => ({ x: 0, y: 0, width: 360, height: 0 }),
  measureItemLayout: () => ({ x: 0, y: 0, width: 360, height: 100 })
}));

const history = Array.from({ length: 12 }, (_, index) => `记录 ${index}`);

function mockDisplayFrames() {
  const callbacks = new Map<number, FrameRequestCallback>();
  let next = 0;
  jest.spyOn(global, 'requestAnimationFrame').mockImplementation((callback) => {
    const id = ++next;
    callbacks.set(id, callback);
    return id;
  });
  jest.spyOn(global, 'cancelAnimationFrame').mockImplementation((id) => {
    if (typeof id === 'number') callbacks.delete(id);
  });
  return callbacks;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('Android history opening layout', () => {
  it('paces visible history rows across display frames then publishes the completed viewport', async () => {
    const callbacks = mockDisplayFrames();
    const renderedItems = new Set<string>();
    const onLoad = jest.fn();
    const viewport = (records: string[]) => (
      <FlashList
        data={records}
        drawDistance={0}
        maintainVisibleContentPosition={{ disabled: true }}
        staggerInitialLayout
        onLoad={onLoad}
        renderItem={({ item }) => {
          renderedItems.add(item);
          return <Text>{item}</Text>;
        }}
      />
    );
    const view = await render(viewport([]));
    try {
      await view.rerender(viewport(history));
      expect(renderedItems.size).toBeGreaterThan(0);
      expect(renderedItems.size).toBeLessThan(6);
      expect(onLoad).not.toHaveBeenCalled();
      for (let frame = 1; frame <= 8 && callbacks.size && !onLoad.mock.calls.length; frame++) {
        const currentFrame = [...callbacks.values()];
        callbacks.clear();
        await act(async () => {
          currentFrame.forEach((callback) => callback((frame * 1000) / 120));
        });
      }
      expect(onLoad).toHaveBeenCalledTimes(1);
      expect(view.getByText('记录 0')).toBeTruthy();
      expect(view.getByText('记录 5')).toBeTruthy();
    } finally {
      await view.unmount();
    }
  });

  it('cancels a pending initial layout when history immediately closes', async () => {
    const callbacks = mockDisplayFrames();
    const view = await render(
      <FlashList
        data={history}
        drawDistance={0}
        maintainVisibleContentPosition={{ disabled: true }}
        staggerInitialLayout
        renderItem={({ item }) => <Text>{item}</Text>}
      />
    );
    const frameIds = [...callbacks.keys()];
    expect(view.queryByText('记录 3')).toBeNull();
    expect(frameIds).toHaveLength(1);
    await view.unmount();
    expect(global.cancelAnimationFrame).toHaveBeenCalledWith(frameIds[0]);
    expect(callbacks.has(frameIds[0])).toBe(false);
  });
});

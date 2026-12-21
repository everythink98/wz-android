import React from 'react';
import * as ReactNative from 'react-native';
import { AppState, BackHandler, DeviceEventEmitter, Dimensions, Keyboard, StyleSheet, Text } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { presetNativeTag } from '../nativeHostMocks';
import { act, fireEvent, render, within } from '../render';
import { ComposerBottomSheet } from '@/ui/sheets/ComposerBottomSheet';
import { layoutEvent } from '../../helpers/nativeEvents';

const mockKeyboard = { height: { value: 0 }, state: { value: 0 } };
const mockWindowKeyboard = { height: { value: 0 }, progress: { value: 0 } };
const mockKeyboardState = { UNKNOWN: 0, OPENING: 1, OPEN: 2, CLOSING: 3, CLOSED: 4 } as const;
let mockTopInset = 0;
const mockFrames = new Set<() => void>();
let mockQueuedUI: (() => void)[] | null = null;
const mockAnimatedStyles = new Set<() => Record<string, unknown>>();
let mockHoldAnimations = false;
const mockAnimations: { finish: () => void; deliverQueuedCallback: () => void }[] = [];
let mockKeyboardSubscriptions = 0;
jest.mock('react-native-keyboard-controller', () => ({
  ...require('../keyboardControllerMock').default,
  useKeyboardContext: () => ({ reanimated: mockWindowKeyboard }),
  useAnimatedKeyboard: () => {
    (require('react') as typeof React).useEffect(() => {
      mockKeyboardSubscriptions += 1;
      return () => {
        mockKeyboardSubscriptions -= 1;
      };
    }, []);
    return mockKeyboard;
  }
}));
jest.mock('react-native-reanimated', () =>
  require('../reanimatedMock').createReanimatedMock({
    directRunners: {
      runOnUI:
        (callback: (...args: unknown[]) => unknown) =>
        (...args: unknown[]) => {
          if (mockQueuedUI) mockQueuedUI.push(() => callback(...args));
          else callback(...args);
        }
    },
    overrides: {
      cancelAnimation: () => undefined,
      withTiming: (animationTarget: number, _config: unknown, callback?: (finished: boolean) => void) => ({
        animationTarget,
        callback
      })
    },
    plainComponents: true,
    sharedValue: (value: unknown) => ({
      value,
      get() {
        return this.value;
      },
      set(next: unknown) {
        if (next && typeof next === 'object' && 'animationTarget' in next) {
          const animation = next as { animationTarget: unknown; callback?: (finished: boolean) => void };
          const finish = () => {
            this.value = animation.animationTarget;
            animation.callback?.(true);
          };
          if (mockHoldAnimations)
            mockAnimations.push({ finish, deliverQueuedCallback: () => animation.callback?.(true) });
          else finish();
        } else this.value = next;
      }
    }),
    trackAnimatedReactions: {
      initialPrevious: undefined,
      refPrevious: false,
      register: (frame: () => void) => {
        mockFrames.add(frame);
        return () => {
          mockFrames.delete(frame);
        };
      }
    },
    trackAnimatedStyles: () => mockAnimatedStyles,
    useEvent: true
  })
);
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<typeof import('react-native-safe-area-context')>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: mockTopInset, bottom: 24, left: 0, right: 0 })
}));

function fixedGeometry() {
  return [...mockAnimatedStyles].map((style) => style()).findLast((style) => Array.isArray(style.transform)) as {
    display: 'flex' | 'none';
    height: number;
    maxHeight?: number;
    transform: { translateY: number }[];
    paddingBottom: number;
    bottom?: number;
  };
}

function fixedBottom(nativeHeight = fixedGeometry().height) {
  const geometry = fixedGeometry();
  const layoutBottom = geometry.bottom === 0 ? Dimensions.get('window').height : nativeHeight;
  return geometry.transform[0]!.translateY + layoutBottom;
}

function editorSheet(props: Partial<React.ComponentProps<typeof ComposerBottomSheet>> = {}) {
  return (
    <ComposerBottomSheet dark={false} fixedContent visible onOpenChange={() => {}} {...props}>
      {props.children ?? ((focus) => <Text testID="retained-editor">{`focus=${focus}`}</Text>)}
    </ComposerBottomSheet>
  );
}

async function renderPickerSheet(fixedContent = true) {
  let settle!: () => Promise<void>;
  const sheet = (visible: boolean) =>
    editorSheet({
      fixedContent,
      visible,
      children: (_focus, wait) => {
        settle = wait;
        return <Text>正文</Text>;
      }
    });
  const view = await render(sheet(true));
  if (!fixedContent)
    await fireEvent(view.getByTestId('composer-bottom-sheet-content'), 'layout', layoutEvent(400, 208));
  return { view, settle: () => settle(), close: () => view.rerender(sheet(false)) };
}

function queueFrames() {
  const frames: FrameRequestCallback[] = [];
  jest.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => frames.push(callback));
  const flush = () => frames.splice(0).forEach((callback) => callback(0));
  const advance = () =>
    act(() => {
      mockFrames.forEach((update) => update());
      flush();
    });
  return { advance, flush };
}

function keyboardFrame(height: number, state: number) {
  mockKeyboard.state.value = state;
  mockKeyboard.height.value = height;
  mockFrames.forEach((update) => update());
}

function finishAnimations() {
  return act(() => mockAnimations.splice(0).forEach((animation) => animation.finish()));
}

async function renderWithAppState(keyboardVisible: boolean) {
  const visible = jest.spyOn(Keyboard, 'isVisible').mockReturnValue(keyboardVisible);
  const prior = jest.mocked(AppState.addEventListener).mock.calls.length;
  const view = await render(editorSheet());
  const change = jest
    .mocked(AppState.addEventListener)
    .mock.calls.slice(prior)
    .findLast(([event]) => event === 'change')?.[1];
  expect(change).toBeDefined();
  return { view, visible, change: change!, bottom: fixedBottom() };
}

async function acknowledgeKeyboardHidden(view: Awaited<ReturnType<typeof render>>) {
  const command = jest
    .mocked(ReactNative.UIManager.dispatchViewManagerCommand)
    .mock.calls.findLast(([, name]) => name === 'hideKeyboard');
  if (!command) throw new Error('Expected an Android keyboard hide command.');
  const [tag, , args] = command;
  if (!args) throw new Error('Expected an Android keyboard request ID.');
  expect(tag).toEqual(expect.any(Number));
  expect(args).toEqual([expect.any(Number)]);
  await fireEvent(view.getByTestId('composer-bottom-sheet'), 'keyboardHidden', {
    nativeEvent: { requestId: args[0], success: true }
  });
}

describe('Composer native keyboard viewport', () => {
  const native = require('react-native') as typeof ReactNative;
  const findNodeHandle = native.findNodeHandle;
  beforeEach(() => {
    jest
      .spyOn(native, 'findNodeHandle')
      .mockImplementation((component) => presetNativeTag(component) ?? findNodeHandle(component));
    mockKeyboard.height.value = 0;
    mockWindowKeyboard.height.value = 0;
    mockWindowKeyboard.progress.value = 0;
    mockTopInset = 0;
    mockKeyboard.state.value = mockKeyboardState.CLOSED;
    mockQueuedUI = null;
    mockHoldAnimations = false;
    mockAnimations.length = 0;
    mockAnimatedStyles.clear();
    jest.mocked(ReactNative.UIManager.dispatchViewManagerCommand).mockClear();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  it('positions a newly opened sheet above an already visible keyboard', async () => {
    mockKeyboard.state.value = mockKeyboardState.UNKNOWN;
    mockWindowKeyboard.height.value = -312;
    mockWindowKeyboard.progress.value = 1;
    await render(editorSheet());
    expect(fixedBottom() - fixedGeometry().paddingBottom).toBe(Dimensions.get('window').height - 312);
  });
  it.each([
    { fixedContent: true, presentation: 'sheet', measuredHeight: 0 },
    { fixedContent: true, presentation: 'fullscreen', measuredHeight: 0 },
    { fixedContent: false, presentation: 'sheet', measuredHeight: 208 },
    { fixedContent: false, presentation: 'sheet', measuredHeight: 1000 },
    { fixedContent: false, presentation: 'fullscreen', measuredHeight: 1000 }
  ] as const)(
    'acknowledges the actual $presentation panel at its no-IME height (fixed=$fixedContent, content=$measuredHeight)',
    async ({ fixedContent, presentation, measuredHeight }) => {
      const platform = jest.replaceProperty(ReactNative.Platform, 'OS', 'android');
      const handle = jest.spyOn(native, 'findNodeHandle').mockReturnValue(73);
      const dispatch = jest.spyOn(native.UIManager, 'dispatchViewManagerCommand').mockImplementation(() => undefined);
      let mounts = 0;
      let settle!: () => Promise<void>;
      function Editor() {
        const [instance] = React.useState(() => ++mounts);
        return <Text>{`editor ${instance}`}</Text>;
      }
      const sheet = (visible = true) =>
        editorSheet({
          fixedContent,
          presentation,
          visible,
          children: (_focus, wait) => {
            settle = wait;
            return <Editor />;
          }
        });
      try {
        mockKeyboard.height.value = 336;
        mockKeyboard.state.value = mockKeyboardState.OPEN;
        const view = await render(sheet());
        if (!fixedContent) {
          await fireEvent(
            view.getByTestId('composer-bottom-sheet-content'),
            'layout',
            layoutEvent(400, measuredHeight)
          );
        }
        const windowHeight = Dimensions.get('window').height;
        const availableHeight = Math.max(320, windowHeight - 24);
        const sheetHeight =
          Math.min(
            Math.round(availableHeight * 0.75),
            Math.max(360, Math.min(480, Math.round(availableHeight * 0.52)))
          ) + 24;
        const expectedHeight = fixedContent
          ? presentation === 'fullscreen'
            ? windowHeight
            : Math.min(windowHeight, sheetHeight)
          : Math.min(measuredHeight, Math.round(availableHeight * (presentation === 'fullscreen' ? 1 : 0.75))) + 24;
        const panel = view.getByTestId('composer-bottom-sheet');
        expect(panel).toHaveProp('onKeyboardHidden', expect.any(Function));
        expect(panel).toHaveProp('enabled', true);
        expect(panel).toHaveProp('hiddenLayoutHeight', expectedHeight);
        expect(
          within(panel).queryByTestId('composer-bottom-sheet-backdrop', { includeHiddenElements: true })
        ).toBeNull();
        for (const height of [160, 21, 0]) {
          mockKeyboard.height.value = height;
          mockKeyboard.state.value = height ? mockKeyboardState.CLOSING : mockKeyboardState.CLOSED;
          await view.rerender(sheet());
          expect(view.getByTestId('composer-bottom-sheet')).toBe(panel);
          expect(panel).toHaveProp('hiddenLayoutHeight', expectedHeight);
          expect(fixedBottom() - fixedGeometry().paddingBottom).toBe(windowHeight - Math.max(height, 24));
        }
        expect(mounts).toBe(1);
        const waiting = settle();
        const rejected = expect(waiting).rejects.toThrow('键盘尚未收起');
        expect(dispatch).toHaveBeenCalledWith(73, 'hideKeyboard', [1]);
        await fireEvent(panel, 'keyboardHidden', { nativeEvent: { requestId: 1, success: false } });
        await rejected;
        await view.rerender(sheet(false));
        expect(view.getByTestId('composer-bottom-sheet', { includeHiddenElements: true })).toHaveProp('enabled', false);
        expect(view.getByTestId('composer-bottom-sheet', { includeHiddenElements: true })).toHaveProp(
          'importantForAccessibility',
          'no-hide-descendants'
        );
        expect(mounts).toBe(1);
      } finally {
        dispatch.mockRestore();
        handle.mockRestore();
        platform.restore();
      }
    }
  );
  it('creates the editor only on its first visible presentation and retains it through close and route changes', async () => {
    let mounts = 0;
    function Editor() {
      const [instance] = React.useState(() => ++mounts);
      return <Text>编辑器实例 {instance}</Text>;
    }
    const sheet = (visible: boolean, active = true) => editorSheet({ visible, active, children: () => <Editor /> });
    const view = await render(sheet(false));
    expect(view.queryByText(/编辑器实例/, { includeHiddenElements: true })).toBeNull();
    await view.rerender(sheet(true, false));
    expect(view.queryByText(/编辑器实例/, { includeHiddenElements: true })).toBeNull();
    await view.rerender(sheet(true));
    expect(view.getByText('编辑器实例 1')).toBeTruthy();
    await view.rerender(sheet(false));
    expect(view.getByText('编辑器实例 1', { includeHiddenElements: true })).toBeTruthy();
    await view.rerender(sheet(true, false));
    await view.rerender(sheet(true));
    expect(view.getByText('编辑器实例 1')).toBeTruthy();
    expect(mounts).toBe(1);
  });
  it('positions the fixed editor from the current IME frame before any reaction or layout callback runs', async () => {
    await render(editorSheet());
    const closed = fixedGeometry();
    expect(closed).toBeDefined();
    const bottom = fixedBottom();
    // Deliberately do not flush reactions: drawing can precede those mappers.
    mockKeyboard.height.value = 300;
    mockKeyboard.state.value = mockKeyboardState.CLOSING;
    const closing = fixedGeometry();
    expect(fixedBottom() - closing.paddingBottom).toBe(bottom - 300);
    expect(closing.paddingBottom).toBe(24);
    mockKeyboard.height.value = 0;
    mockKeyboard.state.value = mockKeyboardState.CLOSED;
    const restored = fixedGeometry();
    expect(fixedBottom()).toBe(bottom);
    expect(restored.paddingBottom).toBe(24);
  });
  it.each(['sheet', 'fullscreen'] as const)(
    'retains the %s navigation background through the last IME frames without moving the footer',
    async (presentation) => {
      await render(editorSheet({ presentation }));
      const windowBottom = Dimensions.get('window').height;
      const closedFooter = fixedBottom() - fixedGeometry().paddingBottom;
      for (const height of [24, 20, 12, 4, 0]) {
        mockKeyboard.height.value = height;
        mockKeyboard.state.value = height ? mockKeyboardState.CLOSING : mockKeyboardState.CLOSED;
        expect(fixedBottom() - fixedGeometry().paddingBottom).toBe(closedFooter);
        // The IME can stop painting its navigation region before its inset reaches zero.
        expect(fixedBottom()).toBe(windowBottom);
      }
    }
  );
  it.each(['sheet', 'fullscreen'] as const)(
    'keeps the %s bottom attached to the IME when the new native height arrives a frame late',
    async (presentation) => {
      mockKeyboard.height.value = 300;
      mockKeyboard.state.value = mockKeyboardState.CLOSING;
      await render(editorSheet({ presentation }));
      let nativeHeight = fixedGeometry().height;
      const windowBottom = Dimensions.get('window').height;
      for (const height of [160, 80, 24, 20, 12, 4, 0]) {
        mockKeyboard.height.value = height;
        // Transform can update before Fabric applies the newly requested layout height.
        expect(fixedBottom(nativeHeight) - fixedGeometry().paddingBottom).toBe(windowBottom - Math.max(height, 24));
        nativeHeight = fixedGeometry().height;
        expect(fixedBottom(nativeHeight) - fixedGeometry().paddingBottom).toBe(windowBottom - Math.max(height, 24));
      }
    }
  );
  it('keeps the editor content height stable while the navigation inset returns below the sheet', async () => {
    await render(editorSheet());
    const closed = fixedGeometry();
    const contentHeight = closed.height - closed.paddingBottom;
    const bottom = fixedBottom();
    // The WebView cannot resize its HTML toolbar in the same native IME frame.
    // Restore the safe-area outside that content instead of squeezing it.
    for (const height of [80, 24, 20, 12, 4, 0]) {
      mockKeyboard.height.value = height;
      mockKeyboard.state.value = height ? mockKeyboardState.CLOSING : mockKeyboardState.CLOSED;
      const frame = fixedGeometry();
      expect(frame.height - frame.paddingBottom).toBe(contentHeight);
      expect(fixedBottom() - frame.paddingBottom).toBe(bottom - Math.max(height, 24));
    }
  });
  it('retains the editor and suspends drawing and keyboard subscription only after closing completes', async () => {
    const view = await render(editorSheet({ visible: false }));
    expect(mockKeyboardSubscriptions).toBe(0);
    mockHoldAnimations = true;
    await view.rerender(editorSheet({ visible: true }));
    const editor = view.getByTestId('retained-editor');
    expect(mockKeyboardSubscriptions).toBe(1);
    expect(fixedGeometry().display ?? 'flex').toBe('flex');
    expect(view.getByText('focus=0')).toBeTruthy();
    await finishAnimations();
    expect(view.getByText('focus=1')).toBeTruthy();
    expect(view.getByTestId('retained-editor')).toBe(editor);
    await act(() => keyboardFrame(200, mockKeyboardState.OPEN));
    expect(view.getByText('focus=1')).toBeTruthy();
    await view.rerender(editorSheet({ visible: false }));
    expect(mockKeyboardSubscriptions).toBe(1);
    expect(fixedGeometry().display ?? 'flex').toBe('flex');
    await finishAnimations();
    expect(mockKeyboardSubscriptions).toBe(0);
    expect(fixedGeometry().display).toBe('none');
    expect(view.getByTestId('retained-editor', { includeHiddenElements: true })).toBe(editor);
    await view.rerender(editorSheet({ visible: true }));
    expect(fixedGeometry().display ?? 'flex').toBe('flex');
    await finishAnimations();
    expect(view.getByTestId('retained-editor')).toBe(editor);
    expect(view.getByText('focus=2')).toBeTruthy();
    expect(mockKeyboardSubscriptions).toBe(1);
  });
  it('ignores a fixed-panel close completion queued before a rapid reopening', async () => {
    const view = await render(editorSheet({ visible: true }));
    expect(view.getByText('focus=1')).toBeTruthy();
    mockHoldAnimations = true;
    await view.rerender(editorSheet({ visible: false }));
    const closing = mockAnimations.splice(0);
    await view.rerender(editorSheet({ visible: true }));
    await finishAnimations();
    await act(() => closing.forEach((animation) => animation.deliverQueuedCallback()));
    expect(view.getByText('focus=2')).toBeTruthy();
    expect(mockKeyboardSubscriptions).toBe(1);
    expect(view.getByTestId('composer-bottom-sheet')).toHaveProp('pointerEvents', 'auto');
    expect(fixedGeometry().display ?? 'flex').toBe('flex');
  });
  it('keeps the current closing subscription when an earlier close callback arrives after reopening', async () => {
    const view = await render(editorSheet({ visible: true }));
    mockHoldAnimations = true;
    await view.rerender(editorSheet({ visible: false }));
    const oldClose = mockAnimations.splice(0);
    await view.rerender(editorSheet({ visible: true }));
    mockAnimations.splice(0);
    await view.rerender(editorSheet({ visible: false }));
    const currentClose = mockAnimations.splice(0);

    await act(() => oldClose.forEach((animation) => animation.deliverQueuedCallback()));
    expect(mockKeyboardSubscriptions).toBe(1);

    await act(() => currentClose.forEach((animation) => animation.finish()));
    expect(mockKeyboardSubscriptions).toBe(0);
  });

  it('does not dismiss unrelated keyboard focus on initial mount or after the panel exit', async () => {
    const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => undefined);
    const view = await render(editorSheet({ visible: false }));
    expect(dismiss).not.toHaveBeenCalled();
    await view.rerender(editorSheet({ visible: true }));
    mockHoldAnimations = true;
    await view.rerender(editorSheet({ visible: false }));
    const host = view.getByTestId('composer-bottom-sheet', { includeHiddenElements: true });
    expect(host).toHaveProp('pointerEvents', 'none');
    expect(host).toHaveProp('enabled', false);
    expect(host).toHaveProp('dismissOnDisable', true);
    await finishAnimations();
    expect(dismiss).not.toHaveBeenCalled();
  });
  it('keeps fullscreen and return geometry on the same editor without repeating initial focus', async () => {
    const host = (presentation: 'sheet' | 'fullscreen', active = true) => editorSheet({ presentation, active });
    const view = await render(host('sheet'));
    const editor = view.getByTestId('retained-editor');
    const sheetHeight = fixedGeometry().height;
    const bottom = fixedBottom();
    await view.rerender(host('fullscreen'));
    expect(fixedGeometry().height).toBeGreaterThan(sheetHeight);
    expect(fixedBottom() - fixedGeometry().height).toBe(0);
    expect(fixedBottom()).toBe(bottom);
    mockKeyboard.height.value = 300;
    expect(fixedBottom() - fixedGeometry().height).toBe(0);
    expect(fixedBottom()).toBe(bottom - 276);
    await view.rerender(host('sheet'));
    expect(view.getByText('focus=1')).toBeTruthy();
    expect(view.getByTestId('retained-editor')).toBe(editor);
    await view.rerender(host('sheet', false));
    await view.rerender(host('sheet'));
    expect(view.getByText('focus=1')).toBeTruthy();
    expect(view.getByTestId('retained-editor')).toBe(editor);
  });
  it('preserves fullscreen and focus when a closing editor returns after a failed snapshot', async () => {
    const change = jest.fn();
    const sheet = (dismissing: boolean, presentation: 'sheet' | 'fullscreen') =>
      editorSheet({ dismissing, presentation, onPresentationChange: change });
    const view = await render(sheet(false, 'sheet'));
    await view.rerender(sheet(false, 'fullscreen'));
    expect(view.getByText('focus=1')).toBeTruthy();
    change.mockClear();
    await view.rerender(sheet(true, 'fullscreen'));
    await view.rerender(sheet(false, 'fullscreen'));
    expect(change).not.toHaveBeenCalled();
    expect(view.getByText('focus=1')).toBeTruthy();
  });

  it('follows current IME closing frames after the fixed panel regains its Android window', async () => {
    jest.spyOn(ReactNative.Platform, 'Version', 'get').mockReturnValue(35);
    const view = await render(editorSheet());
    const bottom = fixedBottom();
    const insets = (epoch: number, focused: boolean, height: number) =>
      fireEvent(view.getByTestId('composer-bottom-sheet'), 'imeInsets', {
        nativeEvent: { focusEpoch: epoch, focused, bottom: height, keyboardBottom: height }
      });
    await insets(1, false, 0);
    await insets(2, true, 0);
    keyboardFrame(120, mockKeyboardState.OPENING);
    keyboardFrame(336, mockKeyboardState.OPEN);
    await insets(2, true, 336);
    keyboardFrame(260, mockKeyboardState.CLOSING);
    await insets(2, true, 0);
    expect(fixedBottom()).toBe(bottom - 236);
    keyboardFrame(0, mockKeyboardState.CLOSED);
    expect(fixedBottom()).toBe(bottom);
  });

  it('handles Back as keyboard, fullscreen, then controlled close without backdrop dismissal', async () => {
    let back!: () => boolean | null | undefined;
    jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_event, callback) => {
      back = () => callback({ type: 'hardwareBackPress', timeStamp: 0 });
      return { remove: jest.fn() };
    });
    const keyboardVisible = jest.spyOn(Keyboard, 'isVisible').mockReturnValue(true);
    const onPresentationChange = jest.fn();
    const onOpenChange = jest.fn();
    const host = (presentation: 'sheet' | 'fullscreen') =>
      editorSheet({ presentation, onOpenChange, onPresentationChange });
    const view = await render(host('fullscreen'));
    onPresentationChange.mockClear();
    expect(back()).toBe(true);
    expect(ReactNative.UIManager.dispatchViewManagerCommand).toHaveBeenCalledTimes(1);
    await acknowledgeKeyboardHidden(view);
    expect(onPresentationChange).not.toHaveBeenCalled();
    keyboardVisible.mockReturnValue(false);
    expect(back()).toBe(true);
    expect(onPresentationChange).toHaveBeenCalledWith('sheet');
    expect(onOpenChange).not.toHaveBeenCalled();
    await view.rerender(host('sheet'));
    expect(back()).toBe(true);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    const backdrop = view.getByTestId('composer-bottom-sheet-backdrop', { includeHiddenElements: true });
    expect(backdrop.props.onPress).toBeUndefined();
    expect(backdrop.props.onTouchEnd).toBeUndefined();
  });
  it.each(['fixed', 'dynamic'] as const)(
    'opens a picker only after the %s sheet and native IME closure survive another UI frame',
    async (kind) => {
      const { advance } = queueFrames();
      mockKeyboard.height.value = 336;
      mockKeyboard.state.value = mockKeyboardState.CLOSING;
      const { view, settle } = await renderPickerSheet(kind === 'fixed');
      const opened = jest.fn();
      const waiting = settle().then(opened);
      await act(() => DeviceEventEmitter.emit('keyboardDidHide', {}));
      expect(opened).not.toHaveBeenCalled();
      await acknowledgeKeyboardHidden(view);
      await advance();
      expect(opened).not.toHaveBeenCalled();
      mockKeyboard.height.value = 12;
      await advance();
      expect(opened).not.toHaveBeenCalled();
      mockKeyboard.height.value = 0;
      await advance();
      expect(opened).not.toHaveBeenCalled();
      mockKeyboard.state.value = mockKeyboardState.CLOSED;
      await advance();
      expect(opened).not.toHaveBeenCalled();
      await advance();
      await waiting;
      expect(opened).toHaveBeenCalledTimes(1);
    }
  );

  it('waits for the fixed panel opening animation before accepting a zero-height keyboard', async () => {
    mockHoldAnimations = true;
    const { advance } = queueFrames();
    const { view, settle } = await renderPickerSheet();
    const opened = jest.fn();
    const waiting = settle().then(opened);
    await acknowledgeKeyboardHidden(view);
    await advance();
    await advance();
    expect(opened).not.toHaveBeenCalled();
    await finishAnimations();
    await advance();
    expect(opened).not.toHaveBeenCalled();
    await advance();
    await waiting;
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it('allows a never-opened keyboard only after checking its zero-height viewport on the UI thread', async () => {
    const { flush } = queueFrames();
    mockKeyboard.state.value = mockKeyboardState.UNKNOWN;
    const { view, settle } = await renderPickerSheet();
    const opened = jest.fn();
    const waiting = settle().then(opened);
    expect(opened).not.toHaveBeenCalled();
    await acknowledgeKeyboardHidden(view);
    await act(flush);
    await waiting;
    expect(opened).toHaveBeenCalledTimes(1);
  });
  it('does not revive an unmounted picker wait when its queued UI work starts late', async () => {
    const frame = jest.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(1);
    const { view, settle } = await renderPickerSheet();
    try {
      mockQueuedUI = [];
      const waiting = settle();
      const rejected = expect(waiting).rejects.toThrow('编辑器已关闭');
      await acknowledgeKeyboardHidden(view);
      expect(mockQueuedUI).toHaveLength(1);
      await view.unmount();
      await rejected;
      frame.mockClear();
      await act(() => mockQueuedUI!.splice(0).forEach((callback) => callback()));
      expect(frame).not.toHaveBeenCalled();
    } finally {
      mockQueuedUI = null;
    }
  });

  it.each(['close', 'unmount', 'background', 'timeout'] as const)(
    'rejects a pending picker on %s instead of opening it',
    async (end) => {
      jest.useFakeTimers();
      const subscriptions = jest.mocked(AppState.addEventListener).mock.calls.length;
      try {
        mockKeyboard.state.value = mockKeyboardState.CLOSING;
        mockKeyboard.height.value = 336;
        const { view, settle, close } = await renderPickerSheet();
        const waiting = settle();
        const dispatch = jest.mocked(ReactNative.UIManager.dispatchViewManagerCommand);
        const [tag, command, args] = dispatch.mock.calls[0]!;
        expect(tag).toEqual(expect.any(Number));
        expect(command).toBe('hideKeyboard');
        expect(args).toEqual([1]);
        const rejected = expect(waiting).rejects.toThrow(
          end === 'timeout' ? '键盘尚未收起' : end === 'background' ? '页面已离开前台' : '编辑器已关闭'
        );
        if (end === 'close') await close();
        else if (end === 'unmount') await view.unmount();
        else if (end === 'background')
          await act(() =>
            jest
              .mocked(AppState.addEventListener)
              .mock.calls.slice(subscriptions)
              .forEach(([event, callback]) => {
                if (event === 'change') callback('background');
              })
          );
        else await act(() => jest.advanceTimersByTime(2500));
        await rejected;
        expect(dispatch).toHaveBeenCalledWith(tag, 'cancelHide', args);
      } finally {
        jest.useRealTimers();
      }
    }
  );
  it('keeps the navigation padding under the IME while placing the footer above it', async () => {
    const view = await render(editorSheet());
    const content = view.getByTestId('composer-bottom-sheet');
    expect(StyleSheet.flatten(content.props.style).paddingBottom).toBe(24);
    await act(() => {
      mockKeyboard.height.value = 300;
      mockFrames.forEach((frame) => frame());
    });
    expect(fixedGeometry().paddingBottom).toBe(24);
    expect(fixedBottom() - fixedGeometry().paddingBottom).toBe(Dimensions.get('window').height - 300);
    await act(() => {
      mockKeyboard.height.value = 0;
      mockFrames.forEach((frame) => frame());
    });
    expect([...mockAnimatedStyles].some((style) => style().paddingBottom === 24)).toBe(true);
  });
  it('focuses the measured dynamic editor once after an interrupted close', async () => {
    const view = await render(editorSheet({ visible: true, fixedContent: false }));
    expect(view.getByText('focus=0')).toBeTruthy();
    await fireEvent(view.getByTestId('composer-bottom-sheet-content'), 'layout', layoutEvent(400, 208));
    expect(view.getByText('focus=1')).toBeTruthy();
    mockHoldAnimations = true;
    await view.rerender(editorSheet({ visible: false, fixedContent: false }));
    const oldClose = mockAnimations.splice(0);
    await view.rerender(editorSheet({ visible: true, fixedContent: false }));
    await act(() => oldClose.forEach((animation) => animation.deliverQueuedCallback()));
    expect(view.getByText('focus=1')).toBeTruthy();
    await finishAnimations();
    expect(view.getByText('focus=2')).toBeTruthy();
    await act(() => mockFrames.forEach((frame) => frame()));
    expect(view.getByText('focus=2')).toBeTruthy();
  });
  it('resumes a retained reply or message sheet without a new focus intent or presentation reset', async () => {
    const onPresentationChange = jest.fn();
    const host = (active: boolean, visible = true) =>
      editorSheet({ active, visible, fixedContent: false, presentation: 'fullscreen', onPresentationChange });
    const view = await render(host(true));
    await fireEvent(view.getByTestId('composer-bottom-sheet-content'), 'layout', layoutEvent(400, 208));
    expect(view.getByText('focus=1')).toBeTruthy();
    onPresentationChange.mockClear();
    await view.rerender(host(false));
    expect(view.getByTestId('composer-bottom-sheet', { includeHiddenElements: true }).props.pointerEvents).toBe('none');
    await view.rerender(host(true));
    expect(view.getByText('focus=1')).toBeTruthy();
    expect(onPresentationChange).not.toHaveBeenCalled();
    await view.rerender(host(true, false));
    await view.rerender(host(true));
    expect(view.getByText('focus=2')).toBeTruthy();
  });
  it('lets native layout resize dynamic content before its measurement callback without repeating focus', async () => {
    const view = await render(editorSheet({ fixedContent: false }));
    const content = view.getByTestId('composer-bottom-sheet-content');
    expect(StyleSheet.flatten(content.props.style).flex).toBeUndefined();
    const editor = view.getByText('focus=0');
    for (const height of [208, 380, 260]) {
      // A measured height would hold the parent at the previous size for one
      // commit, clipping an opening toolbar or leaving space after it closes.
      expect(fixedGeometry().height).toBeUndefined();
      expect(fixedGeometry().maxHeight).toBe(
        Math.round(Math.max(320, Dimensions.get('window').height - 24) * 0.75) + 24
      );
      await fireEvent(content, 'layout', layoutEvent(400, height));
      expect(fixedGeometry().height).toBeUndefined();
      expect(view.getByText('focus=1')).toBe(editor);
    }
  });
  it('releases a dynamic keyboard subscription when closed before its first content measurement', async () => {
    const view = await render(editorSheet({ visible: true, fixedContent: false }));
    expect(mockKeyboardSubscriptions).toBe(1);
    await view.rerender(editorSheet({ visible: false, fixedContent: false }));
    expect(mockKeyboardSubscriptions).toBe(0);
  });
  it('keeps the dynamic keyboard subscription until the closing animation finishes', async () => {
    const view = await render(editorSheet({ visible: true, fixedContent: false }));
    await fireEvent(view.getByTestId('composer-bottom-sheet-content'), 'layout', layoutEvent(400, 208));
    mockHoldAnimations = true;
    await view.rerender(editorSheet({ visible: false, fixedContent: false }));
    expect(mockKeyboardSubscriptions).toBe(1);
    await finishAnimations();
    expect(mockKeyboardSubscriptions).toBe(0);
  });
  it.each([200, 2000])(
    'keeps dynamic content of height %i above the IME without deducting the navigation area twice',
    async (bodyHeight) => {
      const view = await render(
        editorSheet({ fixedContent: false, children: () => <Text style={{ height: bodyHeight }}>动态回复正文</Text> })
      );
      const windowHeight = Dimensions.get('window').height;
      const padding = StyleSheet.flatten(view.getByTestId('composer-bottom-sheet-content').props.style).paddingBottom;
      await fireEvent(
        view.getByTestId('composer-bottom-sheet-content'),
        'layout',
        layoutEvent(400, bodyHeight + padding)
      );
      const originalContentLimit = Math.round(Math.max(320, windowHeight - 24) * 0.75);
      expect(fixedGeometry().height).toBeUndefined();
      expect(fixedGeometry().maxHeight).toBe(originalContentLimit + 24);
      for (const keyboardHeight of [700, 300, 24, 12, 0]) {
        await act(() => {
          mockKeyboard.height.value = keyboardHeight;
          mockKeyboard.state.value = keyboardHeight ? mockKeyboardState.CLOSING : mockKeyboardState.CLOSED;
          mockFrames.forEach((update) => update());
        });
        const footerBottom = fixedBottom() - fixedGeometry().paddingBottom - padding;
        expect(footerBottom).toBe(windowHeight - Math.max(keyboardHeight, 24) - 8);
        if (keyboardHeight <= 24) expect(fixedBottom()).toBe(windowHeight);
      }
    }
  );
  it('moves the dynamic footer from the current IME frame before any viewport reaction or layout callback', async () => {
    const view = await render(
      editorSheet({ fixedContent: false, children: () => <Text style={{ height: 200 }}>动态回复正文</Text> })
    );
    const windowHeight = Dimensions.get('window').height;
    const content = view.getByTestId('composer-bottom-sheet-content');
    await fireEvent(content, 'layout', layoutEvent(400, 208));
    const footerBottom = () =>
      fixedBottom() - fixedGeometry().paddingBottom - StyleSheet.flatten(content.props.style).paddingBottom;
    for (const height of [300, 180, 24, 12, 0]) {
      mockKeyboard.height.value = height;
      mockKeyboard.state.value = height ? mockKeyboardState.CLOSING : mockKeyboardState.CLOSED;
      // Do not run the reaction that copies IME height into a separate viewport.
      expect(footerBottom()).toBe(windowHeight - Math.max(height, 24) - 8);
    }
  });
  it.each([false, true])('fits a sheet above a tall keyboard and below the status bar (fixed=%s)', async (fixed) => {
    mockTopInset = 32;
    const height = Dimensions.get('window').height;
    const keyboardHeight = height - 150;
    mockKeyboard.height.value = keyboardHeight;
    mockKeyboard.state.value = mockKeyboardState.OPEN;
    const view = await render(editorSheet({ fixedContent: fixed }));
    if (!fixed) await fireEvent(view.getByTestId('composer-bottom-sheet-content'), 'layout', layoutEvent(400, 800));
    const geometry = fixedGeometry();
    expect(fixedBottom() - (geometry.height ?? geometry.maxHeight!)).toBeGreaterThanOrEqual(mockTopInset);
    expect(fixedBottom() - geometry.paddingBottom).toBe(height - keyboardHeight);
  });

  it.each([true, false])(
    'recognizes a fresh IME after resume without requiring a foreground OPENING frame (%s)',
    async (closedFrame) => {
      jest.spyOn(ReactNative.Platform, 'Version', 'get').mockReturnValue(35);
      const { visible, view, change, bottom } = await renderWithAppState(false);
      // A split-screen Activity can pause and resume without losing window focus.
      await fireEvent(view.getByTestId('composer-bottom-sheet'), 'imeInsets', {
        nativeEvent: { bottom: 0, keyboardBottom: 0, focusEpoch: 3, focused: true }
      });
      await act(() => {
        mockKeyboard.state.value = mockKeyboardState.OPEN;
        mockKeyboard.height.value = 300;
        change('background');
        mockFrames.forEach((frame) => frame());
        if (closedFrame) {
          change('active');
          mockKeyboard.state.value = mockKeyboardState.CLOSED;
          mockKeyboard.height.value = 0;
        } else {
          mockKeyboard.state.value = mockKeyboardState.OPENING;
          mockKeyboard.height.value = 96;
        }
        mockFrames.forEach((frame) => frame());
        visible.mockReturnValue(true);
        if (!closedFrame) change('active');
        mockKeyboard.state.value = mockKeyboardState.OPEN;
        mockKeyboard.height.value = 280;
        mockFrames.forEach((frame) => frame());
      });
      expect(fixedBottom()).toBe(bottom);
      await fireEvent(view.getByTestId('composer-bottom-sheet'), 'imeInsets', {
        nativeEvent: { bottom: 280, keyboardBottom: 280, focusEpoch: 3, focused: true }
      });
      expect(fixedBottom()).toBe(bottom - 256);
      await fireEvent(view.getByTestId('composer-bottom-sheet'), 'imeInsets', {
        nativeEvent: { bottom: 0, keyboardBottom: 0, focusEpoch: 2, focused: false }
      });
      expect(fixedBottom()).toBe(bottom - 256);
    }
  );

  it('keeps the sheet at the bottom when a hidden keyboard reports stale IME height after an external Activity', async () => {
    const { view, change: onAppState, bottom } = await renderWithAppState(false);
    await act(() => keyboardFrame(300, mockKeyboardState.OPEN));
    expect(fixedBottom()).toBe(bottom - 276);
    await act(() => {
      onAppState('background');
      mockFrames.forEach((frame) => frame());
    });
    expect(view.getByTestId('composer-bottom-sheet').props.pointerEvents).toBe('auto');
    expect(fixedBottom()).toBe(bottom);
    await act(() => onAppState('active'));
    await act(() => mockFrames.forEach((frame) => frame()));
    expect(fixedBottom()).toBe(bottom);
    await act(() => keyboardFrame(0, mockKeyboardState.CLOSED));
    await act(() => keyboardFrame(300, mockKeyboardState.OPEN));
    expect(fixedBottom()).toBe(bottom);
    await act(() => keyboardFrame(100, mockKeyboardState.OPENING));
    expect(fixedBottom()).toBe(bottom - 76);
  });
  it('keeps a visible keyboard inset and clears it if the keyboard hides before app resume', async () => {
    const { visible, change: onAppState, bottom } = await renderWithAppState(true);
    await act(() => keyboardFrame(300, mockKeyboardState.OPEN));
    await act(() => {
      onAppState('background');
      mockFrames.forEach((frame) => frame());
    });
    expect(fixedBottom()).toBe(bottom - 276);
    visible.mockReturnValue(false);
    await act(() => {
      onAppState('active');
      mockFrames.forEach((frame) => frame());
    });
    expect(fixedBottom()).toBe(bottom);
  });
});

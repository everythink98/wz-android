import { describe, expect, it, jest } from '@jest/globals';
import { useState } from 'react';
import { AppState, Platform, StyleSheet, Text, TextInput } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { userPresent, recordUserInteraction } from '@/platform/network/userPresence';
import { AppButton } from '@/ui/controls/ButtonControls';
import { ModalSheetFrame, ModalSheetHeader } from '@/ui/controls/ModalSheetFrame';
import { NavigationBackdropProvider, NavigationBackdropTarget } from '@/ui/navigation/NavigationGlass';
import { hideAndroidKeyboard, showAndroidKeyboard } from '../androidKeyboard';
import { fireEvent, render, within } from '../render';

function DraftInput() {
  const [draft, setDraft] = useState('');
  return <TextInput testID="draft" value={draft} onChangeText={setDraft} />;
}

describe('ModalSheetFrame', () => {
  it.each([0, 24, 48])(
    'keeps its last control above a %s dp system bottom inset without adding it twice',
    async (bottom) => {
      const view = await render(
        <SafeAreaInsetsContext.Provider value={{ top: 0, right: 0, bottom, left: 0 }}>
          <ModalSheetFrame backdropLabel="关闭表单" visible onRequestClose={jest.fn()}>
            <AppButton label="确认" onPress={jest.fn()} />
          </ModalSheetFrame>
        </SafeAreaInsetsContext.Provider>
      );
      expect(StyleSheet.flatten(view.getByTestId('modal-sheet').props.style).paddingBottom).toBe(Math.max(18, bottom));
    }
  );

  it('samples the page behind its controls and keeps dismissal reachable', async () => {
    const close = jest.fn();
    const view = await render(
      <NavigationBackdropProvider>
        <NavigationBackdropTarget active testID="page-backdrop">
          <Text>页面内容</Text>
        </NavigationBackdropTarget>
        <ModalSheetFrame backdropLabel="关闭设置面板" visible onRequestClose={close}>
          <ModalSheetHeader title="设置面板" subtitle="当前站点" closeLabel="关闭设置" onClose={close} />
        </ModalSheetFrame>
      </NavigationBackdropProvider>
    );
    const glass = view.getByTestId('navigation-glass-surface');
    expect(glass.props.blurTarget.current).toBeTruthy();
    expect(glass.props.blurMethod).toBe('dimezisBlurViewSdk31Plus');
    expect(within(view.getByTestId('page-backdrop')).queryByText('设置面板')).toBeNull();
    const header = view.getByTestId('modal-sheet-header');
    expect(StyleSheet.flatten(header.props.style)).toMatchObject({ minHeight: 48, alignItems: 'center' });
    expect(view.getByText('设置面板')).toHaveStyle({ includeFontPadding: false, lineHeight: 22 });
    await fireEvent.press(view.getByRole('button', { name: '关闭设置' }));
    await fireEvent.press(view.getByLabelText('关闭设置面板'));
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('renews activity from modal touch and accessible button activation without consuming gestures', async () => {
    const previous = AppState.currentState;
    AppState.currentState = 'active';
    let now = 100_000;
    const clock = jest.spyOn(performance, 'now').mockImplementation(() => now);
    recordUserInteraction();
    const press = jest.fn();
    try {
      const view = await render(
        <ModalSheetFrame backdropLabel="关闭" visible onRequestClose={jest.fn()}>
          <Text>触摸目标</Text>
          <AppButton label="测试按钮" onPress={press} />
        </ModalSheetFrame>
      );
      now += 60_000;
      expect(userPresent()).toBe(false);
      await fireEvent(view.getByText('触摸目标'), 'touchMove', { nativeEvent: {} });
      expect(userPresent()).toBe(true);
      now += 60_000;
      await fireEvent.press(view.getByRole('button', { name: '测试按钮' }));
      expect(press).toHaveBeenCalledTimes(1);
      expect(userPresent()).toBe(true);
      expect(view.getByTestId('modal-sheet').parent?.props.onStartShouldSetResponder).toBeUndefined();
    } finally {
      clock.mockRestore();
      AppState.currentState = previous;
    }
  });
  it('releases Android keyboard avoidance without replacing the input or losing its draft', async () => {
    const platform = jest.replaceProperty(Platform, 'OS', 'android');
    try {
      const view = await render(
        <ModalSheetFrame backdropLabel="关闭测试弹层" visible onRequestClose={jest.fn()}>
          <DraftInput />
        </ModalSheetFrame>
      );
      const root = view.getByTestId('modal-sheet').parent!;
      const input = view.getByTestId('draft');
      await fireEvent(root, 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 800 } } });
      for (const top of [500, 460]) {
        await showAndroidKeyboard(top);
        expect(root).toHaveStyle({ paddingBottom: 800 - top });
        await fireEvent.changeText(input, `draft-${top}`);
        await hideAndroidKeyboard();
        expect(view.getByTestId('draft').props.value).toBe(`draft-${top}`);
        expect(view.getByTestId('draft')).toBe(input);
        expect(root).toHaveStyle({ paddingBottom: 0 });
      }
    } finally {
      await hideAndroidKeyboard();
      platform.restore();
    }
  });

  it('resumes Android keyboard avoidance from the latest layout without waiting for a new layout', async () => {
    const platform = jest.replaceProperty(Platform, 'OS', 'android');
    const sheet = (enabled: boolean) => (
      <ModalSheetFrame visible keyboardAvoiding={enabled} backdropLabel="关闭" onRequestClose={jest.fn()}>
        <DraftInput />
      </ModalSheetFrame>
    );
    try {
      const view = await render(sheet(true));
      const root = view.getByTestId('modal-sheet').parent!;
      const input = view.getByTestId('draft');
      await fireEvent(root, 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 800 } } });
      await showAndroidKeyboard(500);
      expect(root).toHaveStyle({ paddingBottom: 300 });

      await view.rerender(sheet(false));
      expect(root).toHaveStyle({ paddingBottom: 0 });
      await view.rerender(sheet(true));
      expect(root).toHaveStyle({ paddingBottom: 300 });

      await view.rerender(sheet(false));
      await fireEvent(root, 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 640 } } });
      await showAndroidKeyboard(460);
      expect(root).toHaveStyle({ paddingBottom: 0 });
      await view.rerender(sheet(true));
      expect(root).toHaveStyle({ paddingBottom: 180 });
      expect(view.getByTestId('draft')).toBe(input);
    } finally {
      await hideAndroidKeyboard();
      platform.restore();
    }
  });

  it('avoids an already open keyboard and only pads the part still overlapping a resized window', async () => {
    const platform = jest.replaceProperty(Platform, 'OS', 'android');
    try {
      await showAndroidKeyboard(480);
      const view = await render(
        <ModalSheetFrame visible backdropLabel="关闭" onRequestClose={() => {}}>
          <Text>内容</Text>
        </ModalSheetFrame>
      );
      const root = view.getByTestId('modal-sheet').parent!;
      for (const height of [800, 480, 600]) {
        await fireEvent(root, 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 400, height } } });
        expect(root).toHaveStyle({ paddingBottom: Math.max(0, height - 480) });
      }
      await showAndroidKeyboard(420);
      expect(root).toHaveStyle({ paddingBottom: 180 });
      await hideAndroidKeyboard();
      expect(root).toHaveStyle({ paddingBottom: 0 });
    } finally {
      await hideAndroidKeyboard();
      platform.restore();
    }
  });
});

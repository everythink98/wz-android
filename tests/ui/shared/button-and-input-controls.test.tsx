import { describe, expect, it, jest } from '@jest/globals';
import { useState } from 'react';
import { Dimensions, StyleSheet, Text } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { TouchableRipple } from 'react-native-paper';
import { act, fireEvent, render } from '../render';
import { ancestor } from '../checks';
import { AppButton } from '@/ui/controls/ButtonControls';
import { AppSwitch, AppTextInput } from '@/ui/controls/InputControls';
import { PopupMenu, PopupMenuItem } from '@/ui/controls/PopupMenu';
import { ScreenTopBar } from '@/ui/controls/ScreenTopBar';

describe('Shared action and form controls', () => {
  it('tracks the current system top inset as the window changes', async () => {
    const tree = (top: number) => (
      <SafeAreaInsetsContext.Provider value={{ top, left: 0, right: 0, bottom: 0 }}>
        <ScreenTopBar>
          <Text>主题</Text>
        </ScreenTopBar>
      </SafeAreaInsetsContext.Provider>
    );
    const view = await render(tree(48));
    expect(StyleSheet.flatten(view.getByText('主题').parent?.props.style).paddingTop).toBe(56);
    await view.rerender(tree(0));
    expect(StyleSheet.flatten(view.getByText('主题').parent?.props.style).paddingTop).toBe(8);
  });

  it('allows long menu contents to scroll between an anchor and the bottom safe area', async () => {
    const view = await render(
      <SafeAreaInsetsContext.Provider value={{ top: 0, left: 0, right: 0, bottom: 20 }}>
        <PopupMenu
          scrollable
          visible
          accessibilityLabel="关闭筛选"
          testID="filter-menu"
          placementStyle={{ position: 'absolute', top: 140 }}
          onRequestClose={jest.fn()}
        >
          <PopupMenuItem label="最后一个选项" onPress={jest.fn()} />
        </PopupMenu>
      </SafeAreaInsetsContext.Provider>
    );
    const menu = view.getByTestId('filter-menu');
    await fireEvent(menu.parent!, 'layout', { nativeEvent: { layout: { width: 520, height: 300, x: 0, y: 0 } } });
    expect(StyleSheet.flatten(menu.props.style).maxHeight).toBeLessThanOrEqual(140);
    expect(view.getByTestId('filter-menu-scroll')).toBeTruthy();
  });

  it('allows a named action without an Android ripple and blocks it when disabled', async () => {
    const onPress = jest.fn();
    // Jest has no Android API level, so Paper otherwise takes its fallback path.
    const ripple = jest.replaceProperty(TouchableRipple, 'supported', true);
    try {
      const view = await render(<AppButton label="重试" accessibilityLabel="重新加载内容" onPress={onPress} />);
      const button = view.getByRole('button', { name: '重新加载内容' });
      expect(button.props.nativeForegroundAndroid?.type).not.toBe('RippleAndroid');
      expect(button.props.nativeBackgroundAndroid?.type).not.toBe('RippleAndroid');
      await fireEvent.press(button);
      expect(onPress).toHaveBeenCalledTimes(1);
      await view.rerender(<AppButton label="重试" accessibilityLabel="重新加载内容" disabled onPress={onPress} />);
      await fireEvent.press(view.getByRole('button', { name: '重新加载内容' }));
      expect(onPress).toHaveBeenCalledTimes(1);
    } finally {
      ripple.restore();
    }
  });

  it('lets action labels wrap and exposes busy feedback on the same action', async () => {
    const label = '恢复本机阅读记录和收藏';
    const onPress = jest.fn();
    const view = await render(<AppButton label={label} loading={false} onPress={onPress} />);
    expect(view.getByText(label).props.numberOfLines).not.toBe(1);
    await fireEvent.press(view.getByRole('button', { name: label }));

    await view.rerender(<AppButton label={label} loading onPress={onPress} />);
    const busy = view.getByRole('button', { name: label, busy: true });
    expect(busy).toBeDisabled();
    await fireEvent.press(busy);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('preserves controlled form values and disabled editing', async () => {
    const changed = jest.fn();
    function Form() {
      const [value, setValue] = useState('');
      return (
        <AppTextInput
          accessibilityLabel="筛选作者"
          value={value}
          onChangeText={(next) => {
            setValue(next);
            changed(next);
          }}
        />
      );
    }
    const view = await render(<Form />);
    await fireEvent.changeText(view.getByLabelText('筛选作者'), 'reader');
    expect(view.getByDisplayValue('reader')).toBeTruthy();
    expect(changed).toHaveBeenLastCalledWith('reader');
    await view.rerender(<AppTextInput accessibilityLabel="筛选作者" value="reader" editable={false} />);
    expect(view.getByLabelText('筛选作者').props.editable).toBe(false);
  });

  it('updates input metrics when Android changes font scale in the same runtime', async () => {
    const original = Dimensions.get('window');
    try {
      await act(async () => Dimensions.set({ window: { ...original, fontScale: 0.9 } }));
      const view = await render(<AppTextInput label="缩放测试" />);
      const field = () =>
        ancestor(view.getByText('缩放测试', { includeHiddenElements: true }), (node) => !!node.props.onLayout);
      expect(field()).toHaveStyle({ minHeight: 51 });
      await act(async () => Dimensions.set({ window: { ...original, fontScale: 2 } }));
      expect(field()).toHaveStyle({ minHeight: 112 });
    } finally {
      await act(async () => Dimensions.set({ window: original }));
    }
  });

  it('retains native switch state and its pending accessibility state', async () => {
    const onValueChange = jest.fn<(value: boolean) => void>();
    const view = await render(<AppSwitch accessibilityLabel="站点通知" value onValueChange={onValueChange} />);
    expect(view.getByLabelText('站点通知')).toHaveProp('value', true);
    await fireEvent(view.getByLabelText('站点通知'), 'valueChange', false);
    expect(onValueChange).toHaveBeenCalledWith(false);
    await view.rerender(
      <AppSwitch
        accessibilityLabel="站点通知"
        value
        disabled
        accessibilityState={{ busy: true, disabled: true }}
        onValueChange={onValueChange}
      />
    );
    expect(view.getByLabelText('站点通知').props.accessibilityState).toMatchObject({ busy: true, disabled: true });
    expect(view.getByLabelText('站点通知')).toBeDisabled();
    expect(view.getByLabelText('站点通知')).toHaveProp('value', true);
    await view.rerender(<AppSwitch accessibilityLabel="站点通知" value={false} onValueChange={onValueChange} />);
    expect(view.getByLabelText('站点通知')).toHaveProp('value', false);
  });
});

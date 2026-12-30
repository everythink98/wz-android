import { nativeHostMocks } from '../nativeHostMocks';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createRef } from 'react';
import { BackHandler, Keyboard, View, type ViewInstance } from 'react-native';
import { PortalHost } from '@gorhom/portal';
import { ComposerToolbar, type ComposerToolbarProps } from '@/ui/composer/ComposerToolbar';
import { readyToolbar as ready } from '../../helpers/composerToolbar';
import { act, fireEvent, render } from '../render';
import { layoutEvent } from '../../helpers/nativeEvents';
import { expectNoCalls } from '../checks';

function props(overrides: Partial<ComposerToolbarProps> = {}): ComposerToolbarProps {
  return {
    state: ready,
    site: 'nodeseek',
    intentKind: 'reply',
    disabled: false,
    onAction: jest.fn(),
    viewportRef: { current: null },
    hostRef: { current: null },
    menuHostName: 'toolbar-test',
    ...overrides
  };
}

async function renderMenu(overrides: Partial<ComposerToolbarProps> = {}) {
  const p = props({ hostRef: createRef<ViewInstance>(), viewportRef: createRef<ViewInstance>(), ...overrides });
  const element = (next: Partial<ComposerToolbarProps> = {}) => (
    <View ref={p.hostRef}>
      <View ref={p.viewportRef} />
      <ComposerToolbar {...p} {...next} />
      <PortalHost name={next.menuHostName ?? p.menuHostName} />
    </View>
  );
  return { p, element, view: await render(element()) };
}

function mockMeasurements(height = 120) {
  const measure = jest.spyOn(nativeHostMocks.view, 'measure').mockImplementation((callback) => {
    callback(0, 56, 320, height, 0, 56);
  });
  const measureLayout = jest.spyOn(nativeHostMocks.view, 'measureLayout').mockImplementation((_host, callback) => {
    callback(0, 56 + height, 320, 58);
  });
  return { measure, measureLayout };
}

describe('Composer native toolbar', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('dispatches reply tools and hides polls and payments in direct messages', async () => {
    const p = props();
    const view = await render(<ComposerToolbar {...p} />);
    for (const [label, action] of [
      ['表情', 'emoji'],
      ['图片', 'upload-image'],
      ['粗体', 'bold'],
      ['斜体', 'italic'],
      ['删除线', 'strike'],
      ['链接', 'link'],
      ['引用', 'quote'],
      ['代码', 'code'],
      ['代码块', 'code-block'],
      ['分隔线', 'divider'],
      ['表格', 'table'],
      ['投票', 'poll'],
      ['Stardust 收款', 'stardust']
    ] as const) {
      await fireEvent.press(view.getByRole('button', { name: label }));
      expect(p.onAction).toHaveBeenLastCalledWith(action);
    }
    await view.rerender(<ComposerToolbar {...p} intentKind="private-message" />);
    expect(view.queryByRole('button', { name: '投票' })).toBeNull();
    expect(view.queryByRole('button', { name: 'Stardust 收款' })).toBeNull();
  });

  it('exposes LinuxDo tools, selected formatting and source-mode state without blurring the editor', async () => {
    const dismiss = jest.spyOn(Keyboard, 'dismiss');
    const p = props({ site: 'linuxdo', state: { ...ready, bold: true, link: true, heading: 3 } });
    const view = await render(<ComposerToolbar {...p} />);
    expect(view.getByRole('button', { name: '粗体' })).toBeSelected();
    expect(view.getByRole('button', { name: '链接' })).toBeSelected();
    expect(view.getByText('标题 3')).toBeTruthy();
    for (const [label, action] of [
      ['下划线', 'underline'],
      ['正文工具', 'private'],
      ['动态模板', 'templates']
    ] as const) {
      await fireEvent.press(view.getByRole('button', { name: label }));
      expect(p.onAction).toHaveBeenLastCalledWith(action);
    }
    expect(view.queryByRole('button', { name: 'Stardust 收款' })).toBeNull();
    await view.rerender(<ComposerToolbar {...p} state={{ ...ready, mode: 'source' }} />);
    expect(view.getByRole('button', { name: '粗体' })).not.toBeSelected();
    expect(view.getByText('正文')).toBeTruthy();
    expect(dismiss).not.toHaveBeenCalled();
  });

  it.each(['create-topic', 'edit-topic'] as const)(
    'routes %s editor actions and indicates the open panel',
    async (intentKind) => {
      const p = props({ intentKind, state: { ...ready, builder: 'format' } });
      const view = await render(<ComposerToolbar {...p} />);
      expect(view.getByRole('button', { name: '文字格式' })).toBeSelected();
      for (const [label, action] of [
        ['图片', 'upload-image'],
        ['表情', 'emoji'],
        ['文字格式', 'format'],
        ['输入正文', 'focus-editor'],
        ['更多编辑工具', 'more']
      ] as const) {
        await fireEvent.press(view.getByRole('button', { name: label }));
        expect(p.onAction).toHaveBeenLastCalledWith(action);
      }
    }
  );

  it.each(['create-topic', 'edit-topic', 'reply'] as const)(
    'keeps Yaohuo tools reachable in %s',
    async (intentKind) => {
      const p = props({
        site: 'yaohuo',
        intentKind,
        yaohuoFace: '重拳出击.gif',
        state: { ...ready, builder: 'yaohuo-image' }
      });
      const view = await render(<ComposerToolbar {...p} />);
      expect(view.getByRole('button', { name: '图片' })).toBeSelected();
      expect(view.getByText(/重拳出击/)).toBeVisible();
      await fireEvent.press(view.getByRole('button', { name: 'UBB 工具' }));
      expect(p.onAction).toHaveBeenCalledWith('format');
    }
  );

  it('uses the latest action and picker callbacks when the visible buttons stay the same', async () => {
    const first = props({ site: 'yaohuo', onPickAttachment: jest.fn() });
    const view = await render(<ComposerToolbar {...first} />);
    const next = { ...first, onAction: jest.fn(), onPickAttachment: jest.fn() };
    await view.rerender(<ComposerToolbar {...next} />);
    await fireEvent.press(view.getByRole('button', { name: '添加附件' }));
    await fireEvent.press(view.getByRole('button', { name: 'UBB 工具' }));
    expect(next.onPickAttachment).toHaveBeenCalledTimes(1);
    expect(next.onAction).toHaveBeenCalledWith('format');
    expectNoCalls({ onPickAttachment: first.onPickAttachment, onAction: first.onAction });
  });

  it('blocks unavailable state, host-disabled actions and duplicate upload taps', async () => {
    const p = props({ state: null });
    const view = await render(<ComposerToolbar {...p} />);
    await fireEvent.press(view.getByRole('button', { name: '粗体' }));
    expect(p.onAction).not.toHaveBeenCalled();
    await view.rerender(<ComposerToolbar {...p} state={ready} disabled />);
    await fireEvent.press(view.getByRole('button', { name: '粗体' }));
    expect(p.onAction).not.toHaveBeenCalled();
    await view.rerender(<ComposerToolbar {...p} state={{ ...ready, imageBusy: true }} />);
    const image = view.getByRole('button', { name: '图片' });
    expect(image).toBeDisabled();
    expect(image).not.toBeBusy();
    await fireEvent.press(image);
    expect(p.onAction).not.toHaveBeenCalled();
    await view.rerender(<ComposerToolbar {...p} state={ready} />);
    expect(view.getByRole('button', { name: '图片' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ disabled: false, busy: false })
    );
    await fireEvent.press(view.getByRole('button', { name: '图片' }));
    expect(p.onAction).toHaveBeenCalledWith('upload-image');
  });

  it('places a scrollable heading menu above the bar inside the measured editor without moving keyboard focus', async () => {
    const dismiss = jest.spyOn(Keyboard, 'dismiss');
    mockMeasurements(120);
    const { p, view } = await renderMenu({ state: { ...ready, heading: 3 } });
    await fireEvent.press(view.getByRole('button', { name: '段落与标题' }));
    expect(view.getByTestId('composer-toolbar-menu')).toHaveStyle({ top: 56, left: 8, width: 240, height: 120 });
    expect(view.getAllByRole('menuitem')).toHaveLength(7);
    expect(view.getByRole('menuitem', { name: '标题 3' })).toBeSelected();
    const scrolls = view.container.queryAll((node) => node.type.endsWith('ScrollView'));
    expect(scrolls).toHaveLength(2);
    for (const scroll of scrolls) {
      expect(scroll).toHaveProp('keyboardShouldPersistTaps', 'always');
      expect(scroll).toHaveProp('keyboardDismissMode', 'none');
    }
    expect(view.getByRole('menuitem', { name: '标题 6' })).toHaveStyle({ minHeight: 48 });
    await fireEvent.press(view.getByRole('menuitem', { name: '标题 6' }));
    expect(p.onAction).toHaveBeenCalledTimes(1);
    expect(p.onAction).toHaveBeenCalledWith('heading-6');
    expect(view.queryByTestId('composer-toolbar-menu')).toBeNull();
    expect(dismiss).not.toHaveBeenCalled();
  });

  it('caps the heading menu and maps every list choice while preserving selection state', async () => {
    mockMeasurements(500);
    const { p, view } = await renderMenu({ state: { ...ready, orderedList: true } });
    await fireEvent.press(view.getByRole('button', { name: '段落与标题' }));
    expect(view.getByTestId('composer-toolbar-menu')).toHaveStyle({ height: 240 });
    await fireEvent.press(view.getByRole('button', { name: '关闭工具栏菜单' }));
    for (const [label, action] of [
      ['无序列表', 'list'],
      ['有序列表', 'ordered-list'],
      ['任务列表', 'task-list']
    ] as const) {
      await fireEvent.press(view.getByRole('button', { name: '列表选项' }));
      expect(view.getByRole('menuitem', { name: '有序列表' })).toBeSelected();
      expect(view.getByTestId('composer-toolbar-menu')).toHaveStyle({ height: 144 });
      await fireEvent.press(view.getByRole('menuitem', { name: label }));
      expect(p.onAction).toHaveBeenLastCalledWith(action);
      expect(view.queryByTestId('composer-toolbar-menu')).toBeNull();
    }
  });

  it('consumes Back to close only the local menu', async () => {
    mockMeasurements();
    const listener = jest.spyOn(BackHandler, 'addEventListener');
    const dismiss = jest.spyOn(Keyboard, 'dismiss');
    const { p, view } = await renderMenu();
    await fireEvent.press(view.getByRole('button', { name: '列表选项' }));
    const callback = listener.mock.calls.at(-1)?.[1];
    expect(callback).toBeDefined();
    await act(() => expect(callback?.({ type: 'hardwareBackPress', timeStamp: 0 })).toBe(true));
    expect(view.queryByTestId('composer-toolbar-menu')).toBeNull();
    expectNoCalls({ onAction: p.onAction, dismiss });
  });

  it.each<[string, Partial<ComposerToolbarProps>]>([
    ['disabled', { disabled: true }],
    ['new document', { state: null }],
    ['mode', { state: { ...ready, mode: 'source' as const } }],
    ['builder', { state: { ...ready, builder: 'link' as const } }],
    ['site', { site: 'linuxdo' as const }],
    ['intent', { intentKind: 'private-message' as const }],
    ['host', { menuHostName: 'replacement-host' }]
  ])('discards a pending native measurement after %s changes', async (_name, change) => {
    const measurement = mockMeasurements();
    let finish: Parameters<ViewInstance['measureLayout']>[1] | undefined;
    measurement.measureLayout.mockImplementation((_host, callback) => {
      finish = callback;
    });
    const { p, element, view } = await renderMenu();
    await fireEvent.press(view.getByRole('button', { name: '段落与标题' }));
    expect(finish).toBeDefined();
    await view.rerender(element(change));
    await act(() => finish?.(0, 176, 320, 58));
    expect(view.queryByTestId('composer-toolbar-menu')).toBeNull();
    expect(p.onAction).not.toHaveBeenCalled();
  });

  it('closes an open menu when the host disables it or switches document mode', async () => {
    mockMeasurements();
    const { element, view } = await renderMenu();
    await fireEvent.press(view.getByRole('button', { name: '段落与标题' }));
    expect(view.getByTestId('composer-toolbar-menu')).toBeTruthy();
    await view.rerender(element({ disabled: true }));
    expect(view.queryByTestId('composer-toolbar-menu')).toBeNull();
    await view.rerender(element());
    await fireEvent.press(view.getByRole('button', { name: '列表选项' }));
    await view.rerender(element({ state: { ...ready, mode: 'source' } }));
    expect(view.queryByTestId('composer-toolbar-menu')).toBeNull();
  });

  it('ignores an old measurement failure after a newer menu has opened', async () => {
    const measurement = mockMeasurements();
    let fail: Parameters<ViewInstance['measureLayout']>[2];
    measurement.measureLayout.mockImplementationOnce((_host, _callback, onFail) => {
      fail = onFail;
    });
    const { view } = await renderMenu();
    await fireEvent.press(view.getByRole('button', { name: '段落与标题' }));
    await fireEvent.press(view.getByRole('button', { name: '列表选项' }));
    expect(view.getByRole('menuitem', { name: '任务列表' })).toBeTruthy();
    await act(() => fail?.());
    expect(view.getByRole('menuitem', { name: '任务列表' })).toBeTruthy();
  });

  it('removes the popup when its native anchor moves during keyboard animation', async () => {
    mockMeasurements();
    const { view } = await renderMenu();
    await fireEvent.press(view.getByRole('button', { name: '段落与标题' }));
    await fireEvent(view.getByTestId('composer-toolbar'), 'layout', layoutEvent(320, 58, 176));
    expect(view.getByTestId('composer-toolbar-menu')).toBeTruthy();
    await fireEvent(view.getByTestId('composer-toolbar'), 'layout', layoutEvent(320, 58, 196));
    expect(view.queryByTestId('composer-toolbar-menu')).toBeNull();
  });

  it('keeps the newer list menu when the old heading viewport measurement arrives late', async () => {
    const measurement = mockMeasurements();
    let finish: Parameters<ViewInstance['measure']>[0] | undefined;
    measurement.measure.mockImplementationOnce((callback) => {
      finish = callback;
    });
    const { view } = await renderMenu();
    await fireEvent.press(view.getByRole('button', { name: '段落与标题' }));
    expect(finish).toBeDefined();
    await fireEvent.press(view.getByRole('button', { name: '列表选项' }));
    expect(view.getByRole('menuitem', { name: '任务列表' })).toBeTruthy();
    await act(() => finish?.(0, 56, 320, 120, 0, 56));
    expect(view.getByRole('menuitem', { name: '任务列表' })).toBeTruthy();
  });
});

import { describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render, within } from '../render';
import { StyleSheet } from 'react-native';
import { RefreshCw } from 'lucide-react-native';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import { LoadingState, RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import { PillRail } from '@/ui/controls/SelectionControls';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';

describe('shared accessibility basics', () => {
  it('announces an icon button as busy without moving or dimming its touch target', async () => {
    const onPress = jest.fn();
    const view = await render(<IconButton iconOnly icon={RefreshCw} label="刷新" onPress={onPress} />);
    const before = StyleSheet.flatten(view.getByLabelText('刷新').props.style);
    await fireEvent.press(view.getByLabelText('刷新'));
    expect(onPress).toHaveBeenCalledTimes(1);

    await view.rerender(<IconButton iconOnly icon={RefreshCw} label="刷新" loading onPress={onPress} />);
    const button = view.getByLabelText('刷新');
    expect(button.props.accessibilityState).toMatchObject({ busy: true, disabled: true });
    expect(StyleSheet.flatten(button.props.style)).toEqual(before);
    await fireEvent.press(button);
    expect(onPress).toHaveBeenCalledTimes(1);

    await view.rerender(<IconButton iconOnly icon={RefreshCw} label="刷新" onPress={onPress} />);
    await fireEvent.press(view.getByLabelText('刷新'));
    expect(onPress).toHaveBeenCalledTimes(2);
  });

  it('announces loading once as a polite busy status', async () => {
    const view = await render(<LoadingState text="正在读取主题" />);
    const status = view.getByRole('status');

    expect(status.props).toMatchObject({
      accessible: true,
      accessibilityLabel: '正在读取主题',
      accessibilityLiveRegion: 'polite',
      accessibilityState: { busy: true }
    });
    const [indicator] = view.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar') || [];
    expect(indicator.props.accessible).toBe(false);
    expect(view.getByText('正在读取主题').props.accessible).toBe(false);

    await view.rerender(<LoadingState text="正在读取主题" animating={false} />);
    expect(view.getByRole('status').props.accessibilityState).toEqual({ busy: true });
    expect(view.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(0);
    expect(StyleSheet.flatten(view.getByTestId('loading-indicator-space').props.style)).toMatchObject({
      width: 24,
      height: 24
    });
    expect(view.getByText('正在读取主题')).toBeTruthy();

    await view.rerender(<LoadingState text="正在读取主题" />);
    expect(view.root?.queryAll((instance) => instance.props.accessibilityRole === 'progressbar')).toHaveLength(1);
  });

  it('keeps recoverable empty copy and its single action together', async () => {
    const onAction = jest.fn();
    const view = await render(<RecoverableEmptyState message="暂时没有内容" actionLabel="重试" onAction={onAction} />);

    const state = within(view.getByTestId('recoverable-empty-state'));
    expect(state.getByText('暂时没有内容')).toBeVisible();
    const retry = state.getByRole('button');
    expect(retry).toBeVisible();
    expect(retry).toHaveAccessibleName('重试');
    expect(onAction).not.toHaveBeenCalled();
    await fireEvent.press(retry);
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it('keeps short source tabs at least 48dp in both axes', async () => {
    const view = await render(
      <PillRail
        variant="tabs"
        testIDPrefix="source"
        items={[{ value: 'all', label: '全部' }]}
        value="all"
        onChange={() => undefined}
      />
    );
    const style = StyleSheet.flatten(view.getByTestId('source-all').props.style);

    expect(style.minWidth).toBeGreaterThanOrEqual(48);
    expect(style.minHeight).toBeGreaterThanOrEqual(48);
    expect(view.root?.queryAll((node) => node.props.horizontal === true).length).toBeGreaterThan(0);
  });

  it('wraps large filter labels without a horizontal scroll surface', async () => {
    const settings = { ...createEmptyReaderData().settings, uiFontScale: 1.3 };
    const onChange = jest.fn();
    const view = await render(
      <ReaderStyleProvider value={{ settings: resolveReaderStyleSettings(settings), theme: createTheme(settings) }}>
        <PillRail
          layout="wrap"
          variant="subtabs"
          testIDPrefix="filter"
          items={[
            { value: 'all', label: '全部' },
            { value: 'author', label: '只看楼主' },
            { value: 'images', label: '只看带图' }
          ]}
          value="all"
          onChange={onChange}
        />
      </ReaderStyleProvider>
    );

    expect(view.root?.queryAll((node) => node.props.horizontal === true)).toHaveLength(0);
    let rail = view.getByTestId('filter-all').parent;
    while (rail && StyleSheet.flatten(rail.props.style)?.flexWrap !== 'wrap') rail = rail.parent;
    expect(StyleSheet.flatten(rail?.props.style)).toMatchObject({ flexDirection: 'row', flexWrap: 'wrap' });
    expect(StyleSheet.flatten(view.getByText('只看带图').props.style).fontSize).toBe(Math.round(12 * 1.3));
    expect(view.getByLabelText('全部，已选择').props.accessibilityState.selected).toBe(true);
    await fireEvent.press(view.getByTestId('filter-author'));
    await fireEvent.press(view.getByTestId('filter-images'));
    expect(onChange.mock.calls).toEqual([['author'], ['images']]);
  });

  it('centers source labels within their tab indicators', async () => {
    const view = await render(
      <PillRail
        variant="tabs"
        testIDPrefix="source"
        items={[{ value: 'all', label: '全部' }]}
        value="all"
        onChange={() => undefined}
      />
    );

    expect(StyleSheet.flatten(view.getByText('全部').props.style).textAlign).toBe('center');
  });

  it('scales shared notification tabs and action buttons with the interface size', async () => {
    const settings = { ...createEmptyReaderData().settings, uiFontScale: 1.3 };
    const view = await render(
      <ReaderStyleProvider value={{ settings: resolveReaderStyleSettings(settings), theme: createTheme(settings) }}>
        <>
          <PillRail
            variant="tabs"
            items={[{ value: 'all', label: '全部消息' }]}
            value="all"
            onChange={() => undefined}
          />
          <AppButton label="消息操作" onPress={() => undefined} />
        </>
      </ReaderStyleProvider>
    );

    expect(StyleSheet.flatten(view.getByText('全部消息').props.style).fontSize).toBe(Math.round(13 * 1.3));
    expect(StyleSheet.flatten(view.getByText('消息操作').props.style).fontSize).toBe(Math.round(13 * 1.3));
  });
});

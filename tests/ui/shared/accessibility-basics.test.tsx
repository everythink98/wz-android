import { describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render, within } from '../render';
import { StyleSheet } from 'react-native';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { AppButton } from '@/ui/controls/ButtonControls';
import { LoadingState, RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import { PillRail } from '@/ui/controls/SelectionControls';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';

describe('shared accessibility basics', () => {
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

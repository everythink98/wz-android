import { describe, expect, it, jest } from '@jest/globals';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { AppDialog } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { confirmUploadRetry } from '@/ui/composer/UploadFeedback';
import { createTheme } from '@/ui/theme/tokens';
import { act, fireEvent, render } from '../render';

describe('App dialogs', () => {
  it('keeps the original host responsible for a choice and restores it after another host unmounts', async () => {
    const view = await render(
      <>
        <AppDialogHost />
      </>
    );
    const { retry } = await act(() => ({ retry: confirmUploadRetry() }));
    await view.rerender(
      <>
        <AppDialogHost />
        <AppDialogHost />
      </>
    );
    await fireEvent.press(view.getByText('取消'));
    await expect(retry).resolves.toBeUndefined();
    expect(view.queryByTestId('app-dialog')).toBeNull();
    const { next } = await act(() => ({ next: confirmUploadRetry() }));
    expect(view.getByText('核对上次上传结果')).toBeTruthy();
    await view.rerender(
      <>
        <AppDialogHost />
      </>
    );
    await expect(next).resolves.toBeUndefined();
    await act(() => AppDialog.show('已返回', ''));
    await fireEvent.press(view.getByText('知道了'));
    expect(view.queryByTestId('app-dialog')).toBeNull();
  });

  it('releases a decision when its original host unmounts under a newer host', async () => {
    const first = await render(<AppDialogHost />);
    const cancel = jest.fn();
    await act(() => AppDialog.show('旧弹窗', '', undefined, { onDismiss: cancel }));
    const second = await render(<AppDialogHost />);
    await first.unmount();
    expect(cancel).toHaveBeenCalledTimes(1);
    await act(() => AppDialog.show('已返回', ''));
    expect(second.getByText('已返回')).toBeTruthy();
  });

  it('supports an empty choice list and duplicate labels', async () => {
    const view = await render(<AppDialogHost />);
    await act(() => AppDialog.show('提示', '', []));
    await fireEvent.press(view.getByText('知道了'));
    const choose = jest.fn();
    await act(() => AppDialog.show('请选择', '', [{ text: '同名' }, { text: '同名', onPress: choose }]));
    await fireEvent.press(view.getAllByText('同名')[1]);
    expect(choose).toHaveBeenCalledTimes(1);
  });

  it('puts the safe action first, then the destructive action and cancel in a stacked dialog', async () => {
    const view = await render(<AppDialogHost />);
    const remove = jest.fn();
    await act(() =>
      AppDialog.show('处理草稿', '', [
        { text: '删除', style: 'destructive', onPress: remove },
        { text: '取消', style: 'cancel' },
        { text: '保留' }
      ])
    );
    expect(view.getAllByRole('button').map((button) => button.props.accessibilityLabel)).toEqual([
      '保留',
      '删除',
      '取消'
    ]);
    const theme = createTheme(createEmptyReaderData().settings);
    expect(view.getByText('保留')).toHaveStyle({ color: theme.onPrimary });
    expect(view.getByText('删除')).toHaveStyle({ color: theme.danger });
    await fireEvent.press(view.getByRole('button', { name: '取消' }));
    expect(remove).not.toHaveBeenCalled();
  });

  it('settles an upload choice on Android Back, abort and unmount without starting a retry', async () => {
    const view = await render(<AppDialogHost />);
    const choose = async (signal?: AbortSignal) => {
      const { result } = await act(() => ({ result: confirmUploadRetry(true, signal) }));
      expect(view.getByRole('button', { name: '已核对，重新上传' })).toBeEnabled();
      expect(view.getByRole('button', { name: '改用备用图床' })).toBeEnabled();
      expect(view.getByRole('button', { name: '取消' })).toBeEnabled();
      return { result };
    };
    const first = await choose();
    const theme = createTheme(createEmptyReaderData().settings);
    expect(view.getAllByRole('button').map((button) => button.props.accessibilityLabel)).toEqual([
      '已核对，重新上传',
      '改用备用图床',
      '取消'
    ]);
    expect(view.getByText('已核对，重新上传')).toHaveStyle({ color: theme.onPrimary });
    expect(view.getByText('改用备用图床')).toHaveStyle({ color: theme.accent });
    await fireEvent(view.getByTestId('app-dialog'), 'requestClose');
    await expect(first.result).resolves.toBeUndefined();
    expect(view.queryByTestId('app-dialog')).toBeNull();
    const abort = new AbortController();
    const second = await choose(abort.signal);
    await act(async () => abort.abort());
    await expect(second.result).resolves.toBeUndefined();
    expect(view.queryByTestId('app-dialog')).toBeNull();
    const third = await choose();
    await fireEvent.press(view.getByRole('button', { name: '改用备用图床' }));
    await expect(third.result).resolves.toBe('backup');
    const last = await choose();
    await view.unmount();
    await expect(last.result).resolves.toBeUndefined();
  });

  it('keeps the first decision stable and ignores a late dismissal after a follow-up opens', async () => {
    const view = await render(<AppDialogHost />);
    const accepted = jest.fn(() => AppDialog.show('操作失败', '请稍后重试'));
    const cancel = jest.fn();
    await act(async () => {
      AppDialog.show('删除回复', '确认删除这条回复？', [
        { text: '取消', style: 'cancel' },
        { text: '删除', style: 'destructive', onPress: accepted }
      ]);
      AppDialog.show('已过期', '后发的请求', [{ text: '取消', style: 'cancel', onPress: cancel }]);
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    const lateDismiss = view.root?.queryAll((node) => Boolean(node.props.onRequestClose))[0].props.onRequestClose;
    await fireEvent.press(view.getByRole('button', { name: '删除' }));
    await act(async () => lateDismiss());
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(view.getByText('请稍后重试')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '知道了' }));
    expect(view.queryByTestId('app-dialog')).toBeNull();
  });
});

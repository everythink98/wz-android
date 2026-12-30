import { nativeHostMocks } from '../nativeHostMocks';
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { useState } from 'react';
import { DeviceEventEmitter, processColor, View } from 'react-native';
import { AppDialog } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { confirmUploadRetry, confirmVideoCompatibility } from '@/ui/composer/UploadFeedback';
import { YaohuoReplyComposer } from '@/ui/composer/YaohuoReplyComposer';
import { act, fireEvent, render } from '../render';
import { expectCalledOnce, expectNoCalls } from '../checks';

const mockInputHandle = { blur: jest.fn(), setSelection: jest.fn() };
const originalSetSelection = nativeHostMocks.textInput.setSelection;
const originalBlur = nativeHostMocks.textInput.blur;
beforeAll(() => {
  nativeHostMocks.textInput.setSelection = mockInputHandle.setSelection;
  nativeHostMocks.textInput.blur = mockInputHandle.blur;
});
afterAll(() => {
  nativeHostMocks.textInput.setSelection = originalSetSelection;
  nativeHostMocks.textInput.blur = originalBlur;
});

function Harness({
  actionBusy = false,
  uploadingImage = false,
  onSubmit = jest.fn(),
  onUploadImage,
  status
}: {
  actionBusy?: boolean;
  uploadingImage?: boolean;
  onSubmit?: () => void;
  onUploadImage?: (selection: { start: number; end: number }) => unknown;
  status?: string;
}) {
  const [content, setContent] = useState('');

  return (
    <View>
      <YaohuoReplyComposer
        awaitKeyboardSettled={async () => undefined}
        actionBusy={actionBusy}
        uploadingImage={uploadingImage}
        content={content}
        status={status}
        onContentChange={setContent}
        onSubmit={onSubmit}
        onUploadImage={onUploadImage}
      />
    </View>
  );
}

describe('Yaohuo reply composer', () => {
  it('cancels pending upload decisions and uses automatic selection for a reviewed retry', async () => {
    const dialogs = await render(<AppDialogHost />);
    const alert = jest.spyOn(AppDialog, 'show');
    try {
      const controller = new AbortController();
      const { retry } = await act(() => ({ retry: confirmUploadRetry(true, controller.signal) }));
      expect(dialogs.getByText('核对上次上传结果')).toBeTruthy();
      await act(async () => controller.abort());
      await expect(retry).resolves.toBeUndefined();
      expect(dialogs.queryByTestId('app-dialog')).toBeNull();
      const videoController = new AbortController();
      const { video } = await act(() => ({ video: confirmVideoCompatibility('movie.mov', videoController.signal) }));
      expect(dialogs.getByText('确认视频格式')).toBeTruthy();
      await act(async () => videoController.abort());
      await expect(video).resolves.toBe(false);
      expect(dialogs.queryByTestId('app-dialog')).toBeNull();
      alert.mock.calls[0]?.[2]?.[1]?.onPress?.();
      alert.mock.calls[1]?.[2]?.[1]?.onPress?.();
      const { next } = await act(() => ({ next: confirmUploadRetry(true) }));
      await fireEvent.press(dialogs.getByRole('button', { name: '已核对，重新上传' }));
      await expect(next).resolves.toBe('auto');
      await expect(confirmVideoCompatibility('movie.mp4', controller.signal)).resolves.toBe(false);
      expect(alert).toHaveBeenCalledTimes(3);
    } finally {
      alert.mockRestore();
    }
  });

  it('announces native upload progress once and exposes the cancel action', async () => {
    const cancel = jest.fn();
    const view = await render(
      <YaohuoReplyComposer
        actionBusy
        uploadingImage
        content="正文"
        onContentChange={jest.fn<() => void>()}
        uploadProgress={{ phase: 'uploading', fraction: 0.5, indeterminate: false }}
        onCancelUpload={cancel}
      />
    );
    expect(view.getByText('已发送 50%')).toHaveProp('accessibilityLiveRegion', 'polite');
    await fireEvent.press(view.getByRole('button', { name: '取消上传' }));
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('lets the user close the composer before upload progress while holding the form during a send', async () => {
    const onClose = jest.fn();
    const composer = (uploadingImage: boolean) => (
      <YaohuoReplyComposer
        actionBusy
        uploadingImage={uploadingImage}
        content="待发送正文"
        onContentChange={jest.fn<() => void>()}
        onClose={onClose}
      />
    );
    const view = await render(composer(true));
    const close = () => view.getByRole('button', { name: '取消' });
    expect(close().props.accessibilityState.disabled).toBe(false);
    await fireEvent.press(close());
    expect(onClose).toHaveBeenCalledTimes(1);

    await view.rerender(composer(false));
    expect(close().props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(close());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('disables image selection when the private reply is unavailable', async () => {
    const onUploadImage = jest.fn();
    const view = await render(
      <YaohuoReplyComposer
        actionBusy={false}
        content="待发送正文"
        disabledReason="当前会话不可回复"
        onContentChange={jest.fn<() => void>()}
        onUploadImage={onUploadImage}
        awaitKeyboardSettled={async () => undefined}
      />
    );
    const image = view.getByRole('button', { name: '图片' });
    expect(image.props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(image);
    expect(onUploadImage).not.toHaveBeenCalled();
  });

  it('uses a translucent text selection with separately visible handles', async () => {
    const view = await render(<Harness />);
    const input = view.getByPlaceholderText('输入回复内容');
    const { selectionColor, selectionHandleColor, cursorColor } = input.props;
    const alpha = (color: string) => Number(processColor(color)) >>> 24;
    expect(alpha(selectionColor)).toBeGreaterThan(0);
    expect(alpha(selectionColor)).toBeLessThan(255);
    expect(alpha(cursorColor)).toBe(255);
    expect(alpha(selectionHandleColor)).toBe(255);
  });

  it('keeps the input attached until keyboard handoff succeeds', async () => {
    const hidden = Promise.withResolvers<void>();
    const onUploadImage = jest.fn(async () => undefined);
    const view = await render(
      <YaohuoReplyComposer
        actionBusy={false}
        content="保留正文"
        onContentChange={jest.fn<(value: string) => void>()}
        onUploadImage={onUploadImage}
        awaitKeyboardSettled={() => hidden.promise}
      />
    );
    await fireEvent.press(view.getByLabelText('图片'));
    expect(view.getByLabelText('私信回复内容').props.editable).toBe(true);
    expectNoCalls({ blur: mockInputHandle.blur, onUploadImage });
    await act(() => hidden.resolve());
    expectCalledOnce({ onUploadImage, blur: mockInputHandle.blur });
  });
  it('keeps the picker closed when its keyboard handoff fails', async () => {
    const onUploadImage = jest.fn();
    const view = await render(
      <YaohuoReplyComposer
        actionBusy={false}
        content="保留正文"
        onContentChange={jest.fn<(value: string) => void>()}
        onUploadImage={onUploadImage}
        awaitKeyboardSettled={async () => {
          throw new Error('键盘交接失败');
        }}
      />
    );
    await fireEvent.press(view.getByLabelText('图片'));
    expect(onUploadImage).not.toHaveBeenCalled();
    expect(view.getByText('键盘交接失败')).toBeTruthy();
  });
  it('hands the captured selection to the uploader once and uses the cursor returned by the draft owner', async () => {
    const upload = Promise.withResolvers<{ cursor: number }>();
    const onUploadImage = jest.fn((_selection: { start: number; end: number }) => upload.promise);
    const onContentChange = jest.fn<(value: string) => void>();
    const composer = (content: string) => (
      <YaohuoReplyComposer
        awaitKeyboardSettled={async () => undefined}
        actionBusy={false}
        content={content}
        onContentChange={onContentChange}
        onUploadImage={onUploadImage}
      />
    );
    const view = await render(composer('前文后文'));
    const input = view.getByLabelText('私信回复内容');
    await fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 2, end: 2 } } });
    await fireEvent.press(view.getByLabelText('图片'));
    await fireEvent.press(view.getByLabelText('上传中…'));
    expect(input.props.editable).toBe(false);
    expect(onUploadImage).toHaveBeenCalledTimes(1);
    expect(onUploadImage).toHaveBeenCalledWith({ start: 2, end: 2 });
    await view.rerender(composer('前文[img]x[/img]后文'));
    await act(async () => upload.resolve({ cursor: 14 }));
    expect(input.props.value).toBe('前文[img]x[/img]后文');
    expect(input.props.editable).toBe(true);
    expect(onContentChange).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('图片'));
    expect(onUploadImage).toHaveBeenLastCalledWith({ start: 14, end: 14 });
  });

  it('accepts parent and input echoes of local typing while waiting for the keyboard', async () => {
    const keyboard = Promise.withResolvers<void>();
    const onUploadImage = jest.fn();
    const onContentChange = jest.fn<(value: string) => void>();
    const composer = (content: string) => (
      <YaohuoReplyComposer
        awaitKeyboardSettled={() => keyboard.promise}
        actionBusy={false}
        content={content}
        onContentChange={onContentChange}
        onUploadImage={onUploadImage}
      />
    );
    const view = await render(composer('原文'));
    const input = view.getByLabelText('私信回复内容');
    await fireEvent.changeText(input, '前后');
    await fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 1, end: 1 } } });
    await fireEvent.press(view.getByLabelText('图片'));
    await view.rerender(composer('前后'));
    await fireEvent.changeText(input, '前后');
    await act(async () => keyboard.resolve());
    expect(onUploadImage).toHaveBeenCalledWith({ start: 1, end: 1 });
    expect(onContentChange).toHaveBeenLastCalledWith('前后');
  });

  it('replaces a reversed native selection when inserting a message image', async () => {
    const onUploadImage = jest.fn(async (_selection: { start: number; end: number }) => ({ cursor: 2 }));
    const view = await render(<Harness onUploadImage={onUploadImage} />);
    const input = view.getByPlaceholderText('输入回复内容');
    await fireEvent.changeText(input, 'ABCD');
    await fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 3, end: 1 } } });
    await fireEvent.press(view.getByLabelText('图片'));
    expect(onUploadImage).toHaveBeenCalledWith({ start: 1, end: 3 });
    expect(input.props.value).toBe('ABCD');
  });

  it('allows a full-length draft to replace selected text with an image', async () => {
    const text = 'x'.repeat(2000);
    const upload = jest.fn((_selection: { start: number; end: number }) => ({ cursor: 12 }));
    const change = jest.fn<(value: string) => void>();
    const view = await render(
      <YaohuoReplyComposer
        actionBusy={false}
        awaitKeyboardSettled={async () => undefined}
        content={text}
        maxLength={2000}
        onContentChange={change}
        onUploadImage={upload}
      />
    );
    const input = view.getByLabelText('私信回复内容');
    await fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 2000, end: 2000 } } });
    await fireEvent.press(view.getByLabelText('图片'));
    expect(upload).not.toHaveBeenCalled();
    await fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 300, end: 0 } } });
    await fireEvent.press(view.getByLabelText('图片'));
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledWith({ start: 0, end: 300 });
    expect(change).not.toHaveBeenCalled();
  });

  it.each(['cancel', 'failure'] as const)('preserves message content after an image %s', async (outcome) => {
    const { promise, resolve: complete, reject: fail } = Promise.withResolvers<undefined>();
    const upload = jest.fn(() => promise);
    const onContentChange = jest.fn<(value: string) => void>();
    const view = await render(
      <YaohuoReplyComposer
        awaitKeyboardSettled={async () => undefined}
        actionBusy={false}
        content="保留正文"
        onContentChange={onContentChange}
        onUploadImage={upload}
      />
    );
    await fireEvent.press(view.getByLabelText('图片'));
    expect(upload).toHaveBeenCalledTimes(1);
    await act(async () => (outcome === 'cancel' ? complete(undefined) : fail(new Error('上传被拒绝'))));
    expect(onContentChange).not.toHaveBeenCalled();
    expect(view.getByLabelText('私信回复内容').props.editable).toBe(true);
    if (outcome === 'failure') expect(view.getByText('上传被拒绝')).toBeTruthy();
  });
  it.each(['content', 'reverted content', 'draft', 'unmount'] as const)(
    'does not open the picker after its %s changes during keyboard handoff',
    async (owner) => {
      const keyboard = Promise.withResolvers<void>();
      const onUploadImage = jest.fn();
      const composer = (key: string, content: string) => (
        <YaohuoReplyComposer
          awaitKeyboardSettled={() => keyboard.promise}
          key={key}
          actionBusy={false}
          content={content}
          onContentChange={jest.fn(() => undefined)}
          onUploadImage={onUploadImage}
        />
      );
      const view = await render(composer('old', '原正文'));
      await fireEvent.press(view.getByLabelText('图片'));
      if (owner === 'unmount') await view.unmount();
      else if (owner === 'draft') await view.rerender(composer('new', '原正文'));
      else {
        await view.rerender(composer('old', '改后正文'));
        if (owner === 'reverted content') await view.rerender(composer('old', '原正文'));
      }
      await act(async () => keyboard.resolve());
      expect(onUploadImage).not.toHaveBeenCalled();
      if (owner === 'content' || owner === 'reverted content')
        expect(view.getByText('正文已变化，请重新选择图片。')).toBeTruthy();
    }
  );

  it('labels an image upload separately from sending while keeping both actions disabled', async () => {
    const onSubmit = jest.fn();
    const onUploadImage = jest.fn();
    const actions = { onSubmit, onUploadImage };
    const view = await render(<Harness {...actions} />);
    await fireEvent.changeText(view.getByPlaceholderText('输入回复内容'), '待发送正文');
    expect(view.getByRole('button', { name: '图片' })).toBeEnabled();
    expect(view.getByRole('button', { name: '发送回复' })).toBeEnabled();
    await view.rerender(<Harness actionBusy uploadingImage {...actions} />);
    expect(view.queryByText('发送中')).toBeNull();
    for (const name of ['上传中…', '上传中']) {
      const button = view.getByRole('button', { name });
      expect(button).toBeDisabled();
      await fireEvent.press(button);
    }
    expectNoCalls(actions);
    await view.rerender(<Harness actionBusy {...actions} />);
    expect(view.getByLabelText('发送中').props.accessibilityState.disabled).toBe(true);
    expect(view.queryByText('上传中')).toBeNull();
  });
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('enables and disables Send with the visible text before the portal echoes it', async () => {
    const onSubmit = jest.fn();
    const composer = (content: string) => (
      <YaohuoReplyComposer
        actionBusy={false}
        content={content}
        onContentChange={jest.fn(() => undefined)}
        onSubmit={onSubmit}
      />
    );
    const view = await render(composer(''));
    const input = view.getByLabelText('私信回复内容');
    const send = () => view.getByLabelText('发送回复');
    await fireEvent.changeText(input, '刚粘贴的文字');
    expect(send().props.accessibilityState.disabled).toBe(false);
    await fireEvent.press(send());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    await view.rerender(composer('刚粘贴的文字'));
    await fireEvent.changeText(input, '  ');
    expect(send().props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(send());
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('keeps IME text and native caret current before the portal echoes edits', async () => {
    const onContentChange = jest.fn<(value: string) => void>();
    const composer = (content: string) => (
      <YaohuoReplyComposer actionBusy={false} content={content} onContentChange={onContentChange} />
    );
    const view = await render(composer('前后'));
    const input = view.getByPlaceholderText('输入回复内容');
    await fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 1, end: 1 } } });
    for (const value of ['前a后', '前妖后', '前妖火语音后', '前妖火后']) {
      await fireEvent.changeText(input, value);
      expect(input.props.value).toBe(value);
      expect(onContentChange).toHaveBeenLastCalledWith(value);
      expect(input.props.selection).toBeUndefined();
      const position = value.length - 1;
      await fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: position, end: position } } });
      await view.rerender(composer(value));
    }
    expect(mockInputHandle.setSelection).not.toHaveBeenCalled();
    await view.rerender(composer(''));
    expect(input.props.value).toBe('');
    await view.rerender(composer('恢复草稿'));
    expect(input.props.value).toBe('恢复草稿');
  });

  it('keeps input focused when the IME hides its keyboard', async () => {
    const view = await render(<Harness />);
    const input = view.getByPlaceholderText('输入回复内容');
    await fireEvent(input, 'focus');
    await fireEvent.changeText(input, '语');
    await act(() => DeviceEventEmitter.emit('keyboardDidHide', {}));

    expect(mockInputHandle.blur).not.toHaveBeenCalled();
    await fireEvent.changeText(input, '语音连续输入');
    expect(input.props.value).toBe('语音连续输入');
  });

  it('keeps Yaohuo private messages plain-text and blocks empty or busy submission', async () => {
    const onSubmit = jest.fn();
    const view = await render(<Harness onSubmit={onSubmit} />);

    expect(view.queryByLabelText('表情')).toBeNull();
    expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(true);
    await fireEvent.changeText(view.getByPlaceholderText('输入回复内容'), '私信正文');
    await fireEvent.press(view.getByLabelText('发送回复'));
    expect(onSubmit).toHaveBeenCalledTimes(1);

    await view.rerender(<Harness actionBusy status="正在提交回复…" onSubmit={onSubmit} />);
    expect(view.getByText('发送中')).toBeTruthy();
    expect(view.getByLabelText('发送中').props.accessibilityState.disabled).toBe(true);
    expect(view.getByText('正在提交回复…').props.accessibilityLiveRegion).toBe('polite');
  });
});

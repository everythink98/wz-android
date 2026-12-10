import { nativeHostMocks } from '../nativeHostMocks';
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { useState } from 'react';
import { Alert, DeviceEventEmitter, View } from 'react-native';
import { confirmUploadRetry, confirmVideoCompatibility } from '@/ui/composer/UploadFeedback';
import { YaohuoReplyComposer } from '@/ui/composer/YaohuoReplyComposer';
import { act, fireEvent, render, waitFor } from '../render';

const mockInputHandle = { blur: jest.fn(), focus: jest.fn(), setSelection: jest.fn() };
const originalSetSelection = nativeHostMocks.textInput.setSelection;
const originalFocus = nativeHostMocks.textInput.focus;
const originalBlur = nativeHostMocks.textInput.blur;
beforeAll(() => {
  nativeHostMocks.textInput.setSelection = mockInputHandle.setSelection;
  nativeHostMocks.textInput.focus = mockInputHandle.focus;
  nativeHostMocks.textInput.blur = mockInputHandle.blur;
});
afterAll(() => {
  nativeHostMocks.textInput.setSelection = originalSetSelection;
  nativeHostMocks.textInput.focus = originalFocus;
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
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    try {
      const controller = new AbortController();
      const retry = confirmUploadRetry(true, controller.signal);
      const video = confirmVideoCompatibility('movie.mov', controller.signal);
      controller.abort();
      await expect(retry).resolves.toBeUndefined();
      await expect(video).resolves.toBe(false);
      alert.mock.calls[0]?.[2]?.[1]?.onPress?.();
      alert.mock.calls[1]?.[2]?.[1]?.onPress?.();
      const next = confirmUploadRetry(true);
      alert.mock.calls
        .at(-1)?.[2]
        ?.find((button) => button.text === '已核对，重新上传')
        ?.onPress?.();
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
    expect(input.props.selectionColor).not.toBe(input.props.cursorColor);
    expect(input.props.selectionHandleColor).toBe(input.props.cursorColor);
  });

  it('keeps the input attached until keyboard handoff succeeds', async () => {
    const hidden = Promise.withResolvers<void>();
    const onUploadImage = jest.fn(async () => undefined);
    mockInputHandle.blur.mockClear();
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
    expect(mockInputHandle.blur).not.toHaveBeenCalled();
    expect(onUploadImage).not.toHaveBeenCalled();
    await act(() => hidden.resolve());
    expect(onUploadImage).toHaveBeenCalledTimes(1);
    expect(mockInputHandle.blur).toHaveBeenCalledTimes(1);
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
  it('inserts a message image at the captured selection once without reopening input', async () => {
    let complete!: (markup: string | undefined) => void;
    const onUploadImage = jest.fn(
      () =>
        new Promise<string | undefined>((resolve) => {
          complete = resolve;
        })
    );
    const onContentChange = jest.fn<(value: string) => void>();
    const view = await render(
      <YaohuoReplyComposer
        awaitKeyboardSettled={async () => undefined}
        actionBusy={false}
        content={'前文\n\n后文'}

        onContentChange={onContentChange}
        onUploadImage={onUploadImage}
      />
    );
    const input = view.getByLabelText('私信回复内容');
    await fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 2, end: 2 } } });
    await fireEvent.press(view.getByLabelText('图片'));
    expect(input.props.editable).toBe(false);
    await fireEvent.press(view.getByLabelText('上传中…'));
    expect(onUploadImage).toHaveBeenCalledTimes(1);
    const animationFrame = jest.spyOn(globalThis, 'requestAnimationFrame');
    try {
      await act(async () => complete('\n\n[img]https://example.com/a.png[/img]'));
      expect(onContentChange).toHaveBeenCalledTimes(1);
      expect(onContentChange).toHaveBeenCalledWith('前文\n\n[img]https://example.com/a.png[/img]\n\n后文');
      expect(input.props.editable).toBe(true);
      expect(animationFrame).not.toHaveBeenCalled();
    } finally {
      animationFrame.mockRestore();
    }
  });
  it('keeps an image insertion valid when the parent echoes local typing during upload', async () => {
    const upload = Promise.withResolvers<string>();
    const onContentChange = jest.fn<(value: string) => void>();
    const tree = (content: string) => (
      <YaohuoReplyComposer
        awaitKeyboardSettled={async () => undefined}
        actionBusy={false}
        content={content}

        onContentChange={onContentChange}
        onUploadImage={() => upload.promise}
      />
    );
    const view = await render(tree('原文'));
    const input = view.getByLabelText('私信回复内容');
    await fireEvent.changeText(input, '前后');
    await fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 1, end: 1 } } });
    await fireEvent.press(view.getByLabelText('图片'));
    await view.rerender(tree('前后'));
    await act(async () => upload.resolve('[img]https://example.com/a.png[/img]'));
    expect(onContentChange).toHaveBeenLastCalledWith('前[img]https://example.com/a.png[/img]后');
  });

  it('replaces a reversed native selection when inserting a message image', async () => {
    const onUploadImage = jest.fn(
      async (_selection: { start: number; end: number }) => '[img]https://example.com/a.png[/img]'
    );
    const view = await render(<Harness onUploadImage={onUploadImage} />);
    const input = view.getByPlaceholderText('输入回复内容');
    await fireEvent.changeText(input, 'ABCD');
    await fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 3, end: 1 } } });
    await fireEvent.press(view.getByLabelText('图片'));
    expect(onUploadImage).toHaveBeenCalledWith({ start: 1, end: 3 });
    expect(input.props.value).toBe('A[img]https://example.com/a.png[/img]D');
  });

  it('allows a full-length draft to replace selected text with an image', async () => {
    const text = 'x'.repeat(2000);
    const image = '[img]https://example.com/a.png[/img]';
    const upload = jest.fn(async () => image);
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
    expect(change).toHaveBeenLastCalledWith(image + text.slice(300));
  });

  it.each(['cancel', 'failure'] as const)('preserves message content after an image %s', async (outcome) => {
    let complete!: (markup: undefined) => void;
    let fail!: (error: Error) => void;
    const onContentChange = jest.fn<(value: string) => void>();
    const view = await render(
      <YaohuoReplyComposer
        awaitKeyboardSettled={async () => undefined}
        actionBusy={false}
        content="保留正文"

        onContentChange={onContentChange}
        onUploadImage={() =>
          new Promise<undefined>((resolve, reject) => {
            complete = resolve;
            fail = reject;
          })
        }
      />
    );
    await fireEvent.press(view.getByLabelText('图片'));
    await act(async () => (outcome === 'cancel' ? complete(undefined) : fail(new Error('上传被拒绝'))));
    expect(onContentChange).not.toHaveBeenCalled();
    expect(view.getByLabelText('私信回复内容').props.editable).toBe(true);
    if (outcome === 'failure') expect(view.getByText('上传被拒绝')).toBeTruthy();
  });
  it.each(['content', 'draft', 'unmount'] as const)('ignores an upload after its %s changes', async (owner) => {
    let complete!: (markup: string) => void;
    const onContentChange = jest.fn<(value: string) => void>();
    const onUploadImage = () =>
      new Promise<string>((resolve) => {
        complete = resolve;
      });
    const composer = (key: string, content: string) => (
      <YaohuoReplyComposer
        awaitKeyboardSettled={async () => undefined}
        key={key}
        actionBusy={false}
        content={content}

        onContentChange={onContentChange}
        onUploadImage={onUploadImage}
      />
    );
    const view = await render(composer('old', '原正文'));
    await fireEvent.press(view.getByLabelText('图片'));
    if (owner === 'unmount') await view.unmount();
    else await view.rerender(composer(owner === 'draft' ? 'new' : 'old', owner === 'content' ? '改后正文' : '原正文'));
    await act(async () => complete('[img]https://example.com/late.png[/img]'));
    expect(onContentChange).not.toHaveBeenCalled();
    if (owner !== 'unmount') expect(view.getByLabelText('私信回复内容').props.editable).toBe(true);
  });
  it('labels an image upload separately from sending while keeping both actions disabled', async () => {
    const onSubmit = jest.fn();
    const view = await render(<Harness actionBusy uploadingImage onSubmit={onSubmit} />);
    expect(view.queryByText('发送中')).toBeNull();
    expect(view.getByLabelText('上传中').props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(view.getByLabelText('上传中'));
    expect(onSubmit).not.toHaveBeenCalled();
    await view.rerender(<Harness actionBusy onSubmit={onSubmit} />);
    expect(view.getByLabelText('发送中').props.accessibilityState.disabled).toBe(true);
    expect(view.queryByText('上传中')).toBeNull();
  });
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('keeps typing current before the parent echoes it through the portal', async () => {
    const onContentChange = jest.fn<(value: string) => void>();
    const composer = (content: string) => (
      <YaohuoReplyComposer actionBusy={false} content={content} onContentChange={onContentChange} />
    );
    const view = await render(composer('前后'));
    const input = view.getByPlaceholderText('输入回复内容');
    await fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 1, end: 1 } } });
    for (const value of ['前a后', '前ab后', '前abc后', '前ab后']) {
      await fireEvent.changeText(input, value);
      expect(input.props.value).toBe(value);
      expect(onContentChange).toHaveBeenLastCalledWith(value);
      expect(input.props.selection).toBeUndefined();
      await view.rerender(composer(value));
    }
    expect(mockInputHandle.setSelection).not.toHaveBeenCalled();
    await view.rerender(composer(''));
    expect(input.props.value).toBe('');
    await view.rerender(composer('恢复草稿'));
    expect(input.props.value).toBe('恢复草稿');
  });

  it('leaves the native cursor alone during IME updates', async () => {
    const view = await render(<Harness />);
    const input = view.getByPlaceholderText('输入回复内容');

    // IME selection and composing-text events can arrive in either order.
    await fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 1, end: 1 } } });
    for (const content of ['妖', '妖火连续输入', '妖火语音连续输入。', '妖火语音']) {
      await fireEvent.changeText(input, content);
      expect(input.props.value).toBe(content);
      expect(input.props.selection).toBeUndefined();
      await fireEvent(input, 'selectionChange', {
        nativeEvent: { selection: { start: content.length, end: content.length } }
      });
    }
    expect(mockInputHandle.setSelection).not.toHaveBeenCalled();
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

  it('supports plain-text Yaohuo PM image upload with cursor insertion, draft preservation, and 2000-char guard', async () => {
    const onUploadImage = jest
      .fn<() => Promise<string | undefined>>()
      .mockResolvedValueOnce('[img]https://img.meituan.net/pm.jpg[/img]')
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('图床上传失败：网络错误'))
      .mockResolvedValueOnce('[img]https://img.meituan.net/too-long.jpg[/img]');
    let latest = '看图：';
    function PlainTextPmHarness({ maxLength = 2000 }: { maxLength?: number }) {
      const [content, setContent] = useState(latest);
      return (
        <YaohuoReplyComposer
          actionBusy={false}
          awaitKeyboardSettled={async () => undefined}
          content={content}

          maxLength={maxLength}
          onContentChange={(value) => {
            latest = value;
            setContent(value);
          }}
          onUploadImage={onUploadImage}
        />
      );
    }
    const view = await render(<PlainTextPmHarness />);
    const input = view.getByPlaceholderText('输入回复内容');
    expect(view.queryByLabelText('表情')).toBeNull();
    expect(view.queryByLabelText('粗体')).toBeNull();
    expect(view.getByLabelText('图片')).toBeTruthy();

    await fireEvent.press(view.getByLabelText('图片'));
    await waitFor(() => expect(input.props.value).toBe('看图：[img]https://img.meituan.net/pm.jpg[/img]'));

    // Canceled upload preserves draft untouched.
    await fireEvent.press(view.getByLabelText('图片'));
    await waitFor(() => expect(onUploadImage).toHaveBeenCalledTimes(2));
    expect(input.props.value).toBe('看图：[img]https://img.meituan.net/pm.jpg[/img]');

    // Upload error shows message and preserves draft untouched.
    await fireEvent.press(view.getByLabelText('图片'));
    await waitFor(() => expect(view.getByText('图床上传失败：网络错误')).toBeTruthy());
    expect(input.props.value).toBe('看图：[img]https://img.meituan.net/pm.jpg[/img]');

    // Exceeding 2000-char limit refuses to truncate or corrupt [img], retains uploaded markup, and lets user insert after trimming with 0 re-uploads.
    const nearLimit = 'a'.repeat(1980);
    await fireEvent.changeText(input, nearLimit);
    await fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 1980, end: 1980 } } });
    await fireEvent.press(view.getByLabelText('图片'));
    await waitFor(() => expect(view.getByText(/图片已上传.*2000 字/)).toBeTruthy());
    expect(view.queryByText('图片已插入草稿')).toBeNull();
    expect(input.props.value).toBe(nearLimit);
    expect(view.getByLabelText('插入已上传图片')).toBeTruthy();
    expect(view.getByLabelText('放弃图片')).toBeTruthy();
    expect(view.getByLabelText('图片').props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(view.getByLabelText('图片'));
    expect(onUploadImage).toHaveBeenCalledTimes(4);

    // Pressing insert while still over 2000 chars keeps markup retained with 0 extra uploads.
    await fireEvent.press(view.getByLabelText('插入已上传图片'));
    expect(input.props.value).toBe(nearLimit);
    expect(onUploadImage).toHaveBeenCalledTimes(4);

    // After trimming draft, pressing insert inserts retained markup with 0 re-uploads and confirms insertion.
    const trimmed = 'a'.repeat(1900);
    await fireEvent.changeText(input, trimmed);
    await fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 1900, end: 1900 } } });
    await fireEvent.press(view.getByLabelText('插入已上传图片'));
    expect(onUploadImage).toHaveBeenCalledTimes(4);
    expect(input.props.value).toBe(`${trimmed}[img]https://img.meituan.net/too-long.jpg[/img]`);
    expect(view.queryByLabelText('插入已上传图片')).toBeNull();
    expect(view.getByText('图片已插入草稿')).toBeTruthy();
  });
});

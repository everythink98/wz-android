import {
  mockRunYaohuoAction,
  runYaohuoActionActual,
  mockRunLinuxDoAction,
  mockGetDocument,
  mockUploadNodeSeekReplyImage,
  mockCurrentNodeImageGeneration,
  editableReply,
  mockAlertPress,
  mockAlertCancel,
  pickedFileResult,
  mockNextPngPick,
  preparedFetcher,
  linuxDoCsrfFetcher,
  fetchCallsByMethod,
  detailFor,
  type RenderActionsOptions,
  seedAndRender,
  rerenderActive,
  changeReplyDraft,
  expectConfirmedStaleWrite,
  setupTopicActions
} from './topicActionsFixture';
import { jsonTextResponse } from '../../helpers/jsonResponse';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { describe, expect, it, jest } from '@jest/globals';
import { AppDialog } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { render } from '../render';
import { act, waitFor } from '@testing-library/react-native';
import { waitForState, actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import * as DocumentPicker from 'expo-document-picker';
import { mockYaohuoUploadCapability } from '../../helpers/uploadReceipt';
import { appQueryClient, forumWriteReceiptKeys } from '@/platform/query/serverState';
import { prepareForumReplySubmission } from '@/platform/query/forumReplySubmission';
import { focusManager } from '@tanstack/react-query';
import { prepareRequestToSend } from '@/platform/network/request';
import { readManagedCookieHeader } from '@/platform/network/managedCookies';
import { expectCalledOnce, expectNoCalls } from '../checks';

const preparedEmptyJsonFetcher: typeof fetch = async (_url, init) => {
  prepareRequestToSend(init);
  return Response.json({});
};

describe('topic reply uploads', () => {
  setupTopicActions();

  it.each([false, true])('rechecks the Yaohuo account at dispatch when bookmarked is %s', async (bookmarked) => {
    mockRunYaohuoAction.mockImplementationOnce(runYaohuoActionActual);
    const queued = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const send = jest.fn();
    let ticketCurrent = true;
    const fetcher = jest.fn<typeof fetch>(async (_input, init) => {
      queued.resolve();
      await resume.promise;
      prepareRequestToSend(init);
      send();
      return new Response('{}');
    });
    const { hook } = await seedAndRender({
      topicDetail: detailFor('yaohuo', { bookmarked, bookmarkId: bookmarked ? 987 : undefined, categoryId: '177' }),
      fetcher,
      isWritableSessionTicketCurrent: () => ticketCurrent
    });
    let action!: Promise<void>;
    await act(async () => {
      action = hook.result.current.actions.favoriteOnYaohuoSite();
      await queued.promise;
    });
    ticketCurrent = false;
    await actResolveAndWait(resume, () => action);
    expectNoCalls({ send, readManagedCookieHeader });
  });

  it.each(['identity', 'key-generation'] as const)(
    'blocks NodeImage transport when %s changes during file preparation',
    async (change) => {
      let ticketCurrent = true;
      let generation = 0;
      mockCurrentNodeImageGeneration.mockImplementation(() => generation);
      const prepared = Promise.withResolvers<void>();
      const authenticatedFetcher = jest.fn(async () => new Response('{}'));
      mockUploadNodeSeekReplyImage.mockImplementationOnce(async ({ fetcher }) => {
        await prepared.promise;
        await fetcher!('https://api.nodeimage.com/api/upload', { method: 'POST' });
        return 'https://nodeimage.com/image.webp';
      });
      mockNextPngPick();
      const { hook } = await seedAndRender({
        fetcher: authenticatedFetcher,
        ensureNodeImageApiKey: async () => 'key',
        isWritableSessionTicketCurrent: () => ticketCurrent
      });
      const { pending } = await actStart(() => hook.result.current.actions.uploadReplyImageMarkup());
      await waitFor(() => expect(mockUploadNodeSeekReplyImage).toHaveBeenCalledTimes(1));
      if (change === 'identity') ticketCurrent = false;
      else generation++;
      await actResolveAndWait(prepared, () => expect(pending).resolves.toBeUndefined());
      expect(authenticatedFetcher).not.toHaveBeenCalled();
      expect(hook.result.current.topicSession.state.replyContent).toBe('');
    }
  );

  async function startNodeImageUpload(options: RenderActionsOptions = {}) {
    const receipt = Promise.withResolvers<string>();
    const sent = Promise.withResolvers<void>();
    mockUploadNodeSeekReplyImage.mockImplementationOnce(async ({ fetcher }) => {
      await fetcher!('https://api.nodeimage.com/api/upload', { method: 'POST' });
      sent.resolve();
      return receipt.promise;
    });
    mockNextPngPick();
    const notify = jest.fn();
    const { hook } = await seedAndRender({
      ...options,
      notify,
      ensureNodeImageApiKey: async () => 'key',
      fetcher: preparedEmptyJsonFetcher
    });
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = hook.result.current.actions.uploadReplyImageMarkup();
      await sent.promise;
    });
    return { hook, notify, pending, receipt };
  }

  it.each(['cancel', 'close', 'change-target', 'transport-error'] as const)(
    'settles a dispatched reply image once on %s',
    async (outcome) => {
      const events = captureDiagnosticEvents();
      const { hook, notify, pending, receipt } = await startNodeImageUpload();
      const snapshot = Promise.withResolvers<void>();
      if (outcome !== 'transport-error') {
        await act(() => {
          if (outcome === 'cancel') hook.result.current.actions.cancelReplyUpload();
          else if (outcome === 'close')
            hook.result.current.topicSession.commands.composer.dismissal.close(
              () => snapshot.promise,
              () => undefined
            );
          else hook.result.current.topicSession.commands.composer.replyToFloor(editableReply);
        });
        if (outcome !== 'close') expect(hook.result.current.actions.replyUploadUncertain).toBe(true);
      }
      await act(async () => {
        if (outcome === 'transport-error') receipt.reject(new Error('图片连接中断'));
        else receipt.resolve('https://nodeimage.com/late.png');
        await expect(pending).resolves.toBeUndefined();
      });
      await act(() => snapshot.resolve());
      expect(hook.result.current.topicSession.state.replyContent).toBe('');
      expect(notify.mock.calls).toEqual(outcome === 'transport-error' ? [['图片连接中断']] : []);
      expect(events.filter((event) => event.operation === 'image-upload' && event.phase === 'finish')).toEqual([
        expect.objectContaining({ outcome: outcome === 'transport-error' ? 'failure' : 'canceled' })
      ]);
    }
  );

  it('releases a canceled verification prompt for a shared private upload without opening the picker', async () => {
    const scope = { identityKey: 'linuxdo:123', sessionEpoch: 0 };
    const topic = detailFor('linuxdo', { canCreatePost: true, isPrivateMessage: true, privateMessageScope: scope });
    appQueryClient.setQueryData(
      forumWriteReceiptKeys.uploadUncertain('linuxdo', { ...scope, targetKey: 'linuxdo-pm:42' }),
      true
    );
    const { hook } = await seedAndRender({ topicDetail: topic });
    const dialogs = await render(<AppDialogHost />);
    const alert = jest.spyOn(AppDialog, 'show');
    const { pending } = await act(() => ({ pending: hook.result.current.actions.uploadReplyImageMarkup() }));
    expect(await dialogs.findByText('核对上次上传结果')).toBeTruthy();
    const retry = alert.mock.calls[0]?.[2]?.find((button) => button.text === '已核对，重新上传');
    await act(() => hook.result.current.actions.cancelReplyUpload());
    await waitFor(() => expect(hook.result.current.actions.actionBusy).toBe(false));
    expect(dialogs.queryByText('核对上次上传结果')).toBeNull();
    await act(async () => {
      retry?.onPress?.();
      await pending;
    });
    expect(mockGetDocument).not.toHaveBeenCalled();
    expect(hook.result.current.actions.replyUploadUncertain).toBe(true);
  });

  it('honors the conversation receipt when the same linux.do private reply is reopened as a topic', async () => {
    const scope = { identityKey: 'linuxdo:123', sessionEpoch: 0 };
    const topic = detailFor('linuxdo', { canCreatePost: true, isPrivateMessage: true, privateMessageScope: scope });
    const body = '同一私信会话的回复';
    prepareForumReplySubmission(appQueryClient, 'linuxdo', { ...scope, targetKey: 'linuxdo-pm:42' }, body).begin()!(
      'uncertain'
    );
    const fetcher = jest.fn<typeof fetch>();
    const { hook } = await seedAndRender({ topicDetail: topic, fetcher });
    const alert = mockAlertCancel();
    await changeReplyDraft(hook, body);
    await act(() => hook.result.current.actions.submitReply());
    expect(alert).toHaveBeenCalledWith('上次回复可能已发送', expect.any(String), expect.any(Array), expect.anything());
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('does not insert a NodeImage upload completed by a cleared API key', async () => {
    const recordedEvents = captureDiagnosticEvents();
    let generation = 5;
    const upload = Promise.withResolvers<string>();
    mockCurrentNodeImageGeneration.mockImplementation(() => generation);
    mockUploadNodeSeekReplyImage.mockImplementationOnce(async () => upload.promise);
    mockNextPngPick();
    const notify = jest.fn();
    const { hook } = await seedAndRender({ ensureNodeImageApiKey: jest.fn(async () => 'old-key'), notify });
    await changeReplyDraft(hook, 'existing draft');
    let pending!: Promise<unknown>;

    await act(async () => {
      pending = hook.result.current.actions.uploadReplyImageMarkup();
      await Promise.resolve();
    });
    await waitFor(() => expect(mockUploadNodeSeekReplyImage).toHaveBeenCalledTimes(1));
    generation += 1;
    await actResolveAndWait(upload, () => expect(pending).resolves.toBeUndefined(), 'https://nodeimage.com/late.png');

    expect(hook.result.current.topicSession.state.replyContent).toBe('existing draft');
    expect(notify).not.toHaveBeenCalledWith('图片已插入');
    expectConfirmedStaleWrite(recordedEvents, 'reply', 'image-upload');
  });

  it('returns a playable-link UBB tag after one Yaohuo video upload', async () => {
    const media = 'https://media.example.com/clip.mp4';
    const fetcher = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe('https://tc.qdqqd.com/uploadmt');
      expect(init?.method).toBe('POST');
      expect(init?.body).toBeInstanceOf(FormData);
      return Response.json({ data: media });
    });
    mockNextPngPick({ uri: 'file:///cache/clip.mp4', name: 'clip.mp4', mimeType: 'video/mp4', size: 512 });
    const { hook } = await seedAndRender({
      topicDetail: detailFor('yaohuo', { categoryId: '177', polls: [] }),
      fetcher
    });
    await actAndWait(() =>
      expect(hook.result.current.actions.uploadReplyVideoMarkup()).resolves.toBe('[movie]' + media + '[/movie]')
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(hook.result.current.topicSession.state.replyContent).toBe('');
  });

  it('waits for the app to resume after the Android picker returns a Yaohuo reply image', async () => {
    const selection = Promise.withResolvers<DocumentPicker.DocumentPickerResult>();
    const fetcher = preparedFetcher((url, init) =>
      init?.method === 'OPTIONS'
        ? mockYaohuoUploadCapability(String(url))
        : Response.json({ code: 200, data: { url: 'https://images.example.com/photo.png' } })
    );
    mockGetDocument.mockReturnValueOnce(selection.promise);
    const { hook } = await seedAndRender({
      topicDetail: detailFor('yaohuo', { categoryId: '177', polls: [] }),
      fetcher,
      isRouteFocused: () => true
    });
    try {
      const { pending } = await actStart(() => hook.result.current.actions.uploadReplyImageMarkup());
      await waitFor(() => expect(mockGetDocument).toHaveBeenCalledTimes(1));
      focusManager.setFocused(false);
      await rerenderActive(hook, false);
      await act(async () => selection.resolve(pickedFileResult()));
      expect(fetcher).not.toHaveBeenCalled();
      await rerenderActive(hook, true);
      await act(async () => {
        focusManager.setFocused(true);
        await pending;
      });
      expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['OPTIONS', 'POST']);
      await expect(pending).resolves.toBe('[img]https://images.example.com/photo.png[/img]');
      expect(hook.result.current.topicSession.state.replyContent).toBe('');
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it.each(['current', 'changed'] as const)(
    'guards the Yaohuo image transport after proxy readiness for a %s owner',
    async (owner) => {
      const prepared = Promise.withResolvers<void>();
      let current = true;
      const transport = jest.fn(async () =>
        jsonTextResponse({ code: 200, data: { url: 'https://images.example.com/photo.png' } })
      );
      const fetcher = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'OPTIONS') {
          prepareRequestToSend(init);
          return mockYaohuoUploadCapability(String(url));
        }
        await prepared.promise;
        prepareRequestToSend(init);
        expect(String(url)).toBe('https://aapi.helioho.st/upload.php');
        expect(init?.body).toBeInstanceOf(FormData);
        return transport();
      });
      mockNextPngPick();
      const { hook } = await seedAndRender({
        topicDetail: detailFor('yaohuo', { categoryId: '177', polls: [] }),
        fetcher,
        isWritableSessionTicketCurrent: () => current
      });
      const { pending } = await actStart(() => hook.result.current.actions.uploadReplyImageMarkup());
      await waitForState(() => expect(fetcher).toHaveBeenCalledTimes(2));
      await waitForState(() => expect(hook.result.current.actions.replyImageUploading).toBe(true));
      current = owner === 'current';
      await actResolveAndWait(prepared, () => pending);
      expect(transport).toHaveBeenCalledTimes(owner === 'current' ? 1 : 0);
      await waitFor(() => expect(hook.result.current.actions.replyImageUploading).toBe(false));
      await expect(pending).resolves.toBe(
        owner === 'current' ? '[img]https://images.example.com/photo.png[/img]' : undefined
      );
      expect(hook.result.current.topicSession.state.replyContent).toBe('');
    }
  );

  it('keeps the Yaohuo session and draft when the independent image host returns 401', async () => {
    const onSessionExpired = jest.fn();
    const notify = jest.fn();
    const fetcher = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'OPTIONS'
        ? mockYaohuoUploadCapability(String(url))
        : jsonTextResponse({ msg: '图床拒绝请求' }, { status: 401 })
    );
    mockNextPngPick();
    const { hook } = await seedAndRender({
      topicDetail: detailFor('yaohuo', { categoryId: '177', polls: [] }),
      fetcher,
      notify,
      onSessionExpired
    });
    await changeReplyDraft(hook, '保留原稿');
    await actAndWait(() => hook.result.current.actions.uploadReplyImageMarkup());
    expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['OPTIONS', 'POST']);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('图床上传失败：图床拒绝请求');
    expect(hook.result.current.topicSession.state.replyContent).toBe('保留原稿');
  });

  it.each([
    ['ordinary', new Error('图片上传网络失败')],
    ['permission-denied', Object.assign(new Error('当前账号不能上传图片'), { status: 403 })]
  ])('leaves identity unchanged for %s linux.do upload failure', async (_kind, error) => {
    mockRunLinuxDoAction.mockRejectedValueOnce(error);
    mockNextPngPick();
    const onSessionExpired = jest.fn();
    const notify = jest.fn();
    const { hook } = await seedAndRender({
      notify,
      onSessionExpired,
      topicDetail: detailFor('linuxdo', { canCreatePost: true, polls: [] })
    });
    await changeReplyDraft(hook, 'existing draft');

    await actAndWait(() => hook.result.current.actions.uploadReplyImageMarkup());

    expectCalledOnce({ mockGetDocument, mockRunLinuxDoAction });
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(error.message);
    expect(hook.result.current.topicSession.state.replyContent).toBe('existing draft');
  });

  it.each(['rejected', 'missing-receipt', 'server-error', 'challenge'] as const)(
    'classifies a dispatched linux.do upload %s',
    async (kind) => {
      mockNextPngPick();
      const fetcher = linuxDoCsrfFetcher(
        (url) => {
          expect(new URL(String(url)).pathname).toBe('/uploads.json');
          if (kind === 'challenge')
            return new Response('<html>Just a moment...</html>', {
              status: 403,
              headers: { 'cf-mitigated': 'challenge' }
            });
          if (kind === 'missing-receipt') return new Response(null, { status: 422 });
          return Response.json({ errors: ['该文件类型不允许上传'] }, { status: kind === 'rejected' ? 422 : 503 });
        },
        { csrf: 'csrf' }
      );
      let focused = true;
      const notify = jest.fn<(message: string) => void>(() => {
        if (kind === 'rejected') focused = false;
      });
      const showLinuxDoVerification = jest.fn();
      const { hook } = await seedAndRender({
        topicDetail: detailFor('linuxdo', { canCreatePost: true }),
        fetcher,
        notify,
        showLinuxDoVerification,
        isRouteFocused: () => focused
      });
      await act(() => hook.result.current.actions.uploadReplyImageMarkup());
      expect(fetchCallsByMethod(fetcher, 'POST')).toHaveLength(1);
      if (kind === 'rejected') expect(notify).toHaveBeenCalledWith('该文件类型不允许上传');
      if (kind === 'challenge') expect(showLinuxDoVerification).toHaveBeenCalledTimes(1);
      expect(hook.result.current.actions.replyUploadUncertain).toBe(kind !== 'rejected');
    }
  );

  it.each(['same identity and key', 'rotated key', 'changed identity'] as const)(
    'keeps a dispatched reply image pending on route blur for %s',
    async (owner) => {
      let focused = true;
      let ticketCurrent = true;
      let generation = 0;
      mockCurrentNodeImageGeneration.mockImplementation(() => generation);
      const { hook, notify, pending, receipt } = await startNodeImageUpload({
        isRouteFocused: () => focused,
        isWritableSessionTicketCurrent: () => ticketCurrent
      });
      focused = false;
      if (owner === 'rotated key') generation++;
      if (owner === 'changed identity') ticketCurrent = false;
      await actResolveAndWait(
        receipt,
        () => expect(pending).resolves.toBeUndefined(),
        'https://nodeimage.com/late.png'
      );

      expect(hook.result.current.actions.replyUploadUncertain).toBe(owner === 'same identity and key');
      expect(hook.result.current.topicSession.state.replyContent).toBe('');
      expect(notify).not.toHaveBeenCalledWith('图片已插入');
    }
  );

  it('does not lock a new reply upload after a confirmed receipt and immediate route exit', async () => {
    mockNextPngPick();
    mockUploadNodeSeekReplyImage.mockImplementationOnce(async ({ fetcher }) => {
      await fetcher!('https://api.nodeimage.com/api/upload', { method: 'POST' });
      return 'https://nodeimage.com/confirmed.png';
    });
    let focused = true;
    const notify = jest.fn<(message: string) => void>(() => {
      focused = false;
    });
    const { hook } = await seedAndRender({
      fetcher: preparedEmptyJsonFetcher,
      isRouteFocused: () => focused,
      ensureNodeImageApiKey: async () => 'key',
      notify
    });
    await act(() => hook.result.current.actions.uploadReplyImageMarkup());
    expect(notify).toHaveBeenCalledWith('图片已插入');
    expect(hook.result.current.actions.replyUploadUncertain).toBe(false);
  });

  it('stops before file selection when the saved NodeImage key is unavailable', async () => {
    const ensureNodeImageApiKey = jest.fn(async () => null);
    const notify = jest.fn();
    const { hook } = await seedAndRender({ ensureNodeImageApiKey, notify });
    await act(async () => {
      hook.result.current.topicSession.commands.composer.changeContent('existing draft');
      await hook.result.current.actions.uploadReplyImageMarkup();
    });

    expect(ensureNodeImageApiKey).toHaveBeenCalledTimes(1);
    expectNoCalls({ mockGetDocument, mockUploadNodeSeekReplyImage });
    expect(hook.result.current.topicSession.state.replyContent).toBe('existing draft');
    expect(notify).toHaveBeenCalledWith('NodeImage API Key 不可用，请到账号中心重新获取授权或手动粘贴');
  });

  it.each([
    { intent: 'new', status: 401 },
    { intent: 'new', status: 403 },
    { intent: 'edit', status: 401 }
  ])('keeps the NodeSeek session after $intent image upload returns HTTP $status', async ({ intent, status }) => {
    mockCurrentNodeImageGeneration.mockReturnValue(5);
    mockUploadNodeSeekReplyImage.mockImplementationOnce(
      jest.requireActual<typeof import('@/sources/nodeimage/upload')>('@/sources/nodeimage/upload')
        .uploadNodeSeekReplyImage
    );
    mockNextPngPick();
    const fetcher = jest.fn<typeof fetch>(async () => new Response('{"error":"Invalid API Key"}', { status }));
    const ensureNodeImageApiKey = jest.fn(async () => 'old-key');
    const notify = jest.fn();
    const onSessionExpired = jest.fn();
    const requestAccountRecheck = jest.fn();
    const topicReplies = [editableReply];
    const { hook } = await seedAndRender({
      ensureNodeImageApiKey,
      fetcher,
      notify,
      onSessionExpired,
      requestAccountRecheck,
      topicDetail: detailFor('nodeseek', { replies: topicReplies }),
      topicReplies
    });
    if (intent === 'edit') await act(async () => hook.result.current.actions.editReply(editableReply));
    expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe(intent);
    await changeReplyDraft(hook, 'existing draft');

    await actAndWait(() => expect(hook.result.current.actions.uploadReplyImageMarkup()).resolves.toBeUndefined());

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      'https://api.nodeimage.com/api/upload',
      expect.objectContaining({ method: 'POST' })
    );
    expectCalledOnce({ mockGetDocument, ensureNodeImageApiKey });
    expectNoCalls({ onSessionExpired, requestAccountRecheck });
    expect(hook.result.current.topicSession.state.replyContent).toBe('existing draft');
    expect(notify).toHaveBeenCalledWith('Invalid API Key');
    expect(hook.result.current.actions.replyUploadUncertain).toBe(false);
    expect(notify).not.toHaveBeenCalledWith('图片已插入');
  });

  it('releases image-upload busy state after returning Markdown to the editor', async () => {
    const upload = Promise.withResolvers<Record<string, unknown>>();
    mockRunLinuxDoAction.mockImplementationOnce(async () => upload.promise);
    mockNextPngPick();
    const linuxDoDetail = detailFor('linuxdo', { canCreatePost: true, polls: [] });
    const receiptKey = forumWriteReceiptKeys.uploadUncertain('linuxdo', {
      identityKey: 'linuxdo:123',
      sessionEpoch: 0,
      targetKey: `topic-reply:linuxdo:${linuxDoDetail.id}`
    });
    appQueryClient.setQueryData(receiptKey, true);
    const alert = mockAlertPress('已核对，重新上传');
    const { hook } = await seedAndRender({ topicDetail: linuxDoDetail });
    let pending!: Promise<unknown>;

    await act(async () => {
      pending = hook.result.current.actions.uploadReplyImageMarkup();
      await Promise.resolve();
    });
    await waitFor(() => expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1));
    await waitForState(() => expect(hook.result.current.actions.actionBusy).toBe(true));
    await act(async () => {
      upload.resolve({ short_url: 'upload://test.jpeg' });
      await pending;
    });

    await expect(pending).resolves.toContain('upload://test.jpeg');
    expect(hook.result.current.topicSession.state.replyContent).toBe('');
    expect(hook.result.current.actions.actionBusy).toBe(false);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(appQueryClient.getQueryState(receiptKey)).toBeUndefined();
    expect(hook.result.current.actions.replyUploadUncertain).toBe(false);
  });

  it('finishes the diagnostic trace with blocked/busy when a reply media upload is already active', async () => {
    const events = captureDiagnosticEvents();
    const upload = Promise.withResolvers<Record<string, unknown>>();
    mockRunLinuxDoAction.mockImplementationOnce(async () => upload.promise);
    mockNextPngPick();
    const { hook } = await seedAndRender({ topicDetail: detailFor('linuxdo', { canCreatePost: true, polls: [] }) });
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = hook.result.current.actions.uploadReplyImageMarkup();
      await Promise.resolve();
    });
    await waitFor(() => expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1));

    await actAndWait(() => expect(hook.result.current.actions.uploadReplyImageMarkup()).resolves.toBeUndefined());
    expect(events).toContainEqual(
      expect.objectContaining({
        area: 'reply',
        operation: 'image-upload',
        phase: 'finish',
        outcome: 'blocked',
        source: 'linuxdo',
        reason: 'busy'
      })
    );

    await act(async () => {
      upload.resolve({ short_url: 'upload://busy-test.png' });
      await pending;
    });
    expect(mockGetDocument).toHaveBeenCalledTimes(1);
    expect(hook.result.current.actions.replyImageUploading).toBe(false);
  });

  it('notifies the user when a reply image upload resolves an empty image URL', async () => {
    const events = captureDiagnosticEvents();
    mockCurrentNodeImageGeneration.mockReturnValue(1);
    mockUploadNodeSeekReplyImage.mockResolvedValueOnce('');
    mockNextPngPick({ uri: 'file:///cache/empty.png', name: 'empty.png' });
    const notify = jest.fn();
    const { hook } = await seedAndRender({ ensureNodeImageApiKey: jest.fn(async () => 'valid-key'), notify });

    await actAndWait(() => expect(hook.result.current.actions.uploadReplyImageMarkup()).resolves.toBeUndefined());

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('图片上传结果不正确');
    expect(events).toContainEqual(
      expect.objectContaining({
        area: 'reply',
        operation: 'image-upload',
        phase: 'finish',
        outcome: 'failure',
        source: 'nodeseek',
        reason: 'invalid_response'
      })
    );
  });

  it('preserves a prior uncertain Linux.do reply upload lock after a later HTTP 422 explicit rejection', async () => {
    mockGetDocument.mockResolvedValue(pickedFileResult());
    let uploadPosts = 0;
    const fetcher = linuxDoCsrfFetcher(
      (url) => {
        expect(new URL(String(url)).pathname).toBe('/uploads.json');
        uploadPosts += 1;
        if (uploadPosts === 1) return Response.json({ errors: ['服务暂时不可用'] }, { status: 503 });
        return Response.json({ errors: ['该文件类型不允许上传'] }, { status: 422 });
      },
      { csrf: 'csrf' }
    );
    const notify = jest.fn();
    const alert = jest
      .spyOn(AppDialog, 'show')
      .mockImplementationOnce((_title, _message, buttons) => {
        buttons?.find((button) => button.text === '已核对，重新上传')?.onPress?.();
      })
      .mockImplementationOnce((_title, _message, buttons) => {
        buttons?.find((button) => button.style === 'cancel')?.onPress?.();
      });
    const { hook } = await seedAndRender({
      topicDetail: detailFor('linuxdo', { canCreatePost: true }),
      fetcher,
      notify
    });

    await act(() => hook.result.current.actions.uploadReplyImageMarkup());
    expect(uploadPosts).toBe(1);
    expect(hook.result.current.actions.replyUploadUncertain).toBe(true);

    await act(() => hook.result.current.actions.uploadReplyImageMarkup());
    expect(alert).toHaveBeenCalledTimes(1);
    expect(uploadPosts).toBe(2);
    expect(notify).toHaveBeenCalledWith('该文件类型不允许上传');
    expect(hook.result.current.actions.replyUploadUncertain).toBe(true);

    await act(() => hook.result.current.actions.uploadReplyImageMarkup());
    expect(alert).toHaveBeenCalledTimes(2);
    expect(uploadPosts).toBe(2);
  });
});

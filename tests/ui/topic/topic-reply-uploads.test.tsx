import type { RequestAccountRecheck } from '@/domain/session/sessionContracts';
import type { TopicActionsRuntime } from '@/features/topic/actions/topicActionRuntime';
import {
  mockGetDocument,
  mockUploadNodeSeekReplyImage,
  mockCurrentNodeImageGeneration,
  pickedFileResult,
  mockNextPngPick
} from './topicUploadFixture';
import {
  editableReply,
  mockAlertPress,
  mockAlertCancel,
  preparedFetcher,
  linuxDoCsrfFetcher,
  fetchCallsByMethod,
  detailFor,
  type ActionsHook,
  type RenderActionsOptions,
  seedAndRenderReply,
  rerenderActive,
  changeReplyDraft,
  expectConfirmedStaleWrite,
  setupTopicActions
} from './topicActionsFixture';
import { jsonTextResponse } from '../../helpers/jsonResponse';
import { linuxDoUploadRuleResponse } from '../../helpers/linuxDoComposerResponses';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { describe, expect, it, jest } from '@jest/globals';
import { AppDialog } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { render } from '../render';
import { act, waitFor } from '@testing-library/react-native';
import { waitForState, actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import * as DocumentPicker from 'expo-document-picker';
import { interruptDispatchedUpload, mockYaohuoUploadCapability } from '../../helpers/uploadReceipt';
import { appQueryClient } from '@/platform/query/serverState';
import { createUploadReceiptAttempt } from '../../../src/forum/forumReplyUpload';
import { endForumWrites, forumWrites } from '../../../src/forum/forumWrites';
import { focusManager } from '@tanstack/react-query';
import { prepareRequestToSend } from '@/platform/network/request';
import { YAOHUO_REPLY_FILE_LIMIT } from '@/sources/composerGateway';
import { expectCalledOnce, expectNoCalls } from '../checks';

const preparedEmptyJsonFetcher: typeof fetch = async (_url, init) => {
  prepareRequestToSend(init);
  return Response.json({});
};

function renderYaohuoUpload(options: RenderActionsOptions) {
  return seedAndRenderReply({ topicDetail: detailFor('yaohuo', { categoryId: '177', polls: [] }), ...options });
}

async function pickImageAcrossBackground(hook: ActionsHook, whilePaused?: () => void) {
  const selection = Promise.withResolvers<DocumentPicker.DocumentPickerResult>();
  mockGetDocument.mockReturnValueOnce(selection.promise);
  try {
    const { pending } = await actStart(() => hook.result.current.actions.uploadReplyImageMarkup());
    await waitFor(() => expect(mockGetDocument).toHaveBeenCalledTimes(1));
    await act(() => focusManager.setFocused(false));
    await rerenderActive(hook, false);
    await act(async () => selection.resolve(pickedFileResult()));
    whilePaused?.();
    await rerenderActive(hook, true);
    await act(async () => {
      focusManager.setFocused(true);
      await pending;
    });
    return await pending;
  } finally {
    focusManager.setFocused(undefined);
  }
}

function linuxDoUploadFetcher(reply: () => Response | Promise<Response>, username = '123') {
  return linuxDoCsrfFetcher(
    (url) => {
      const rules = linuxDoUploadRuleResponse(url, username);
      if (rules) return rules;
      expect(new URL(String(url)).pathname).toBe('/uploads.json');
      return reply();
    },
    { csrf: 'csrf' }
  );
}

async function startLinuxDoUpload(topicDetail = detailFor('linuxdo', { canCreatePost: true, polls: [] })) {
  const upload = Promise.withResolvers<Response>();
  const fetcher = linuxDoUploadFetcher(() => upload.promise);
  mockNextPngPick();
  const { hook } = await seedAndRenderReply({ topicDetail, fetcher });
  const { pending } = await actStart(() => hook.result.current.actions.uploadReplyImageMarkup());
  await waitFor(() => expect(fetchCallsByMethod(fetcher, 'POST')).toHaveLength(1));
  const finish = (short_url: string) => actResolveAndWait(upload, () => pending, Response.json({ short_url }));
  return { hook, pending, finish };
}

function expectUploadEvent(
  events: ReturnType<typeof captureDiagnosticEvents>,
  source: string,
  outcome: string,
  reason: string
) {
  expect(events).toContainEqual(
    expect.objectContaining({ area: 'reply', operation: 'image-upload', phase: 'finish', source, outcome, reason })
  );
}
describe('topic reply uploads', () => {
  setupTopicActions('yaohuo', 'linuxdo');

  it.each(['full draft', 'native rejection', 'oversized result'] as const)(
    'reports the total Yaohuo attachment limit without changing the draft (%s)',
    async (scenario) => {
      const notify = jest.fn();
      const { hook } = await renderYaohuoUpload({ notify });
      const full = scenario === 'full draft';
      const files = Array.from({ length: YAOHUO_REPLY_FILE_LIMIT - (full ? 0 : 1) }, (_, index) => ({
        uri: `file:///draft/${index}.txt`,
        name: `${index}.txt`,
        mimeType: 'text/plain',
        size: 10
      }));
      await act(() => expect(hook.result.current.topicSession.commands.composer.changeFiles(files)).toBe(true));
      if (scenario === 'native rejection') mockGetDocument.mockRejectedValueOnce({ code: 'ERR_PICKER_FILE_COUNT' });
      if (scenario === 'oversized result') {
        mockGetDocument.mockResolvedValueOnce({
          canceled: false,
          assets: ['a', 'b'].map((id) => ({ uri: `file:///${id}.txt`, name: `${id}.txt`, lastModified: 0 }))
        });
      }
      await act(() => hook.result.current.actions.pickReplyFiles());
      if (full) expect(mockGetDocument).not.toHaveBeenCalled();
      else expect(mockGetDocument.mock.lastCall?.[0]?.copyLimits?.maxFiles).toBe(1);
      expect(notify).toHaveBeenCalledWith(`妖火文件回复最多选择 ${YAOHUO_REPLY_FILE_LIMIT} 个附件`);
      expect(hook.result.current.topicSession.state.replyFiles).toEqual(files);
    }
  );

  it.each(['identity', 'key-generation'] as const)(
    'blocks NodeImage transport when %s changes during file preparation',
    async (change) => {
      let ticketCurrent = true;
      let generation = 0;
      mockCurrentNodeImageGeneration.mockImplementation(() => generation);
      const prepared = Promise.withResolvers<void>();
      const reject401Fetcher = jest.fn(async () => new Response('{}'));
      mockUploadNodeSeekReplyImage.mockImplementationOnce(async ({ fetcher }) => {
        await prepared.promise;
        await fetcher!('https://api.nodeimage.com/api/upload', { method: 'POST' });
        return 'https://nodeimage.com/image.webp';
      });
      mockNextPngPick();
      const { hook } = await seedAndRenderReply({
        fetcher: reject401Fetcher,
        ensureNodeImageApiKey: async () => 'key',
        isWritableSessionTicketCurrent: () => ticketCurrent
      });
      const { pending } = await actStart(() => hook.result.current.actions.uploadReplyImageMarkup());
      await waitFor(() => expect(mockUploadNodeSeekReplyImage).toHaveBeenCalledTimes(1));
      if (change === 'identity') ticketCurrent = false;
      else generation++;
      await actResolveAndWait(prepared, () => expect(pending).resolves.toBeUndefined());
      expect(reject401Fetcher).not.toHaveBeenCalled();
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
    const { hook } = await seedAndRenderReply({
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
    const writes = forumWrites(appQueryClient, { ...scope, source: 'linuxdo' });
    await interruptDispatchedUpload(createUploadReceiptAttempt(writes, 'linuxdo-pm:42'));
    appQueryClient.clear();
    const { hook } = await seedAndRenderReply({ topicDetail: topic });
    const dialogs = await render(<AppDialogHost />);
    const alert = jest.spyOn(AppDialog, 'show');
    const { pending } = await act(() => ({ pending: hook.result.current.actions.uploadReplyImageMarkup() }));
    expect(await dialogs.findByText('核对上次上传结果')).toBeTruthy();
    const retry = alert.mock.calls[0]?.[2]?.find((button) => button.text === '已核对，重新上传')?.onPress;
    expect(retry).toEqual(expect.any(Function));
    await act(() => hook.result.current.actions.cancelReplyUpload());
    await waitFor(() => expect(hook.result.current.actions.actionBusy).toBe(false));
    expect(dialogs.queryByText('核对上次上传结果')).toBeNull();
    await act(async () => {
      retry!();
      await pending;
    });
    expect(mockGetDocument).not.toHaveBeenCalled();
    expect(hook.result.current.actions.replyUploadUncertain).toBe(true);
  });

  it('does not insert a NodeImage upload completed by a cleared API key', async () => {
    const recordedEvents = captureDiagnosticEvents();
    let generation = 5;
    const upload = Promise.withResolvers<string>();
    mockCurrentNodeImageGeneration.mockImplementation(() => generation);
    mockUploadNodeSeekReplyImage.mockImplementationOnce(async () => upload.promise);
    mockNextPngPick();
    const notify = jest.fn();
    const { hook } = await seedAndRenderReply({ ensureNodeImageApiKey: jest.fn(async () => 'old-key'), notify });
    await changeReplyDraft(hook, 'existing draft');
    const { pending } = await actStart(() => hook.result.current.actions.uploadReplyImageMarkup());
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
    const { hook } = await renderYaohuoUpload({ fetcher });
    await actAndWait(() =>
      expect(hook.result.current.actions.uploadReplyVideoMarkup()).resolves.toBe('[movie]' + media + '[/movie]')
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(hook.result.current.topicSession.state.replyContent).toBe('');
  });

  it('waits for the app to resume after the Android picker returns a Yaohuo reply image', async () => {
    const fetcher = preparedFetcher((url, init) =>
      init?.method === 'OPTIONS'
        ? mockYaohuoUploadCapability(String(url))
        : Response.json({ code: 200, data: { url: 'https://images.example.com/photo.png' } })
    );
    const { hook } = await renderYaohuoUpload({ fetcher, isRouteFocused: () => true });
    const markup = await pickImageAcrossBackground(hook, () => expect(fetcher).not.toHaveBeenCalled());
    expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['OPTIONS', 'POST']);
    expect(markup).toBe('[img]https://images.example.com/photo.png[/img]');
    expect(hook.result.current.topicSession.state.replyContent).toBe('');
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
      const { hook } = await renderYaohuoUpload({ fetcher, isWritableSessionTicketCurrent: () => current });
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
    const { hook } = await renderYaohuoUpload({ fetcher, notify, onSessionExpired, isRouteFocused: () => true });
    await changeReplyDraft(hook, '保留原稿');
    await pickImageAcrossBackground(hook);
    expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['OPTIONS', 'POST']);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('图床上传失败：图床拒绝请求');
    expect(hook.result.current.topicSession.state.replyContent).toBe('保留原稿');
  });

  it.each([
    ['ordinary', new Error('图片上传网络失败')],
    ['permission-denied', Object.assign(new Error('当前账号不能上传图片'), { status: 403 })]
  ])('leaves identity unchanged for %s linux.do upload failure', async (_kind, error) => {
    const fetcher = linuxDoUploadFetcher(() => {
      throw error;
    });
    mockNextPngPick();
    const onSessionExpired = jest.fn();
    const notify = jest.fn();
    const { hook } = await seedAndRenderReply({
      notify,
      onSessionExpired,
      fetcher,
      topicDetail: detailFor('linuxdo', { canCreatePost: true, polls: [] })
    });
    await changeReplyDraft(hook, 'existing draft');

    await actAndWait(() => hook.result.current.actions.uploadReplyImageMarkup());

    expect(mockGetDocument).toHaveBeenCalledTimes(1);
    expect(fetchCallsByMethod(fetcher, 'POST')).toHaveLength(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(error.message);
    expect(hook.result.current.topicSession.state.replyContent).toBe('existing draft');
  });

  it('blocks an upload when the rules belong to a different linux.do account (WRITE-04)', async () => {
    const fetcher = linuxDoUploadFetcher(() => Response.json({ short_url: 'upload://wrong.png' }), 'other');
    const requestAccountRecheck = jest.fn<RequestAccountRecheck>();
    mockNextPngPick();
    const { hook } = await seedAndRenderReply({
      topicDetail: detailFor('linuxdo', { canCreatePost: true }),
      fetcher,
      requestAccountRecheck
    });
    await actAndWait(() => hook.result.current.actions.uploadReplyImageMarkup());
    expect(fetchCallsByMethod(fetcher, 'POST')).toHaveLength(0);
    expect(requestAccountRecheck).toHaveBeenCalledTimes(1);
    expect(hook.result.current.actions.replyUploadUncertain).toBe(false);
  });

  it.each(['rejected', 'missing-receipt', 'server-error', 'challenge'] as const)(
    'classifies a dispatched linux.do upload %s after returning from the picker',
    async (kind) => {
      const fetcher = linuxDoUploadFetcher(() => {
        if (kind === 'challenge')
          return new Response('<html>Just a moment...</html>', {
            status: 403,
            headers: { 'cf-mitigated': 'challenge' }
          });
        if (kind === 'missing-receipt') return new Response(null, { status: 422 });
        return Response.json({ errors: ['该文件类型不允许上传'] }, { status: kind === 'rejected' ? 422 : 503 });
      });
      let focused = true;
      const notify = jest.fn<(message: string) => void>(() => {
        if (kind === 'rejected') focused = false;
      });
      let ticketCurrent = true;
      const showLinuxDoVerification = jest.fn<TopicActionsRuntime['showLinuxDoVerification']>();
      const { hook } = await seedAndRenderReply({
        topicDetail: detailFor('linuxdo', { canCreatePost: true }),
        fetcher,
        notify,
        showLinuxDoVerification,
        isWritableSessionTicketCurrent: () => ticketCurrent,
        isRouteFocused: () => focused
      });
      await pickImageAcrossBackground(hook);
      expect(fetchCallsByMethod(fetcher, 'POST')).toHaveLength(1);
      if (kind === 'rejected') expect(notify).toHaveBeenCalledWith('该文件类型不允许上传');
      if (kind === 'challenge') {
        expect(showLinuxDoVerification).toHaveBeenCalledTimes(1);
        const request = showLinuxDoVerification.mock.calls[0]![1];
        expect(request).toMatchObject({ kind: 'website' });
        expect(request.isCurrent()).toBe(true);
        ticketCurrent = false;
        expect(request.isCurrent()).toBe(false);
        expect(notify).not.toHaveBeenCalled();
      } else expect(notify).toHaveBeenCalledTimes(1);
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
      if (owner === 'changed identity') {
        ticketCurrent = false;
        // A real identity change retires the old write session. A temporary handoff only blocks new writes.
        await act(() => endForumWrites(appQueryClient, 'nodeseek'));
      }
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
    const notify = jest.fn();
    const { hook } = await seedAndRenderReply({
      fetcher: preparedEmptyJsonFetcher,
      isRouteFocused: () => focused,
      ensureNodeImageApiKey: async () => 'key',
      notify
    });
    await act(async () => {
      expect(await hook.result.current.actions.uploadReplyImageMarkup()).toContain('confirmed.png');
    });
    expect(notify).not.toHaveBeenCalledWith('图片已插入');
    focused = false;
    await rerenderActive(hook, false);
    focused = true;
    await rerenderActive(hook, true);
    expect(hook.result.current.actions.replyUploadUncertain).toBe(false);
    const alert = mockAlertCancel();
    await act(() => hook.result.current.actions.uploadReplyImageMarkup());
    expect(alert).not.toHaveBeenCalled();
    expect(mockGetDocument).toHaveBeenCalledTimes(2);
  });

  it('stops before file selection when the saved NodeImage key is unavailable', async () => {
    const ensureNodeImageApiKey = jest.fn(async () => null);
    const notify = jest.fn();
    const { hook } = await seedAndRenderReply({ ensureNodeImageApiKey, notify });
    await changeReplyDraft(hook, 'existing draft');
    await actAndWait(() => hook.result.current.actions.uploadReplyImageMarkup());

    expect(ensureNodeImageApiKey).toHaveBeenCalledTimes(1);
    expectNoCalls({ mockGetDocument, mockUploadNodeSeekReplyImage });
    expect(hook.result.current.topicSession.state.replyContent).toBe('existing draft');
    expect(notify).toHaveBeenCalledWith('NodeImage API Key 不可用，请到账号中心重新获取授权或手动粘贴');
  });

  it.each([
    { intent: 'new', status: 401 },
    { intent: 'new', status: 403 },
    { intent: 'edit', status: 401 },
    { intent: 'new', status: 'lost receipt' }
  ] as const)(
    'keeps the NodeSeek session after a dispatched $intent image upload ($status)',
    async ({ intent, status }) => {
      mockCurrentNodeImageGeneration.mockReturnValue(5);
      mockUploadNodeSeekReplyImage.mockImplementationOnce(
        jest.requireActual<typeof import('@/sources/nodeimage/upload')>('@/sources/nodeimage/upload')
          .uploadNodeSeekReplyImage
      );
      const fetcher = preparedFetcher(() => {
        if (status === 'lost receipt') throw new Error('图片连接中断');
        return new Response('{"error":"Invalid API Key"}', { status });
      });
      const ensureNodeImageApiKey = jest.fn(async () => 'old-key');
      const notify = jest.fn();
      const onSessionExpired = jest.fn();
      const requestAccountRecheck = jest.fn<RequestAccountRecheck>();
      const topicReplies = [editableReply];
      const { hook } = await seedAndRenderReply({
        ensureNodeImageApiKey,
        fetcher,
        notify,
        onSessionExpired,
        requestAccountRecheck,
        isRouteFocused: () => true,
        topicDetail: detailFor('nodeseek', { replies: topicReplies }),
        topicReplies
      });
      if (intent === 'edit') await act(async () => hook.result.current.actions.editReply(editableReply));
      expect(hook.result.current.topicSession.state.replyComposerIntent.kind).toBe(intent);
      await changeReplyDraft(hook, 'existing draft');

      await expect(pickImageAcrossBackground(hook)).resolves.toBeUndefined();

      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(fetcher).toHaveBeenCalledWith(
        'https://api.nodeimage.com/api/upload',
        expect.objectContaining({ method: 'POST' })
      );
      expectCalledOnce({ mockGetDocument, ensureNodeImageApiKey });
      expectNoCalls({ onSessionExpired, requestAccountRecheck });
      expect(hook.result.current.topicSession.state.replyContent).toBe('existing draft');
      expect(notify).toHaveBeenCalledWith(status === 'lost receipt' ? '图片连接中断' : 'Invalid API Key');
      expect(hook.result.current.actions.replyUploadUncertain).toBe(status === 'lost receipt');
      expect(notify).not.toHaveBeenCalledWith('图片已插入');
    }
  );

  it('releases image-upload busy state after returning Markdown to the editor', async () => {
    const linuxDoDetail = detailFor('linuxdo', { canCreatePost: true, polls: [] });
    const writes = forumWrites(appQueryClient, { source: 'linuxdo', identityKey: 'linuxdo:123', sessionEpoch: 0 });
    const attempt = () => createUploadReceiptAttempt(writes, `topic-reply:linuxdo:${linuxDoDetail.id}`);
    await interruptDispatchedUpload(attempt());
    const alert = mockAlertPress('已核对，重新上传');
    const { hook, pending, finish } = await startLinuxDoUpload(linuxDoDetail);
    await waitForState(() => expect(hook.result.current.actions.actionBusy).toBe(true));
    await finish('upload://test.jpeg');

    await expect(pending).resolves.toContain('upload://test.jpeg');
    expect(hook.result.current.topicSession.state.replyContent).toBe('');
    expect(hook.result.current.actions.actionBusy).toBe(false);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(attempt().needsReview).toBe(false);
    expect(hook.result.current.actions.replyUploadUncertain).toBe(false);
  });

  it('finishes the diagnostic trace with blocked/busy when a reply media upload is already active', async () => {
    const events = captureDiagnosticEvents();
    const { hook, finish } = await startLinuxDoUpload();

    await actAndWait(() => expect(hook.result.current.actions.uploadReplyImageMarkup()).resolves.toBeUndefined());
    expectUploadEvent(events, 'linuxdo', 'blocked', 'busy');

    await finish('upload://busy-test.png');
    expect(mockGetDocument).toHaveBeenCalledTimes(1);
    expect(hook.result.current.actions.replyImageUploading).toBe(false);
  });

  it('notifies the user when a reply image upload resolves an empty image URL', async () => {
    const events = captureDiagnosticEvents();
    mockCurrentNodeImageGeneration.mockReturnValue(1);
    mockUploadNodeSeekReplyImage.mockResolvedValueOnce('');
    mockNextPngPick({ uri: 'file:///cache/empty.png', name: 'empty.png' });
    const notify = jest.fn();
    const { hook } = await seedAndRenderReply({ ensureNodeImageApiKey: jest.fn(async () => 'valid-key'), notify });

    await actAndWait(() => expect(hook.result.current.actions.uploadReplyImageMarkup()).resolves.toBeUndefined());

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('图片上传结果不正确');
    expectUploadEvent(events, 'nodeseek', 'failure', 'invalid_response');
  });

  it('keeps an unknown receipt during a temporary account handoff until the user checks it (WRITE-04)', async () => {
    let ready = true;
    const sent = Promise.withResolvers<Response>();
    const fetcher = linuxDoUploadFetcher(() => sent.promise);
    const alert = mockAlertCancel();
    mockNextPngPick();
    const { hook } = await seedAndRenderReply({
      topicDetail: detailFor('linuxdo', { canCreatePost: true }),
      fetcher,
      isWritableSessionTicketCurrent: () => ready
    });
    const { pending } = await actStart(() => hook.result.current.actions.uploadReplyImageMarkup());
    await waitFor(() => expect(fetchCallsByMethod(fetcher, 'POST')).toHaveLength(1));
    ready = false;
    await act(async () => {
      sent.reject(new Error('连接中断'));
      await expect(pending).resolves.toBeUndefined();
    });
    ready = true;
    await act(() => hook.result.current.actions.uploadReplyImageMarkup());
    expect(alert.mock.calls.map(([title]) => title)).toEqual(['核对上次上传结果']);
    expect(mockGetDocument).toHaveBeenCalledTimes(1);
    expect(fetchCallsByMethod(fetcher, 'POST')).toHaveLength(1);
  });

  it('preserves a prior uncertain Linux.do reply upload lock after a later HTTP 422 explicit rejection', async () => {
    mockGetDocument.mockResolvedValue(pickedFileResult());
    let uploadPosts = 0;
    const fetcher = linuxDoUploadFetcher(() => {
      uploadPosts += 1;
      if (uploadPosts === 1) return Response.json({ errors: ['服务暂时不可用'] }, { status: 503 });
      return Response.json({ errors: ['该文件类型不允许上传'] }, { status: 422 });
    });
    const notify = jest.fn();
    const alert = mockAlertCancel().mockImplementationOnce((_title, _message, buttons) => {
      buttons?.find((button) => button.text === '已核对，重新上传')?.onPress?.();
    });
    const { hook } = await seedAndRenderReply({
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

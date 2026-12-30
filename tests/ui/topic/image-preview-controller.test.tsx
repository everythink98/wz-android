import { AuthenticatedMedia, authenticatedMediaLanes } from '../../helpers/media';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { useLayoutEffect, useState, type ReactNode } from 'react';
import { PixelRatio } from 'react-native';
import * as MediaLibrary from 'expo-media-library';
import { compiledForumContent } from '../../helpers/forumContent';
import { prepareReplyContent } from '@/domain/forum/topicContentSplit';
import * as diagnostics from '@/platform/diagnostics/diagnosticPolicy';
import * as forumContentMedia from '@/domain/forum/forumContentMedia';
import { imagePreviewDescriptorsForReplies } from '@/features/topic/model/replyListModel';
import { useImagePreviewController } from '@/features/topic/media/useImagePreviewController';
import { imagePreviewItemAt } from '@/platform/media/imagePreviewCatalog';
import { ForumSessionEpochProvider, mediaSessionIdentityForSource } from '@/platform/media/mediaSessionEpoch';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { ImagePreviewModal } from '@/ui/media/ImagePreviewModal';
import { fireEvent, render } from '../render';
import { expectCalledOnce, expectNoCalls } from '../checks';

type SaveImage = typeof import('@/platform/media/imageSave').saveImageUriToLibrary;
const mockSaveImageUriToLibrary = jest.fn<SaveImage>();
const mockImageDownload = {
  createDownload: jest.fn<() => string>(),
  download: jest.fn<() => Promise<{ uri: string; contentType: string; byteCount: number }>>(),
  cancelDownload: jest.fn(),
  releaseDownload: jest.fn()
};

jest.mock('@/platform/media/imageSave', () => ({
  saveImageUriToLibrary: (...args: Parameters<SaveImage>) => mockSaveImageUriToLibrary(...args)
}));
jest.mock('expo', () => {
  const actual = jest.requireActual<typeof import('expo')>('expo');
  return {
    ...actual,
    requireOptionalNativeModule: (name: string) =>
      name === 'ImageDownload' ? mockImageDownload : actual.requireOptionalNativeModule(name)
  };
});
jest.mock('expo-media-library', () => ({
  requestPermissionsAsync: jest.fn(async () => ({ granted: true })),
  Asset: { create: jest.fn(async () => ({ id: 'saved-fixture-image' })) }
}));
jest.mock('expo-file-system/legacy', () => ({
  ...jest.requireActual<typeof import('expo-file-system/legacy')>('expo-file-system/legacy'),
  getInfoAsync: jest.fn(async (uri: string) => ({ exists: true, isDirectory: false, size: 12, uri }))
}));

type PreviewOptions = Parameters<typeof useImagePreviewController>[0];

function renderPreview(
  contentSource: PreviewOptions['contentSource'],
  { html, ...options }: Partial<Omit<PreviewOptions, 'contentSource'>> & { html?: string } = {},
  wrapper: React.ComponentType<{ children: ReactNode }> = AuthenticatedMedia
) {
  const images =
    html && compiledForumContent({ html, role: 'opening', source: contentSource || 'nodeseek' }).previewImages;
  return renderHook(
    () => {
      const controller = useImagePreviewController({
        beforeSave: async () => undefined,
        contentSource,
        contentWidth: 360,
        notify: jest.fn(),
        scope: 'fixture',
        ...options
      });
      useLayoutEffect(() => {
        if (images) controller.registerImagePreviewDescriptors(images);
      }, [controller.registerImagePreviewDescriptors]);
      return controller;
    },
    { wrapper }
  );
}

function sessionEpochHarness() {
  let setEpoch: ((epoch: number) => void) | undefined;
  function SessionEpochHarness({ children }: { children: ReactNode }) {
    const [epoch, updateEpoch] = useState(0);
    useLayoutEffect(() => {
      setEpoch = updateEpoch;
      return () => {
        setEpoch = undefined;
      };
    }, []);
    return (
      <ForumSessionEpochProvider
        readLanes={authenticatedMediaLanes}
        sessionEpochs={{ ...initialForumSessionEpochs, nodeseek: epoch }}
      >
        {children}
      </ForumSessionEpochProvider>
    );
  }
  return { SessionEpochHarness, advance: () => act(() => setEpoch?.(1)) };
}

describe('Image preview controller', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSaveImageUriToLibrary.mockReset().mockResolvedValue(undefined);
    mockImageDownload.createDownload.mockReset();
    mockImageDownload.download.mockReset();
  });
  it('saves the displayed packet cover bytes and refuses a missing or different cover', async () => {
    const cover = new URL('https://hb.lafi.sh/🧧/🍎/🖼.svg').href;
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    const readPng = jest.fn(async () => png);
    const notify = jest.fn();
    const beforeSave = jest.fn(async () => undefined);
    const hook = await renderPreview('linuxdo', { contentWidth: 320, notify, beforeSave });
    await act(() => hook.result.current.openImagePreview(cover));
    await act(() => hook.result.current.savePreviewImage(0));
    await act(() => hook.result.current.savePreviewImage(0, { cover: cover + '?different', readPng }));
    expectNoCalls({ mockSaveImageUriToLibrary, readPng });
    await act(() => hook.result.current.savePreviewImage(0, { cover, readPng }));
    expect(readPng).toHaveBeenCalledTimes(1);
    expect(mockSaveImageUriToLibrary.mock.calls.map(([uri]) => uri)).toEqual([png]);
    expect(beforeSave).not.toHaveBeenCalled();
    expect(notify).toHaveBeenLastCalledWith('图片已保存');
  });

  it('saves embedded data when proxy startup fails but still gates an HTTP image', async () => {
    const embedded = 'data:image/png;base64,iVBORw0KGgo=';
    const remote = 'https://images.example/remote.png';
    const beforeSave = jest.fn(async () => {
      throw new Error('代理未就绪');
    });
    const notify = jest.fn();
    const hook = await renderPreview(null, { beforeSave, notify });
    await act(() => hook.result.current.openImagePreview(embedded));
    await act(async () => hook.result.current.savePreviewImage(0));
    expect(beforeSave).not.toHaveBeenCalled();
    expect(mockSaveImageUriToLibrary).toHaveBeenCalledWith(embedded, expect.anything(), expect.anything());
    await act(() => hook.result.current.openImagePreview(remote));
    await act(async () => hook.result.current.savePreviewImage(0));
    expectCalledOnce({ beforeSave, mockSaveImageUriToLibrary });
    expect(notify).toHaveBeenCalledWith('代理未就绪');
  });

  it('saves only once when the save button is pressed twice quickly', async () => {
    let finishSave: (() => void) | undefined;
    mockSaveImageUriToLibrary.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishSave = resolve;
        })
    );
    const notify = jest.fn<(message: string) => void>();
    const hook = await renderPreview(null, { html: '<p><img src="https://images.example/photo.jpg"></p>', notify });

    await act(() => {
      hook.result.current.openImagePreview('https://images.example/photo.jpg');
    });

    const firstSave = hook.result.current.savePreviewImage(0);
    const secondSave = hook.result.current.savePreviewImage(0);
    await Promise.resolve();

    expect(mockSaveImageUriToLibrary).toHaveBeenCalledTimes(1);

    finishSave?.();
    await actAndWait(() => Promise.all([firstSave, secondSave]));
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('图片已保存');
  });

  it('identifies the PNG format after saving an SVG preview and reports a conversion failure', async () => {
    const notify = jest.fn();
    const hook = await renderPreview('nodeseek', { notify });
    await act(() => hook.result.current.openImagePreview('https://images.example/original.svg'));
    mockSaveImageUriToLibrary.mockResolvedValueOnce('svg-as-png').mockRejectedValueOnce(new Error('SVG 转换失败'));
    await act(() => hook.result.current.savePreviewImage(0));
    await act(() => hook.result.current.savePreviewImage(0));
    expect(notify.mock.calls).toEqual([['SVG 已保存为 PNG 图片'], ['SVG 转换失败']]);
  });

  it('aborts an in-flight save on unmount and does not report success afterwards', async () => {
    let finish: (() => void) | undefined;
    mockSaveImageUriToLibrary.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const notify = jest.fn();
    const hook = await renderPreview('nodeseek', { notify });
    await act(() => hook.result.current.openImagePreview('https://www.nodeseek.com/a.png'));
    const pending = hook.result.current.savePreviewImage(0);
    await Promise.resolve();
    const options = mockSaveImageUriToLibrary.mock.calls[0][1] as { signal: AbortSignal; assertCurrent: () => void };
    await hook.unmount();
    expect(options.signal.aborted).toBe(true);
    expect(options.assertCurrent).toThrow('取消');
    finish?.();
    await pending;
    expect(notify).not.toHaveBeenCalled();
  });

  it.each(['v2ex', 'nodeseek', 'linuxdo', 'yaohuo'] as const)(
    'lets a reopened %s preview save immediately and discards a late download from the closed preview',
    async (contentSource) => {
      const { saveImageUriToLibrary } = jest.requireActual<{ saveImageUriToLibrary: SaveImage }>(
        '@/platform/media/imageSave'
      );
      mockSaveImageUriToLibrary.mockImplementation(saveImageUriToLibrary);
      const oldFile = { uri: 'file:///cache/image-saves/a.png', contentType: 'image/png', byteCount: 12 };
      const newFile = { ...oldFile, uri: 'file:///cache/image-saves/b.png' };
      const oldResponse = Promise.withResolvers<typeof oldFile>();
      const newResponse = Promise.withResolvers<typeof newFile>();
      mockImageDownload.createDownload.mockReturnValueOnce('save-a').mockReturnValueOnce('save-b');
      mockImageDownload.download.mockReturnValueOnce(oldResponse.promise).mockReturnValueOnce(newResponse.promise);
      const notify = jest.fn();
      const hook = await renderPreview(contentSource, { notify });
      let oldSave: Promise<void> | undefined;
      let newSave: Promise<void> | undefined;
      try {
        await act(() => hook.result.current.openImagePreview('https://images.invalid/a.png'));
        const staleSave = hook.result.current.savePreviewImage;
        oldSave = staleSave(0);
        await waitFor(() => expect(mockImageDownload.download).toHaveBeenCalledTimes(1));
        await act(() => hook.result.current.closeImagePreview());
        expect(mockImageDownload.cancelDownload.mock.calls).toEqual([['save-a']]);
        await act(() => hook.result.current.openImagePreview('https://images.invalid/b.png'));
        newSave = hook.result.current.savePreviewImage(0);
        await waitFor(() => expect(mockImageDownload.download).toHaveBeenCalledTimes(2));
        await actResolveAndWait(oldResponse, () => oldSave, oldFile);
        expectNoCalls({ notify, create: MediaLibrary.Asset.create });
        await act(() => hook.result.current.savePreviewImage(0));
        expect(mockImageDownload.download).toHaveBeenCalledTimes(2);
        await actResolveAndWait(newResponse, () => newSave, newFile);
        await act(() => staleSave(0));
        expect(mockImageDownload.download).toHaveBeenCalledTimes(2);
        expect(MediaLibrary.Asset.create).toHaveBeenCalledTimes(1);
        expect(MediaLibrary.Asset.create).toHaveBeenCalledWith(newFile.uri);
        expect(notify.mock.calls).toEqual([['图片已保存']]);
      } finally {
        oldResponse.resolve(oldFile);
        newResponse.resolve(newFile);
        await actAndWait(() => Promise.all([oldSave, newSave]));
        await hook.unmount();
      }
    }
  );

  it('saves the reopened photo once when an earlier save was queued as its preview closed', async () => {
    const notify = jest.fn();
    const beforeSave = jest.fn(async () => undefined);
    const hook = await renderPreview('v2ex', { beforeSave, notify });
    const uri = 'https://images.invalid/a.jpg';
    await act(() => hook.result.current.openImagePreview(uri));
    const queued = hook.result.current.savePreviewImage;
    await act(async () => {
      hook.result.current.closeImagePreview();
      await queued(0);
    });
    expect(hook.result.current.imagePreview).toBeNull();
    expectNoCalls({ beforeSave, mockSaveImageUriToLibrary, notify });

    await act(() => hook.result.current.openImagePreview(uri));
    await act(() => queued(0));
    expectNoCalls({ beforeSave, mockSaveImageUriToLibrary, notify });
    await act(() => hook.result.current.savePreviewImage(0));
    expect(beforeSave).toHaveBeenCalledTimes(1);
    expect(mockSaveImageUriToLibrary).toHaveBeenCalledTimes(1);
    expect(mockSaveImageUriToLibrary).toHaveBeenCalledWith(uri, expect.anything(), expect.anything());
    expect(notify.mock.calls).toEqual([['图片已保存']]);
  });

  it('保存等待期间翻页，第一次仍保存点击时的原图，第二次保存新页原图', async () => {
    const notify = jest.fn();
    const pending = Promise.withResolvers<void>();
    const urls = ['https://images.invalid/a.jpg', 'https://images.invalid/b.jpg'];
    const images = compiledForumContent({
      html: urls.map((uri) => `<img src="${uri}">`).join(''),
      role: 'opening',
      source: 'v2ex'
    }).previewImages;
    function Gallery() {
      const { imagePreview, openImagePreview, closeImagePreview, registerImagePreviewDescriptors, savePreviewImage } =
        useImagePreviewController({
          contentSource: 'v2ex',
          contentWidth: 360,
          scope: 'topic',
          notify,
          beforeSave: () => pending.promise
        });
      useLayoutEffect(() => registerImagePreviewDescriptors(images), [registerImagePreviewDescriptors]);
      useLayoutEffect(() => openImagePreview(urls[0]), [openImagePreview]);
      return <ImagePreviewModal preview={imagePreview} onClose={closeImagePreview} onSave={savePreviewImage} />;
    }
    const tree = (transportIdentity: string) => (
      <ForumSessionEpochProvider
        readLanes={authenticatedMediaLanes}
        sessionEpochs={initialForumSessionEpochs}
        transportIdentity={transportIdentity}
      >
        <Gallery />
      </ForumSessionEpochProvider>
    );
    const view = await render(tree('initial'));
    await fireEvent.press(view.getByLabelText('保存图片'));
    await fireEvent(view.getByLabelText('图片预览，第 1 张，共 2 张'), 'accessibilityAction', {
      nativeEvent: { actionName: 'increment' }
    });
    await view.findByLabelText('图片预览，第 2 张，共 2 张');
    expect(mockSaveImageUriToLibrary).not.toHaveBeenCalled();
    await act(async () => pending.resolve());
    expect(mockSaveImageUriToLibrary.mock.calls.map(([uri]) => uri)).toEqual([urls[0]]);
    await view.rerender(tree('rotated'));
    expect(view.getByLabelText('图片预览，第 2 张，共 2 张')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('保存图片'));
    expect(mockSaveImageUriToLibrary.mock.calls.map(([uri]) => uri)).toEqual(urls);
    expect(notify.mock.calls).toEqual([['图片已保存'], ['图片已保存']]);
  });

  it('cancels the native save on a session change and prevents its late file from entering the library', async () => {
    const { saveImageUriToLibrary } = jest.requireActual<{ saveImageUriToLibrary: SaveImage }>(
      '@/platform/media/imageSave'
    );
    mockSaveImageUriToLibrary.mockImplementation(saveImageUriToLibrary);
    const response = Promise.withResolvers<{ uri: string; contentType: string; byteCount: number }>();
    const downloaded = { uri: 'file:///cache/image-saves/epoch.png', contentType: 'image/png', byteCount: 12 };
    mockImageDownload.createDownload.mockReturnValueOnce('old-save').mockReturnValueOnce('current-save');
    mockImageDownload.download.mockImplementationOnce(() => response.promise).mockResolvedValueOnce(downloaded);
    const { SessionEpochHarness, advance } = sessionEpochHarness();
    const notify = jest.fn();
    const hook = await renderHook(
      ({ scope }: { scope: string }) =>
        useImagePreviewController({
          beforeSave: async () => undefined,
          contentSource: 'nodeseek',
          contentWidth: 360,
          notify,
          scope
        }),
      { wrapper: SessionEpochHarness, initialProps: { scope: 'nodeseek:0' } }
    );
    let pending: Promise<void> | undefined;
    try {
      const poster = 'file:///cache/first-epoch-poster.png';
      await act(() => hook.result.current.openImagePreview('https://www.nodeseek.com/epoch.png', undefined, poster));
      expect(imagePreviewItemAt(hook.result.current.imagePreview!, 0)?.displayUri).toBe(poster);
      const staleSave = hook.result.current.savePreviewImage;
      await act(async () => {
        pending = hook.result.current.savePreviewImage(0);
      });
      await waitFor(() => expect(mockImageDownload.download).toHaveBeenCalledTimes(1));
      const oldOptions = mockSaveImageUriToLibrary.mock.calls[0][1];
      await advance();
      // Changing accounts must cancel the download even if the route has not changed yet.
      expect(oldOptions.signal?.aborted).toBe(true);
      expect(oldOptions.assertCurrent).toThrow('取消');
      expect(mockImageDownload.cancelDownload.mock.calls).toEqual([['old-save']]);
      await hook.rerender({ scope: 'nodeseek:1' });
      expect(hook.result.current.imagePreview).toBeNull();
      await actResolveAndWait(response, () => pending, downloaded);
      expect(MediaLibrary.Asset.create).not.toHaveBeenCalled();
      expect(mockImageDownload.releaseDownload.mock.calls).toEqual([['old-save']]);
      expect(notify).not.toHaveBeenCalled();

      await act(() => staleSave(0));
      expect(mockSaveImageUriToLibrary).toHaveBeenCalledTimes(1);
      await act(() => hook.result.current.openImagePreview('https://www.nodeseek.com/current-epoch.png'));
      await act(() => hook.result.current.savePreviewImage(0));
      expect(mockSaveImageUriToLibrary.mock.calls[1][1].mediaContext.sessionIdentity).not.toBe(
        oldOptions.mediaContext.sessionIdentity
      );
      expect(MediaLibrary.Asset.create).toHaveBeenCalledTimes(1);
      expect(MediaLibrary.Asset.create).toHaveBeenCalledWith(downloaded.uri);
      expect(mockImageDownload.releaseDownload).toHaveBeenLastCalledWith('current-save');
      expect(notify.mock.calls).toEqual([['图片已保存']]);
    } finally {
      response.resolve(downloaded);
      await act(async () => pending);
      await hook.unmount();
    }
  });

  it('starts a new scope save while the old preparation waits and keeps the new save single-flight', async () => {
    const oldPreparation = Promise.withResolvers<void>();
    const newDownload = Promise.withResolvers<void>();
    const beforeSave = jest.fn<() => Promise<void>>().mockReturnValueOnce(oldPreparation.promise).mockResolvedValue();
    mockSaveImageUriToLibrary.mockImplementation(() => newDownload.promise);
    const notify = jest.fn();
    const view = await renderHook(
      ({ scope }: { scope: string }) =>
        useImagePreviewController({ scope, beforeSave, contentWidth: 360, contentSource: null, notify }),
      { initialProps: { scope: 'first' } }
    );
    let oldSave: Promise<void> | undefined;
    let currentSave: Promise<void> | undefined;
    try {
      await act(() => view.result.current.openImagePreview('https://images.example/first.jpg'));
      oldSave = view.result.current.savePreviewImage(0);
      await view.rerender({ scope: 'second' });
      await act(() => view.result.current.openImagePreview('https://images.example/second.jpg'));
      currentSave = view.result.current.savePreviewImage(0);
      await Promise.resolve();
      expect(mockSaveImageUriToLibrary).toHaveBeenCalledTimes(1);
      expect(mockSaveImageUriToLibrary.mock.calls[0][0]).toBe('https://images.example/second.jpg');
      oldPreparation.resolve();
      await oldSave;
      await view.result.current.savePreviewImage(0);
      expect(beforeSave).toHaveBeenCalledTimes(2);
      expect(mockSaveImageUriToLibrary).toHaveBeenCalledTimes(1);
    } finally {
      oldPreparation.resolve();
      newDownload.resolve();
      await Promise.all([oldSave, currentSave]);
    }
  });

  it('forwards NodeSeek media credentials to the save request', async () => {
    const imageUrl = 'https://www.nodeseek.com/uploads/private-topic.png';
    const displayUrl = 'https://www.nodeseek.com/uploads/private-topic-640.png';
    const hook = await renderPreview('nodeseek', {
      html: `<p><a class="lightbox" href="${imageUrl}"><img src="${displayUrl}"></a></p>`,
      nodeSeekMediaUserAgent: 'WZ-Controller-Test'
    });

    await act(() => {
      hook.result.current.openImagePreview(displayUrl, { width: 640, height: 360 });
    });
    expect(imagePreviewItemAt(hook.result.current.imagePreview!, 0)).toEqual({
      displayUri: displayUrl,
      originalUri: imageUrl,
      displaySize: { width: 640, height: 360 }
    });
    await actAndWait(() => hook.result.current.savePreviewImage(0));

    expect(mockSaveImageUriToLibrary).toHaveBeenCalledWith(
      imageUrl,
      {
        mediaContext: {
          contentSource: 'nodeseek',
          readLane: 'authenticated' as const,
          sessionIdentity: mediaSessionIdentityForSource(
            'nodeseek',
            initialForumSessionEpochs,
            'ready',
            'authenticated'
          )
        },
        nodeSeekUserAgent: 'WZ-Controller-Test',
        referrerPolicy: undefined,
        signal: expect.any(AbortSignal),
        assertCurrent: expect.any(Function)
      },
      expect.anything()
    );
  });

  it('keeps the Topic document and element policy through preview and saving', async () => {
    const imageUrl = 'https://i.imgur.com/v2ex-topic.png';
    const mediaReferrer = { documentUrl: 'https://www.v2ex.com/t/1233346' } as const;
    const hook = await renderPreview('v2ex', {
      html: `<img src="${imageUrl}" referrerpolicy="no-referrer">`,
      mediaReferrer
    });

    await act(() => {
      hook.result.current.openImagePreview(imageUrl, undefined, undefined, 'no-referrer');
    });
    expect(hook.result.current.imagePreview).toEqual(
      expect.objectContaining({ contentSource: 'v2ex', index: 0, referrer: mediaReferrer })
    );
    expect(imagePreviewItemAt(hook.result.current.imagePreview!, 0)).toEqual({
      displayUri: imageUrl,
      originalUri: imageUrl,
      referrerPolicy: 'no-referrer'
    });

    await actAndWait(() => hook.result.current.savePreviewImage(0));
    expect(mockSaveImageUriToLibrary).toHaveBeenCalledWith(
      imageUrl,
      {
        mediaContext: {
          contentSource: 'v2ex',
          readLane: 'public' as const,
          referrer: mediaReferrer,
          sessionIdentity: mediaSessionIdentityForSource('v2ex', initialForumSessionEpochs)
        },
        nodeSeekUserAgent: undefined,
        referrerPolicy: 'no-referrer',
        signal: expect.any(AbortSignal),
        assertCurrent: expect.any(Function)
      },
      expect.anything()
    );
  });

  it('keeps the exact body-rendered image as the preview continuity frame', async () => {
    const originalUrl = 'https://images.example/original.svg';
    const displayUrl = 'https://images.example/display.svg';
    const renderedPoster = 'file:///cache/svg-posters/body-visible.png';
    const hook = await renderPreview(null, {
      html: `<a class="lightbox" href="${originalUrl}"><img src="${displayUrl}"></a>`
    });

    await act(() => {
      hook.result.current.openImagePreview(displayUrl, { width: 640, height: 360 }, renderedPoster);
    });

    expect(imagePreviewItemAt(hook.result.current.imagePreview!, 0)).toEqual({
      displayUri: renderedPoster,
      originalUri: originalUrl,
      displaySize: { width: 640, height: 360 }
    });
  });

  it('prepares adjacent preview placeholders with the body width and DPR', async () => {
    const pixelRatioSpy = jest.spyOn(PixelRatio, 'get').mockReturnValue(2);
    const firstDisplayUrl = 'https://images.example/a-640.jpg';
    const hook = await renderPreview(null, {
      contentWidth: 300,
      html: [
        '<img src="https://images.example/a-fallback.jpg" data-original="https://images.example/a-original.jpg" srcset="https://images.example/a-320.jpg 320w, https://images.example/a-640.jpg 640w, https://images.example/a-1280.jpg 1280w">',
        '<img src="https://images.example/b-fallback.jpg" data-original="https://images.example/b-original.jpg" srcset="https://images.example/b-360.jpg 360w, https://images.example/b-720.jpg 720w, https://images.example/b-1440.jpg 1440w">'
      ].join('')
    });

    await act(() => {
      hook.result.current.openImagePreview(firstDisplayUrl);
    });

    expect(hook.result.current.imagePreview?.items).toEqual([
      { displayUri: firstDisplayUrl, originalUri: 'https://images.example/a-original.jpg' },
      { displayUri: 'https://images.example/b-720.jpg', originalUri: 'https://images.example/b-original.jpg' }
    ]);
    pixelRatioSpy.mockRestore();
  });

  it('opens a long gallery and prepares only the new images when paging in both directions', async () => {
    const makeReply = (floor: number) =>
      prepareReplyContent(
        {
          author: 'reader',
          commentId: floor,
          floor,
          createdAt: '',
          contentHtml: `<img src="https://images.invalid/${floor}.webp" srcset="https://images.invalid/${floor}-small.webp 400w, https://images.invalid/${floor}.webp 1000w">`
        },
        'linuxdo'
      );
    const group = (start: number, length: number) => Array.from({ length }, (_, index) => makeReply(index + start));
    let replies = group(100, 2000);
    const hook = await renderPreview('linuxdo');
    const register = () =>
      act(() =>
        hook.result.current.registerImagePreviewDescriptors(imagePreviewDescriptorsForReplies(replies, 'linuxdo', '42'))
      );
    async function open(floor: number, index: number) {
      const uri = 'https://images.invalid/' + floor;
      await act(() => hook.result.current.openImagePreview(uri + '-small.webp'));
      const gallery = hook.result.current.imagePreview!;
      expect(gallery.items).toHaveLength(replies.length);
      expect(gallery.index).toBe(index);
      expect(imagePreviewItemAt(gallery, index)).toMatchObject({
        originalUri: uri + '.webp',
        readingOrigin: { topicId: '42', floor }
      });
      await act(() => hook.result.current.closeImagePreview());
    }
    const parse = jest.spyOn(forumContentMedia, 'parseSrcsetCandidates');
    const relink = jest.spyOn(diagnostics, 'linkDiagnosticRefs');
    try {
      const images = imagePreviewDescriptorsForReplies(replies, 'linuxdo', '42');
      const first = images[0];
      const read = jest.fn(() => first);
      Object.defineProperty(images, 0, { get: read });
      await act(() => hook.result.current.registerImagePreviewDescriptors(images));
      await open(1480, 1380);
      parse.mockClear();
      relink.mockClear();
      read.mockClear();
      await act(() => hook.result.current.registerImagePreviewDescriptors(images));
      expect(read).not.toHaveBeenCalled();
      await register();
      await open(1480, 1380);
      expect(parse).not.toHaveBeenCalled();
      expect(relink).not.toHaveBeenCalled();
      for (const edge of ['prepend', 'append']) {
        const before = edge === 'prepend';
        const floor = before ? 70 : 2100;
        const batch = group(floor, 30);
        replies = before ? [...batch, ...replies] : [...replies, ...batch];
        parse.mockClear();
        await register();
        await open(floor, before ? 0 : replies.length - batch.length);
        await open(100, 30);
        expect(parse.mock.calls.length).toBeLessThanOrEqual(batch.length);
      }
    } finally {
      parse.mockRestore();
      relink.mockRestore();
      await hook.unmount();
    }
  });

  it('updates the preview resolution, document and source when reopening a gallery', async () => {
    let pixelRatio = 2;
    const pixelRatioSpy = jest.spyOn(PixelRatio, 'get').mockImplementation(() => pixelRatio);
    const firstUrl = 'https://images.example/first-640.webp';
    const secondUrl = 'https://images.example/second.webp';
    const previewImages = compiledForumContent({
      html: `<img src="${firstUrl}" srcset="${firstUrl} 640w, https://images.example/first-1280.webp 1280w, https://images.example/first-1920.webp 1920w"><img src="${secondUrl}">`,
      role: 'opening',
      source: 'nodeseek'
    }).previewImages;
    type Inputs = Pick<PreviewOptions, 'contentSource' | 'contentWidth' | 'mediaReferrer'>;
    const initial: Inputs = { contentSource: 'nodeseek', contentWidth: 300 };
    const hook = await renderHook(
      (props: Inputs) =>
        useImagePreviewController({ beforeSave: async () => undefined, ...props, notify: jest.fn(), scope: 'fixture' }),
      { initialProps: initial }
    );
    async function open(props: Inputs) {
      await hook.rerender(props);
      await act(() => hook.result.current.registerImagePreviewDescriptors(previewImages));
      await act(() => hook.result.current.openImagePreview(secondUrl));
      const gallery = hook.result.current.imagePreview!;
      await act(() => hook.result.current.closeImagePreview());
      return gallery;
    }
    try {
      expect((await open(initial)).items[0].displayUri).toBe(firstUrl);
      const wide = { ...initial, contentWidth: 600 };
      expect((await open(wide)).items[0].displayUri).toBe('https://images.example/first-1280.webp');
      pixelRatio = 3;
      expect((await open(wide)).items[0].displayUri).toBe('https://images.example/first-1920.webp');

      const documentUrl = 'https://www.nodeseek.com/post-1-1';
      expect((await open({ ...wide, mediaReferrer: { documentUrl } })).referrer?.documentUrl).toBe(documentUrl);
      const publicGallery = await open({ ...wide, contentSource: 'v2ex' });
      expect(publicGallery.contentSource).toBe('v2ex');
      expect(publicGallery.referrer).toBeUndefined();
    } finally {
      pixelRatioSpy.mockRestore();
    }
  });
});

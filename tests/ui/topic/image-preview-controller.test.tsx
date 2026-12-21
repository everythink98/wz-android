import { AuthenticatedMedia, authenticatedMediaLanes } from '../../helpers/media';
import { casePairs } from '../../helpers/casePairs';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { useLayoutEffect, useState, type ReactNode } from 'react';
import { PixelRatio } from 'react-native';
import * as MediaLibrary from 'expo-media-library';
import { compileForumContent, prepareReplyContent } from '@/domain/forum/topicContentSplit';
import * as forumContentMedia from '@/domain/forum/forumContentMedia';
import { imagePreviewDescriptorsForReplies } from '@/features/topic/model/replyListModel';
import { useImagePreviewController } from '@/features/topic/media/useImagePreviewController';
import { imagePreviewItemAt } from '@/platform/media/imagePreviewCatalog';
import { ForumSessionEpochProvider } from '@/platform/media/mediaSessionEpoch';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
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
    html && compileForumContent({ html, role: 'opening', source: contentSource || 'nodeseek' }).previewImages;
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
    await act(() => hook.result.current.savePreviewImage());
    await act(() => hook.result.current.savePreviewImage({ cover: cover + '?different', readPng }));
    expectNoCalls({ mockSaveImageUriToLibrary, readPng });
    await act(() => hook.result.current.savePreviewImage({ cover, readPng }));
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
    mockSaveImageUriToLibrary.mockResolvedValue(undefined);
    const hook = await renderPreview(null, { beforeSave, notify });
    await act(() => hook.result.current.openImagePreview(embedded));
    await act(async () => hook.result.current.savePreviewImage());
    expect(beforeSave).not.toHaveBeenCalled();
    expect(mockSaveImageUriToLibrary).toHaveBeenCalledWith(embedded, expect.anything(), expect.anything());
    await act(() => hook.result.current.openImagePreview(remote));
    await act(async () => hook.result.current.savePreviewImage());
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

    const firstSave = hook.result.current.savePreviewImage();
    const secondSave = hook.result.current.savePreviewImage();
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
    await act(() => hook.result.current.savePreviewImage());
    await act(() => hook.result.current.savePreviewImage());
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
    const pending = hook.result.current.savePreviewImage();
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
        oldSave = staleSave();
        await waitFor(() => expect(mockImageDownload.download).toHaveBeenCalledTimes(1));
        await act(() => hook.result.current.closeImagePreview());
        expect(mockImageDownload.cancelDownload.mock.calls).toEqual([['save-a']]);
        await act(() => hook.result.current.openImagePreview('https://images.invalid/b.png'));
        newSave = hook.result.current.savePreviewImage();
        await waitFor(() => expect(mockImageDownload.download).toHaveBeenCalledTimes(2));
        await actResolveAndWait(oldResponse, () => oldSave, oldFile);
        expectNoCalls({ notify, create: MediaLibrary.Asset.create });
        await act(() => hook.result.current.savePreviewImage());
        expect(mockImageDownload.download).toHaveBeenCalledTimes(2);
        await actResolveAndWait(newResponse, () => newSave, newFile);
        await act(staleSave);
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
      await queued();
    });
    expect(hook.result.current.imagePreview).toBeNull();
    expectNoCalls({ beforeSave, mockSaveImageUriToLibrary, notify });

    await act(() => hook.result.current.openImagePreview(uri));
    await act(queued);
    expectNoCalls({ beforeSave, mockSaveImageUriToLibrary, notify });
    await act(() => hook.result.current.savePreviewImage());
    expect(beforeSave).toHaveBeenCalledTimes(1);
    expect(mockSaveImageUriToLibrary).toHaveBeenCalledTimes(1);
    expect(mockSaveImageUriToLibrary).toHaveBeenCalledWith(uri, expect.anything(), expect.anything());
    expect(notify.mock.calls).toEqual([['图片已保存']]);
  });

  it('finishes saving the chosen image when the reader pages within the same preview', async () => {
    const notify = jest.fn();
    const pending = Promise.withResolvers<void>();
    mockSaveImageUriToLibrary.mockReturnValueOnce(pending.promise);
    const hook = await renderPreview('v2ex', {
      html: '<img src="https://images.invalid/a.jpg"><img src="https://images.invalid/b.jpg">',
      notify
    });
    await act(() => hook.result.current.openImagePreview('https://images.invalid/a.jpg'));
    const save = hook.result.current.savePreviewImage();
    await act(() => hook.result.current.selectPreviewImage(1));
    await actResolveAndWait(pending, () => save);
    expect(hook.result.current.imagePreview?.index).toBe(1);
    expect(mockSaveImageUriToLibrary.mock.calls.map(([uri]) => uri)).toEqual(['https://images.invalid/a.jpg']);
    expect(notify.mock.calls).toEqual([['图片已保存']]);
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
        pending = hook.result.current.savePreviewImage();
      });
      await waitFor(() => expect(mockImageDownload.download).toHaveBeenCalledTimes(1));
      const oldOptions = mockSaveImageUriToLibrary.mock.calls[0][1];
      await advance();
      await hook.rerender({ scope: 'nodeseek:1' });
      expect(hook.result.current.imagePreview).toBeNull();
      expect(oldOptions.signal?.aborted).toBe(true);
      expect(oldOptions.assertCurrent).toThrow('取消');
      expect(mockImageDownload.cancelDownload.mock.calls).toEqual([['old-save']]);
      await actResolveAndWait(response, () => pending, downloaded);
      expect(MediaLibrary.Asset.create).not.toHaveBeenCalled();
      expect(mockImageDownload.releaseDownload.mock.calls).toEqual([['old-save']]);
      expect(notify).not.toHaveBeenCalled();

      await act(staleSave);
      expect(mockSaveImageUriToLibrary).toHaveBeenCalledTimes(1);
      await act(() => hook.result.current.openImagePreview('https://www.nodeseek.com/current-epoch.png'));
      await act(() => hook.result.current.savePreviewImage());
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
      oldSave = view.result.current.savePreviewImage();
      await view.rerender({ scope: 'second' });
      await act(() => view.result.current.openImagePreview('https://images.example/second.jpg'));
      currentSave = view.result.current.savePreviewImage();
      await Promise.resolve();
      expect(mockSaveImageUriToLibrary).toHaveBeenCalledTimes(1);
      expect(mockSaveImageUriToLibrary.mock.calls[0][0]).toBe('https://images.example/second.jpg');
      oldPreparation.resolve();
      await oldSave;
      await view.result.current.savePreviewImage();
      expect(beforeSave).toHaveBeenCalledTimes(2);
      expect(mockSaveImageUriToLibrary).toHaveBeenCalledTimes(1);
    } finally {
      oldPreparation.resolve();
      newDownload.resolve();
      await Promise.all([oldSave, currentSave]);
    }
  });

  it('forwards NodeSeek media credentials to the save request', async () => {
    mockSaveImageUriToLibrary.mockResolvedValue();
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
    await actAndWait(() => hook.result.current.savePreviewImage());

    expect(mockSaveImageUriToLibrary).toHaveBeenCalledWith(
      imageUrl,
      {
        mediaContext: {
          contentSource: 'nodeseek',
          readLane: 'authenticated' as const,
          sessionIdentity: expect.stringMatching(/^nodeseek:/)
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
    mockSaveImageUriToLibrary.mockResolvedValue();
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

    await actAndWait(() => hook.result.current.savePreviewImage());
    expect(mockSaveImageUriToLibrary).toHaveBeenCalledWith(
      imageUrl,
      {
        mediaContext: {
          contentSource: 'v2ex',
          readLane: 'public' as const,
          referrer: mediaReferrer,
          sessionIdentity: expect.stringMatching(/^public:0:/)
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

  it('opens a registered 2000-image catalog without receiving source HTML', async () => {
    const urls = Array.from({ length: 2_000 }, (_, index) => `https://images.example/${index}.webp`);
    const previewImages = compileForumContent({
      html: urls.map((url) => `<img src="${url}">`).join(''),
      role: 'opening',
      source: 'nodeseek'
    }).previewImages;
    const hook = await renderPreview('nodeseek');

    await act(() => hook.result.current.registerImagePreviewDescriptors(previewImages));
    await act(() => hook.result.current.openImagePreview(urls[1_380]));

    expect(hook.result.current.imagePreview?.items).toHaveLength(2_000);
    expect(hook.result.current.imagePreview?.index).toBe(1_380);
  });

  it.each(casePairs(['prepend', 'append'], [300, 1000]))(
    'prepares only the thirty new reply images on %s after %i loaded replies',
    async (edge, count) => {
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
      const previous = Array.from({ length: count }, (_, index) => makeReply(index + 100));
      const added = Array.from({ length: 30 }, (_, index) =>
        makeReply(edge === 'prepend' ? index + 70 : index + 100 + count)
      );
      const next = edge === 'prepend' ? [...added, ...previous] : [...previous, ...added];
      const hook = await renderHook(() =>
        useImagePreviewController({
          beforeSave: async () => undefined,
          contentSource: 'linuxdo',
          contentWidth: 360,
          notify: jest.fn(),
          scope: 'fixture'
        })
      );
      const parse = jest.spyOn(forumContentMedia, 'parseSrcsetCandidates');
      try {
        await act(() =>
          hook.result.current.registerImagePreviewDescriptors(
            imagePreviewDescriptorsForReplies(previous, 'linuxdo', '42')
          )
        );
        parse.mockClear();
        await act(() =>
          hook.result.current.registerImagePreviewDescriptors(imagePreviewDescriptorsForReplies(next, 'linuxdo', '42'))
        );
        expect(parse).toHaveBeenCalledTimes(30);
        await act(() => hook.result.current.openImagePreview('https://images.invalid/100.webp'));
        expect(hook.result.current.imagePreview?.items).toHaveLength(count + 30);
        expect(hook.result.current.imagePreview?.index).toBe(edge === 'prepend' ? 30 : 0);
        expect(
          imagePreviewItemAt(hook.result.current.imagePreview!, edge === 'prepend' ? 30 : 0)?.readingOrigin
        ).toEqual({
          topicId: '42',
          floor: 100
        });
      } finally {
        parse.mockRestore();
        await hook.unmount();
      }
    }
  );

  it('keeps equivalent registrations and invalidates semantic catalog inputs', async () => {
    let pixelRatio = 2;
    const pixelRatioSpy = jest.spyOn(PixelRatio, 'get').mockImplementation(() => pixelRatio);
    const firstUrl = 'https://images.example/first-640.webp';
    const secondUrl = 'https://images.example/second.webp';
    const previewImages = compileForumContent({
      html: `<img src="${firstUrl}" srcset="${firstUrl} 640w, https://images.example/first-1280.webp 1280w"><img src="${secondUrl}">`,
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
    async function registerAndOpen(images = previewImages) {
      await act(() => hook.result.current.registerImagePreviewDescriptors(images));
      await act(() => hook.result.current.openImagePreview(secondUrl));
      return hook.result.current.imagePreview!.items[0];
    }
    async function reopen(props: Inputs, images = previewImages) {
      await act(() => hook.result.current.closeImagePreview());
      await hook.rerender(props);
      return registerAndOpen(images);
    }
    const firstCatalogItem = await registerAndOpen();
    expect(firstCatalogItem.displayUri).toBe(firstUrl);
    expect(await reopen({ ...initial }, [...previewImages])).toBe(firstCatalogItem);
    const wide = { ...initial, contentWidth: 700 };
    const widthCatalogItem = await reopen(wide);
    expect(widthCatalogItem.displayUri).toBe('https://images.example/first-1280.webp');
    pixelRatio = 3;
    const pixelRatioCatalogItem = await reopen({ ...wide });
    expect(pixelRatioCatalogItem).not.toBe(widthCatalogItem);
    const documentUrl = 'https://www.nodeseek.com/post-1-1';
    const referrerCatalogItem = await reopen({ ...wide, mediaReferrer: { documentUrl } });
    expect(referrerCatalogItem).not.toBe(pixelRatioCatalogItem);
    expect(hook.result.current.imagePreview?.referrer?.documentUrl).toBe(documentUrl);
    expect(await reopen({ ...wide, contentSource: 'v2ex', mediaReferrer: { documentUrl } })).not.toBe(
      referrerCatalogItem
    );

    const changedPreviewImages = [
      ...previewImages,
      ...compileForumContent({
        html: '<img src="https://images.example/third.webp">',
        role: 'opening',
        source: 'v2ex'
      }).previewImages
    ];
    await act(() => hook.result.current.closeImagePreview());
    const changedCatalogItem = await registerAndOpen(changedPreviewImages);
    expect(hook.result.current.imagePreview?.items).toHaveLength(3);

    await act(() => hook.result.current.closeImagePreview());
    expect(await registerAndOpen([...changedPreviewImages])).toBe(changedCatalogItem);

    pixelRatioSpy.mockRestore();
  });

  it('rebuilds the ready catalog when the same source advances its media session', async () => {
    const imageUrl = 'https://www.nodeseek.com/uploads/session-scoped.webp';
    const { SessionEpochHarness, advance } = sessionEpochHarness();
    const hook = await renderPreview('nodeseek', { html: `<img src="${imageUrl}">` }, SessionEpochHarness);

    await act(() => hook.result.current.openImagePreview(imageUrl));
    const firstSessionItem = hook.result.current.imagePreview!.items[0];
    await act(() => hook.result.current.closeImagePreview());

    await advance();
    await act(() => hook.result.current.openImagePreview(imageUrl));

    expect(hook.result.current.imagePreview!.items[0]).not.toBe(firstSessionItem);
  });
});

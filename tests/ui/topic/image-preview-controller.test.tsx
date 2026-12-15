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
import { useImagePreviewController as useRawImagePreviewController } from '@/features/topic/media/useImagePreviewController';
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

const compiledPreviewImages = new Map<string, ReturnType<typeof compileForumContent>['previewImages']>();

function useImagePreviewController({
  htmlParts,
  scope = 'fixture',
  ...options
}: Omit<Parameters<typeof useRawImagePreviewController>[0], 'scope'> & { htmlParts?: string[]; scope?: string }) {
  const controller = useRawImagePreviewController({ ...options, scope });
  const cacheKey = htmlParts ? `${options.contentSource || 'nodeseek'}\n${htmlParts.join('\n')}` : '';
  let previewImages = cacheKey ? compiledPreviewImages.get(cacheKey) : undefined;
  if (cacheKey && !previewImages) {
    previewImages = htmlParts!.flatMap(
      (html) =>
        compileForumContent({ html, role: 'opening', source: options.contentSource || 'nodeseek' }).previewImages
    );
    compiledPreviewImages.set(cacheKey, previewImages);
  }
  useLayoutEffect(() => {
    if (previewImages) controller.registerImagePreviewDescriptors(previewImages);
  }, [controller.registerImagePreviewDescriptors, previewImages]);
  return controller;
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
    const hook = await renderHook(() =>
      useImagePreviewController({ contentSource: 'linuxdo', contentWidth: 320, notify, beforeSave })
    );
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
    const hook = await renderHook(() =>
      useImagePreviewController({
        beforeSave,
        contentSource: null,
        contentWidth: 360,
        notify
      })
    );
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
    const hook = await renderHook(() =>
      useImagePreviewController({
        contentSource: null,
        contentWidth: 360,
        htmlParts: ['<p><img src="https://images.example/photo.jpg"></p>'],
        notify
      })
    );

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
    const hook = await renderHook(() =>
      useImagePreviewController({ contentSource: 'nodeseek', contentWidth: 360, notify })
    );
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
    const hook = await renderHook(() =>
      useImagePreviewController({ contentSource: 'nodeseek', contentWidth: 360, notify })
    );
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

  it('cancels the native save on a session change and prevents its late file from entering the library', async () => {
    const { saveImageUriToLibrary } = jest.requireActual<{ saveImageUriToLibrary: SaveImage }>(
      '@/platform/media/imageSave'
    );
    mockSaveImageUriToLibrary.mockImplementation(saveImageUriToLibrary);
    const response = Promise.withResolvers<{ uri: string; contentType: string; byteCount: number }>();
    const downloaded = { uri: 'file:///cache/image-saves/epoch.png', contentType: 'image/png', byteCount: 12 };
    mockImageDownload.createDownload.mockReturnValueOnce('old-save').mockReturnValueOnce('current-save');
    mockImageDownload.download.mockImplementationOnce(() => response.promise).mockResolvedValueOnce(downloaded);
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
        <ForumSessionEpochProvider sessionEpochs={{ ...initialForumSessionEpochs, nodeseek: epoch }}>
          {children}
        </ForumSessionEpochProvider>
      );
    }
    const notify = jest.fn();
    const hook = await renderHook(
      ({ scope }: { scope: string }) =>
        useImagePreviewController({ contentSource: 'nodeseek', contentWidth: 360, notify, scope }),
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
      await act(() => setEpoch?.(1));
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
        useImagePreviewController({
          scope,
          beforeSave,
          contentWidth: 360,
          contentSource: null,
          notify
        }),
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
    const hook = await renderHook(() =>
      useImagePreviewController({
        contentSource: 'nodeseek',
        contentWidth: 360,
        htmlParts: [`<p><a class="lightbox" href="${imageUrl}"><img src="${displayUrl}"></a></p>`],
        nodeSeekMediaUserAgent: 'WZ-Controller-Test',
        notify: jest.fn()
      })
    );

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
    const hook = await renderHook(() =>
      useImagePreviewController({
        contentSource: 'v2ex',
        contentWidth: 360,
        htmlParts: [`<img src="${imageUrl}" referrerpolicy="no-referrer">`],
        mediaReferrer,
        notify: jest.fn()
      })
    );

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
    const hook = await renderHook(() =>
      useImagePreviewController({
        contentSource: null,
        contentWidth: 360,
        htmlParts: [`<a class="lightbox" href="${originalUrl}"><img src="${displayUrl}"></a>`],
        notify: jest.fn()
      })
    );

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
    const hook = await renderHook(() =>
      useImagePreviewController({
        contentSource: null,
        contentWidth: 300,
        htmlParts: [
          [
            '<img src="https://images.example/a-fallback.jpg" data-original="https://images.example/a-original.jpg" srcset="https://images.example/a-320.jpg 320w, https://images.example/a-640.jpg 640w, https://images.example/a-1280.jpg 1280w">',
            '<img src="https://images.example/b-fallback.jpg" data-original="https://images.example/b-original.jpg" srcset="https://images.example/b-360.jpg 360w, https://images.example/b-720.jpg 720w, https://images.example/b-1440.jpg 1440w">'
          ].join('')
        ],
        notify: jest.fn()
      })
    );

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
    const hook = await renderHook(() =>
      useImagePreviewController({
        contentSource: 'nodeseek',
        contentWidth: 360,
        notify: jest.fn()
      })
    );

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
        useRawImagePreviewController({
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
    const hook = await renderHook(
      ({
        contentSource,
        mediaReferrer,
        width
      }: {
        contentSource: 'nodeseek' | 'v2ex';
        mediaReferrer?: { documentUrl: string };
        width: number;
      }) =>
        useRawImagePreviewController({
          contentSource,
          contentWidth: width,
          mediaReferrer,
          notify: jest.fn(),
          scope: 'fixture'
        }),
      {
        initialProps: {
          contentSource: 'nodeseek' as const,
          mediaReferrer: undefined,
          width: 300
        }
      }
    );

    await act(() => hook.result.current.registerImagePreviewDescriptors(previewImages));
    await act(() => hook.result.current.openImagePreview(secondUrl));
    const firstCatalogItem = hook.result.current.imagePreview!.items[0];
    expect(firstCatalogItem.displayUri).toBe(firstUrl);

    await act(() => hook.result.current.closeImagePreview());
    await hook.rerender({
      contentSource: 'nodeseek',
      mediaReferrer: undefined,
      width: 300
    });
    await act(() => hook.result.current.registerImagePreviewDescriptors([...previewImages]));
    await act(() => hook.result.current.openImagePreview(secondUrl));
    expect(hook.result.current.imagePreview!.items[0]).toBe(firstCatalogItem);

    await act(() => hook.result.current.closeImagePreview());
    await hook.rerender({
      contentSource: 'nodeseek',
      mediaReferrer: undefined,
      width: 700
    });
    await act(() => hook.result.current.registerImagePreviewDescriptors(previewImages));
    await act(() => hook.result.current.openImagePreview(secondUrl));
    expect(hook.result.current.imagePreview!.items[0].displayUri).toBe('https://images.example/first-1280.webp');
    const widthCatalogItem = hook.result.current.imagePreview!.items[0];

    pixelRatio = 3;
    await act(() => hook.result.current.closeImagePreview());
    await hook.rerender({
      contentSource: 'nodeseek',
      mediaReferrer: undefined,
      width: 700
    });
    await act(() => hook.result.current.registerImagePreviewDescriptors(previewImages));
    await act(() => hook.result.current.openImagePreview(secondUrl));
    expect(hook.result.current.imagePreview!.items[0]).not.toBe(widthCatalogItem);
    const pixelRatioCatalogItem = hook.result.current.imagePreview!.items[0];

    await act(() => hook.result.current.closeImagePreview());
    await hook.rerender({
      contentSource: 'nodeseek',
      mediaReferrer: { documentUrl: 'https://www.nodeseek.com/post-1-1' },
      width: 700
    });
    await act(() => hook.result.current.registerImagePreviewDescriptors(previewImages));
    await act(() => hook.result.current.openImagePreview(secondUrl));
    expect(hook.result.current.imagePreview!.items[0]).not.toBe(pixelRatioCatalogItem);
    expect(hook.result.current.imagePreview?.referrer?.documentUrl).toBe('https://www.nodeseek.com/post-1-1');
    const referrerCatalogItem = hook.result.current.imagePreview!.items[0];

    await act(() => hook.result.current.closeImagePreview());
    await hook.rerender({
      contentSource: 'v2ex',
      mediaReferrer: { documentUrl: 'https://www.nodeseek.com/post-1-1' },
      width: 700
    });
    await act(() => hook.result.current.registerImagePreviewDescriptors(previewImages));
    await act(() => hook.result.current.openImagePreview(secondUrl));
    expect(hook.result.current.imagePreview!.items[0]).not.toBe(referrerCatalogItem);

    const changedPreviewImages = [
      ...previewImages,
      ...compileForumContent({
        html: '<img src="https://images.example/third.webp">',
        role: 'opening',
        source: 'v2ex'
      }).previewImages
    ];
    await act(() => hook.result.current.closeImagePreview());
    await act(() => hook.result.current.registerImagePreviewDescriptors(changedPreviewImages));
    await act(() => hook.result.current.openImagePreview(secondUrl));
    expect(hook.result.current.imagePreview?.items).toHaveLength(3);
    const changedCatalogItem = hook.result.current.imagePreview!.items[0];

    await act(() => hook.result.current.closeImagePreview());
    await act(() => hook.result.current.registerImagePreviewDescriptors([...changedPreviewImages]));
    await act(() => hook.result.current.openImagePreview(secondUrl));
    expect(hook.result.current.imagePreview!.items[0]).toBe(changedCatalogItem);

    pixelRatioSpy.mockRestore();
  });

  it('rebuilds the ready catalog when the same source advances its media session', async () => {
    const imageUrl = 'https://www.nodeseek.com/uploads/session-scoped.webp';
    let setSessionEpoch: ((epoch: number) => void) | undefined;
    const SessionEpochHarness = ({ children }: { children: ReactNode }) => {
      const [sessionEpoch, updateSessionEpoch] = useState(0);
      useLayoutEffect(() => {
        setSessionEpoch = updateSessionEpoch;
        return () => {
          setSessionEpoch = undefined;
        };
      }, []);
      return (
        <ForumSessionEpochProvider sessionEpochs={{ ...initialForumSessionEpochs, nodeseek: sessionEpoch }}>
          {children}
        </ForumSessionEpochProvider>
      );
    };
    const hook = await renderHook(
      () =>
        useImagePreviewController({
          contentSource: 'nodeseek',
          contentWidth: 360,
          htmlParts: [`<img src="${imageUrl}">`],
          notify: jest.fn()
        }),
      { wrapper: SessionEpochHarness }
    );

    await act(() => hook.result.current.openImagePreview(imageUrl));
    const firstSessionItem = hook.result.current.imagePreview!.items[0];
    await act(() => hook.result.current.closeImagePreview());

    await act(() => setSessionEpoch?.(1));
    await act(() => hook.result.current.openImagePreview(imageUrl));

    expect(hook.result.current.imagePreview!.items[0]).not.toBe(firstSessionItem);
  });
});

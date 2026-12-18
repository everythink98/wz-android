import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { type ComponentProps } from 'react';
import { AccessibilityInfo, NativeModules, PixelRatio, Platform, StyleSheet } from 'react-native';
import { TouchableRipple } from 'react-native-paper';
import type { Image } from 'expo-image';
import { TopicShareSheet } from '@/features/topic/components/TopicShareSheet';
import * as compatibleImages from '@/platform/media/compatibleImageSources';
import { imageSourceFromUrl } from '@/platform/media/imageRequestSource';
import * as svgPosterRenderer from '@/platform/media/svgPosterRenderer';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';
import type { TopicDetail } from '@/domain/forum/models';
import type { ForumMediaRequestContext } from '@/platform/media/mediaRequestContext';
import { act, fireEvent, render, within } from '../render';
import { actResolveAndWait } from '../../helpers/actAndWait';
import { layoutEvent } from '../../helpers/nativeEvents';
import { expectNoCalls, expectTexts } from '../checks';
import { createTestTopic } from '../../helpers/topicFixtures';

const native = require('react-native') as typeof import('react-native');

const mockShareAsync = jest.fn<(uri: string, options: unknown) => Promise<void>>();
const mockCreateAsset = jest.fn<(uri: string) => Promise<void>>();
const mockRequestPermissions = jest.fn<() => Promise<{ granted: boolean }>>();
const mockLongCapture = jest.fn<(id: string, tag: number) => Promise<{ uri: string; width: number; height: number }>>();
const mockCancelLongCapture = jest.fn<(id: string) => void>();
const mockCreateImageLoad = jest.fn<() => string>();
const mockCancelImageLoad = jest.fn<(id: string) => void>();
const mockImagePacking = jest.fn<(enabled: boolean) => void>();
const mockReleaseLongCapture = jest.fn<(id: string) => void>();
let mockLongCaptureAvailable = true;
const mockFiles = new Map<string, Uint8Array>();
let mockCopyWait: Promise<void> | undefined;
const mockLoadImage = jest.fn<
  (
    source: { uri: string },
    options: unknown
  ) => Promise<{
    uri: string;
    width: number;
    height: number;
    release: () => void;
  } | null>
>();
const mockReleaseImage = jest.fn<() => void>();
const mockLegacyImage = jest.fn<typeof mockLoadImage>();
const mockAvatarPath = jest.fn<(key: string) => Promise<string | null>>();

jest.mock('expo', () => {
  const actual = jest.requireActual<typeof import('expo')>('expo');
  return {
    ...actual,
    requireOptionalNativeModule: (name: string) =>
      name === 'TopicShareCapture'
        ? mockLongCaptureAvailable
          ? {
              createImageLoad: mockCreateImageLoad,
              cancelImageLoad: mockCancelImageLoad,
              loadImage: (_id: string, source: { uri: string }, maxWidth: number, maxHeight: number, pack: boolean) => {
                mockImagePacking(pack);
                return mockLoadImage(source, { maxWidth, maxHeight });
              },
              createCapture: () => 'long-capture',
              capture: (id: string, tag: number) => mockLongCapture(id, tag),
              cancelCapture: (id: string) => mockCancelLongCapture(id),
              releaseCapture: (id: string) => mockReleaseLongCapture(id)
            }
          : null
        : actual.requireOptionalNativeModule(name)
  };
});

jest.mock('expo-image', () => {
  const ReactModule = require('react') as typeof React;
  const { View } = require('react-native') as typeof import('react-native');
  return {
    Image: Object.assign((props: ComponentProps<typeof Image>) => ReactModule.createElement(View, props), {
      loadAsync: (source: { uri: string }, options: unknown) => mockLegacyImage(source, options),
      getCachePathAsync: (key: string) => mockAvatarPath(key)
    })
  };
});
jest.mock('expo-sharing', () => ({
  isAvailableAsync: async () => true,
  shareAsync: (uri: string, options: unknown) => mockShareAsync(uri, options)
}));
jest.mock('expo-media-library', () => ({
  Asset: { create: (uri: string) => mockCreateAsset(uri) },
  requestPermissionsAsync: () => mockRequestPermissions()
}));
jest.mock('expo-file-system/legacy', () => ({
  ...jest.requireActual<typeof import('expo-file-system/legacy')>('expo-file-system/legacy'),
  getInfoAsync: async (uri: string) => ({
    uri,
    exists: mockFiles.has(uri),
    isDirectory: false,
    size: mockFiles.get(uri)?.length || 0,
    modificationTime: 0
  })
}));
jest.mock('@/platform/android/secureRandom', () => ({
  nativeSecureRandomHex: async () => 'a'.repeat(32)
}));
jest.mock('expo-file-system', () => {
  type MockPart = string | { uri: string };
  class File {
    uri: string;
    constructor(...parts: MockPart[]) {
      this.uri = parts.map((part) => (typeof part === 'string' ? part : part.uri)).join('/');
    }
    get exists() {
      return mockFiles.has(this.uri);
    }
    get size() {
      return mockFiles.get(this.uri)?.length || 0;
    }
    async copy(target: File) {
      const bytes = mockFiles.get(this.uri);
      if (!bytes) throw new Error('File missing');
      await mockCopyWait;
      mockFiles.set(target.uri, bytes.slice());
    }
    delete() {
      mockFiles.delete(this.uri);
    }
  }
  class Directory {
    uri: string;
    constructor(...parts: MockPart[]) {
      this.uri = parts.map((part) => (typeof part === 'string' ? part : part.uri)).join('/');
    }
    create() {}
    list() {
      return [];
    }
  }
  return { Directory, File, Paths: { cache: 'file:///cache' } };
});

const captureUri = 'file:///cache/capture.png';
const imageBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
const mediaContext: ForumMediaRequestContext = { contentSource: 'v2ex', sessionIdentity: 'public:0' };
const topic: TopicDetail = {
  ...createTestTopic('v2ex', 'share-proof', {
    title: '完整主帖长图',
    author: '正文作者',
    createdAt: '2026-10-02T04:00:00Z'
  }),
  contentHtml: '<p>主帖开头</p><p>主帖结尾</p>',
  replies: []
};

function renderShareSheet(item: TopicDetail = topic) {
  const context = { ...mediaContext, contentSource: item.source };
  return render(<TopicShareSheet topic={item} mediaContext={context} onClose={jest.fn()} />);
}

async function layout(view: Awaited<ReturnType<typeof render>>, height = 1200) {
  await fireEvent(view.getByTestId('topic-share-content'), 'contentSizeChange', 400, height);
}

async function settleFrames() {
  await act(async () => jest.advanceTimersByTime(40));
}

const originalSvgModule = Object.getOwnPropertyDescriptor(NativeModules, 'SvgRendererModule');

function installSvgRenderer(fetchSvgDocument: unknown, renderPoster: unknown) {
  const cancelSvgRequest = jest.fn();
  Object.defineProperty(NativeModules, 'SvgRendererModule', {
    configurable: true,
    value: { fetchSvgDocument, renderPoster, cancelSvgRequest }
  });
  return cancelSvgRequest;
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['performance'] });
  jest.spyOn(PixelRatio, 'get').mockReturnValue(1);
  jest.spyOn(native, 'findNodeHandle').mockReturnValue(73);
  mockLongCapture.mockReset().mockImplementation(async () => {
    mockFiles.set(captureUri, imageBytes);
    return { uri: captureUri, width: 1080, height: 30_000 };
  });
  mockCancelLongCapture.mockReset();
  let imageId = 0;
  mockCreateImageLoad.mockReset().mockImplementation(() => String(++imageId));
  mockCancelImageLoad.mockReset();
  mockImagePacking.mockReset();
  mockLongCaptureAvailable = true;
  mockReleaseLongCapture.mockReset().mockImplementation(() => mockFiles.delete(captureUri));
  mockShareAsync.mockReset().mockResolvedValue(undefined);
  mockCreateAsset.mockReset().mockResolvedValue(undefined);
  mockRequestPermissions.mockReset().mockResolvedValue({ granted: true });
  mockFiles.clear();
  mockFiles.set(captureUri, imageBytes);
  mockCopyWait = undefined;
  mockReleaseImage.mockReset();
  mockLegacyImage.mockReset().mockImplementation(mockLoadImage);
  mockAvatarPath.mockReset().mockResolvedValue(null);
  mockLoadImage.mockReset().mockImplementation(async ({ uri }) => ({
    uri,
    width: 640,
    height: 480,
    release: mockReleaseImage
  }));
});

afterEach(() => {
  if (originalSvgModule) Object.defineProperty(NativeModules, 'SvgRendererModule', originalSvgModule);
  else delete NativeModules.SvgRendererModule;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('Topic body image sharing', () => {
  it.each(['light', 'dark'] as const)('keeps the %s modal background behind the export paper', async (mode) => {
    const settings = { ...createEmptyReaderData().settings, theme: mode };
    const theme = createTheme(settings);
    const view = await render(
      <ReaderStyleProvider value={{ settings: resolveReaderStyleSettings(settings), theme }}>
        <TopicShareSheet topic={topic} mediaContext={mediaContext} onClose={jest.fn()} />
      </ReaderStyleProvider>
    );
    expect(view.root?.queryAll((node) => String(node.type) === 'Modal')[0]?.props.backdropColor).toBe(theme.surface);
  });

  it('balances the title between equal-width toolbar slots when only close is shown', async () => {
    const view = await renderShareSheet();
    const toolbar = view.getByRole('header', { name: '正文长图' }).parent!.parent!;
    const spacer = toolbar.children.at(-1)!;
    if (typeof spacer === 'string') throw new Error('Expected a toolbar spacer');
    let close = view.getByRole('button', { name: '关闭' });
    while (StyleSheet.flatten(close.props.style)?.width === undefined) close = close.parent!;
    expect(StyleSheet.flatten(spacer.props.style).width).toBe(StyleSheet.flatten(close.props.style).width);
  });

  it('keeps the export typography and action layout independent at opposite sizes', async () => {
    const window = native.Dimensions.get('window');
    const changeWindow = (nextWindow: typeof window) => act(async () => native.Dimensions.set({ window: nextWindow }));
    const tree = (uiFontScale: number, fontScale: number) => {
      const settings = { ...createEmptyReaderData().settings, uiFontScale, fontScale, uiFontFamily: 'system' as const };
      return (
        <ReaderStyleProvider value={{ settings, theme: createTheme(settings) }}>
          <TopicShareSheet topic={topic} mediaContext={mediaContext} onClose={jest.fn()} />
        </ReaderStyleProvider>
      );
    };
    try {
      await changeWindow({ ...window, width: 400, fontScale: 1 });
      const view = await render(tree(0.85, 1.4));
      const actionDirection = () =>
        view.getByTestId('topic-share-actions').children.flatMap((child) => {
          if (typeof child === 'string') return [];
          const style = StyleSheet.flatten(child.props.style);
          return style?.gap === 12 ? [style.flexDirection] : [];
        });
      expect(actionDirection()).toContain('row');
      expect(view.getByText('正文长图')).toHaveStyle({ fontFamily: 'sans-serif', fontSize: 14 });
      expect(view.getByText(topic.title)).toHaveStyle({ fontFamily: 'WzNotoSansSC', fontSize: 29 });

      await view.rerender(tree(1.4, 0.85));
      expect(actionDirection()).toContain('column');
      expect(view.getByText('正文长图')).toHaveStyle({ fontFamily: 'sans-serif', fontSize: 24 });
      expect(view.getByText(topic.title)).toHaveStyle({ fontFamily: 'WzNotoSansSC', fontSize: 18 });
    } finally {
      await changeWindow(window);
    }
  });

  it.each([
    ['v2ex', 'V2EX'],
    ['nodeseek', 'NodeSeek'],
    ['linuxdo', 'linux.do'],
    ['yaohuo', '妖火']
  ] as const)('credits %s and keeps its original URL and QR in the exported content', async (source, label) => {
    const item = {
      ...createTestTopic(source, '123456', {
        title: '你桌上用了最久的东西是什么？',
        author: topic.author,
        createdAt: topic.createdAt,
        category: '分享发现',
        replyCount: 36,
        viewCount: 2710
      }),
      contentHtml: topic.contentHtml,
      replies: []
    };
    const view = await renderShareSheet(item);
    const paper = within(view.getByTestId('topic-share-content'));
    expect(paper.getByRole('header', { name: item.title })).toHaveTextContent(item.title);
    for (const text of [label, '分享发现', item.author, '阅坛', item.url]) {
      expect(paper.getByText(text)).toBeTruthy();
    }
    expect(paper.getByLabelText('36 回复')).toBeTruthy();
    expect(paper.getByLabelText('2710 浏览')).toBeTruthy();
    expect(paper.getByRole('image', { name: '原帖二维码' })).toBeTruthy();
    await layout(view);
    expect(view.getByRole('button', { name: '分享图片' })).toBeEnabled();
    expectNoCalls({ mockLoadImage, mockAvatarPath });
  });

  it('uses the cached author photo only after it is displayed, without requesting it from the site', async () => {
    mockAvatarPath.mockResolvedValue('/cache/avatar.png');
    const view = await renderShareSheet({ ...topic, authorAvatar: 'https://cdn.v2ex.com/avatar/author.png' });
    await layout(view);
    const image = view.getByTestId('topic-share-avatar', { includeHiddenElements: true });
    expect(image.props.source.uri).toBe('file:///cache/avatar.png');
    expect(view.getByRole('button', { name: '分享图片' })).toBeDisabled();
    await fireEvent(image, 'display');
    expect(view.getByRole('button', { name: '分享图片' })).toBeEnabled();
    expectNoCalls({ mockLoadImage });
  });

  it.each(['cache lookup', 'display', 'display after retry'] as const)(
    'ends a preview when avatar %s never settles and accepts only the next preview',
    async (phase) => {
      mockAvatarPath.mockResolvedValue('/cache/avatar.png');
      if (phase === 'cache lookup') mockAvatarPath.mockReturnValueOnce(new Promise(() => {}));
      const withBody = phase === 'display after retry';
      const view = await renderShareSheet({
        ...topic,
        authorAvatar: 'https://cdn.v2ex.com/avatar/author.png',
        contentHtml: withBody ? '<img src="https://example.com/body.png" alt="正文图">' : '<p>正文</p>'
      });
      const avatar = () => view.getByTestId('topic-share-avatar', { includeHiddenElements: true });
      const retry = () => fireEvent.press(view.getByRole('button', { name: '重新加载图片' }));
      const finishBody = async () => {
        if (withBody) {
          await fireEvent(view.getByLabelText('正文图'), 'load', { source: { width: 320, height: 200 } });
          await fireEvent(view.getByLabelText('正文图'), 'display');
        }
        await layout(view);
      };
      if (withBody) {
        await fireEvent(avatar(), 'display');
        await act(async () => jest.advanceTimersByTime(30_000));
        await retry();
      }
      await finishBody();
      const late: ComponentProps<typeof Image> | undefined = phase === 'cache lookup' ? undefined : avatar().props;
      await act(async () => jest.advanceTimersByTime(30_000));
      expect(view.getByRole('alert')).toHaveTextContent(/图片加载超时/);
      await act(() => late?.onDisplay?.());
      expect(view.getByRole('button', { name: '分享图片' })).toBeDisabled();
      await retry();
      await finishBody();
      await fireEvent(avatar(), 'display');
      expect(view.getByRole('button', { name: '分享图片' })).toBeEnabled();
    }
  );

  it.each(['before timeout', 'after retry'] as const)(
    'requires the retried preview’s own avatar even if the old image displays %s',
    async (timing) => {
      mockAvatarPath.mockResolvedValue('/cache/avatar.png');
      const view = await renderShareSheet({
        ...topic,
        authorAvatar: 'https://cdn.v2ex.com/avatar/author.png',
        contentHtml: '<img src="https://example.com/body.png" alt="正文图">'
      });
      const avatar = () => view.getByTestId('topic-share-avatar', { includeHiddenElements: true });
      const previous: ComponentProps<typeof Image> = avatar().props;
      if (timing === 'before timeout') await fireEvent(avatar(), 'display');
      await act(async () => jest.advanceTimersByTime(30_000));
      await fireEvent.press(view.getByRole('button', { name: '重新加载图片' }));
      if (timing === 'after retry') await act(() => previous.onDisplay?.());
      await fireEvent(view.getByLabelText('正文图'), 'load', { source: { width: 320, height: 200 } });
      await fireEvent(view.getByLabelText('正文图'), 'display');
      await layout(view);
      const share = () => view.getByRole('button', { name: '分享图片' });
      await fireEvent.press(share());
      await settleFrames();
      expect(mockLongCapture).not.toHaveBeenCalled();
      expect(view.getByRole('button', { name: '保存到相册' })).toBeDisabled();
      await fireEvent(avatar(), 'display');
      await fireEvent.press(share());
      await settleFrames();
      expect(mockLongCapture).toHaveBeenCalledTimes(1);
    }
  );

  it.each([null, '/cache/expired.png'])('keeps a missing or unreadable avatar optional (%s)', async (path) => {
    mockAvatarPath.mockResolvedValue(path);
    const view = await renderShareSheet({
      ...topic,
      authorAvatar: 'https://cdn.v2ex.com/avatar/author.png',
      replyCount: 0,
      viewCount: undefined
    });
    await layout(view);
    if (path) await fireEvent(view.getByTestId('topic-share-avatar', { includeHiddenElements: true }), 'error');
    expect(view.getByText('正', { includeHiddenElements: true })).toBeTruthy();
    expect(view.getByLabelText('0 回复')).toBeTruthy();
    expect(view.queryByLabelText(/ 浏览$/)).toBeNull();
    expect(view.getByRole('button', { name: '保存到相册' })).toBeEnabled();
    expectNoCalls({ mockLoadImage });
  });

  it.each([
    'https://visual.invalid/t/123456',
    'https://www.v2ex.com/t/654321',
    'https://linux.do/t/123456',
    'https://www.v2ex.com/t/123456?' + 'a'.repeat(500)
  ])('prints the link alone if it mismatches the topic or would make a dense QR code (%#)', async (url) => {
    const view = await renderShareSheet({ ...topic, id: '123456', url, author: '', createdAt: '' });
    const paper = within(view.getByTestId('topic-share-content'));
    expect(paper.getByText(url)).toBeTruthy();
    expect(paper.queryByRole('image', { name: '原帖二维码' })).toBeNull();
    await layout(view);
    expect(view.getByRole('button', { name: '保存到相册' })).toBeEnabled();
  });

  it('uses reading typography and preserves safe alignment and emphasis in the exported body', async () => {
    const view = await renderShareSheet({
      ...topic,
      contentHtml:
        '<h2>正文标题</h2><p style="text-align:right;color:#bb2222"><span class="bbcode-s">右对齐删除线</span></p><font size="5">放大正文</font>'
    });
    expect(view.getByText('正文标题')).toHaveStyle({ fontSize: 20, lineHeight: 28, fontFamily: 'WzNotoSansSC' });
    expect(view.getByText('右对齐删除线')).toHaveStyle({ textDecorationLine: 'line-through' });
    expect(view.getByText('右对齐删除线')).toHaveStyle({ textAlign: 'right', color: '#bb2222' });
    expect(view.getByText('放大正文')).toHaveStyle({ fontSize: 24, lineHeight: 36 });
  });

  it.each([1, 3])('exports short Android bodies at the same resolution at density %s', async (density) => {
    jest.replaceProperty(Platform, 'OS', 'android');
    jest.spyOn(PixelRatio, 'get').mockReturnValue(density);
    jest.spyOn(native, 'findNodeHandle').mockReturnValue(73);
    const view = await renderShareSheet();
    await layout(view, 1200);
    await fireEvent.press(view.getByRole('button', { name: '分享图片' }));
    await settleFrames();
    expect(mockLongCapture).toHaveBeenCalledWith('long-capture', 73);
    expect(mockShareAsync).toHaveBeenCalledTimes(1);
  });

  it('decodes original image detail for export independently of the preview size and releases it on unmount', async () => {
    const view = await renderShareSheet({
      ...topic,
      contentHtml: '<img src="https://example.com/original.png" alt="原图">'
    });
    expect(mockLoadImage).toHaveBeenCalledWith(expect.objectContaining({ uri: 'https://example.com/original.png' }), {
      maxWidth: 1440,
      maxHeight: 10_000
    });
    await view.unmount();
    expect(mockReleaseImage).toHaveBeenCalledTimes(1);
  });

  it.each([
    [3, true, 10_000],
    [5, false, 6990]
  ] as const)(
    'uses one decode for %i images when the batch fits or the new loader is unavailable',
    async (count, available, maxHeight) => {
      mockLongCaptureAvailable = available;
      const urls = Array.from({ length: count }, (_, i) => `https://example.com/${i}.png`);
      const view = await renderShareSheet({ ...topic, contentHtml: urls.map((uri) => `<img src="${uri}">`).join('') });
      expect(mockLoadImage).toHaveBeenCalledWith(expect.objectContaining({ uri: urls[0] }), {
        maxWidth: 1440,
        maxHeight
      });
      if (available) {
        expect(mockLegacyImage).not.toHaveBeenCalled();
        expect(mockImagePacking).toHaveBeenCalledWith(false);
      } else expect(mockLegacyImage).toHaveBeenCalledTimes(Math.min(4, count));
      expect(mockLoadImage).toHaveBeenCalledTimes(Math.min(4, count));
      await view.unmount();
      expect(mockReleaseImage).toHaveBeenCalledTimes(Math.min(4, count));
    }
  );

  it('prepares and exports all images in an image-heavy topic within a shared decode budget', async () => {
    const count = 64;
    const urls = Array.from({ length: count }, (_, index) => `https://example.com/picture-${index}.png`);
    const view = await renderShareSheet({
      ...topic,
      contentHtml: urls.map((url, index) => `<img src="${url}" alt="图片 ${index}">`).join('')
    });
    for (let first = 0; first < count; first += 4) {
      expect(mockLoadImage).toHaveBeenCalledTimes(first + 4);
      const batch = Array.from({ length: 4 }, (_, index) => view.getByLabelText(`图片 ${first + index}`));
      await act(async () => {
        for (const node of batch) {
          node.props.onLoad({ source: { width: 640, height: 480 } });
          node.props.onDisplay();
        }
      });
    }
    expect(mockLoadImage).toHaveBeenCalledTimes(count);
    expect(mockLegacyImage).not.toHaveBeenCalled();
    expect(mockImagePacking).toHaveBeenCalledWith(true);
    expect(mockLoadImage.mock.calls.map(([source]) => source.uri)).toEqual(urls);
    const maxDecodedPixels = mockLoadImage.mock.calls.reduce((total, [, options]) => {
      const { maxWidth, maxHeight } = options as { maxWidth: number; maxHeight: number };
      return total + maxWidth * maxHeight;
    }, 0);
    expect(maxDecodedPixels).toBeLessThanOrEqual(48 * 1024 * 1024);
    await layout(view, 24_000);
    const share = view.getByRole('button', { name: '分享图片' });
    expect(share).toBeEnabled();
    await fireEvent.press(share);
    await settleFrames();
    expect(mockShareAsync).toHaveBeenCalledTimes(1);
    await view.unmount();
    expect(mockReleaseImage).toHaveBeenCalledTimes(count);
  });

  it('limits transient no-store posters to the shared decode budget without saving them through Glide', async () => {
    jest.replaceProperty(Platform, 'OS', 'android');
    const count = 13;
    jest
      .spyOn(svgPosterRenderer, 'fetchBoundedSvgDocument')
      .mockResolvedValue({ base64: Buffer.from('<svg width="256" height="256"/>').toString('base64'), noStore: true });
    jest.spyOn(svgPosterRenderer, 'renderSvgPoster').mockResolvedValue({
      uri: 'data:image/png;base64,AA==',
      documentWidth: 256,
      documentHeight: 256,
      width: 2048,
      height: 2048
    });
    const view = await renderShareSheet({
      ...topic,
      contentHtml: Array.from(
        { length: count },
        (_, i) => `<img src="https://images.example.com/transient-${i}.svg" alt="临时 ${i}">`
      ).join('')
    });
    let decodedPixels = 0;
    for (let first = 0; first < count; first += 4) {
      const batch = Array.from({ length: Math.min(4, count - first) }, (_, i) =>
        view.getByLabelText(`临时 ${first + i}`)
      );
      await act(async () => {
        for (const image of batch) {
          const { source, cachePolicy } = image.props;
          expect(cachePolicy).toBe('none');
          expect(source.scale).toBe(1);
          decodedPixels += source.width * source.height;
          image.props.onLoad({ source });
          image.props.onDisplay();
        }
      });
    }
    expect(decodedPixels).toBeGreaterThan(0);
    expect(decodedPixels).toBeLessThanOrEqual(48 * 1024 * 1024);
    expect(mockLoadImage).not.toHaveBeenCalled();
  });

  it('keeps a tall original the same size on paper when other images reduce its decode budget', async () => {
    jest.replaceProperty(Platform, 'OS', 'android');
    // Expo reports the dimensions of the downsampled Android drawable, not the original dimensions.
    mockLoadImage.mockImplementation(async ({ uri }, options) => {
      const { maxWidth, maxHeight } = options as { maxWidth: number; maxHeight: number };
      const width = Math.min(1000, maxWidth, Math.floor(maxHeight / 5));
      return { uri, width, height: width * 5, release: mockReleaseImage };
    });
    const picture = '<img src="https://example.com/tall.png" alt="长原图">';
    const measure = async (otherImageCount: number) => {
      const view = await renderShareSheet({
        ...topic,
        contentHtml:
          picture +
          Array.from(
            { length: otherImageCount },
            (_, index) => `<img src="https://example.com/other-${index}.png">`
          ).join('')
      });
      const first = view.getByLabelText('长原图');
      const decoded = first.props.source as { width: number; height: number };
      await fireEvent(first, 'load', { source: decoded });
      await fireEvent(first, 'display');
      const { width, height } = StyleSheet.flatten(view.getByLabelText('长原图').props.style);
      await view.unmount();
      return { decodedWidth: decoded.width, width, height };
    };

    const single = await measure(0);
    const crowded = await measure(29);

    expect(crowded.decodedWidth).toBeLessThan(single.decodedWidth);
    expect(crowded.width).toBe(single.width);
    expect(crowded.height).toBeCloseTo(single.height, 0);
  });

  it('exports the existing request-matched PNG for a linked SVG picture and retains its document dimensions', async () => {
    const uri = 'https://images.example/packet-cover';
    const posterUri = 'file:///cache/linked-packet.png';
    const context = {
      contentSource: 'linuxdo',
      sessionIdentity: 'linuxdo:2',
      referrer: { documentUrl: 'https://linux.do/t/42' }
    } as const;
    const source = { uri, ...imageSourceFromUrl(uri, { mediaContext: context, referrerPolicy: 'no-referrer' }) };
    await compatibleImages.recoverCompatibleSvgArtifact(source, {
      fetcher: async () =>
        new Response('<svg width="42" height="56"/>', { headers: { 'content-type': 'image/svg+xml' } }),
      renderPoster: async () => ({ uri: posterUri, documentWidth: 42, documentHeight: 56, width: 840, height: 1120 })
    });
    const view = await render(
      <TopicShareSheet
        topic={{
          ...topic,
          source: 'linuxdo',
          url: context.referrer.documentUrl,
          contentHtml: `<a href="https://packet.example/open"><picture><source type="image/svg+xml" srcset="${uri} 1x"><img alt="入口" referrerpolicy="no-referrer"></picture></a>`
        }}
        mediaContext={context}
        onClose={jest.fn()}
      />
    );
    expect(mockLoadImage.mock.calls.map(([source]) => source.uri)).toEqual([posterUri]);
    const picture = view.container.queryAll(
      ({ props }) => props.accessibilityLabel === '入口' && typeof props.onDisplay === 'function'
    )[0];
    await layout(view);
    await fireEvent(picture, 'display');
    expect(view.getByRole('button', { name: '分享图片' })).toBeDisabled();
    await fireEvent(picture, 'load', { source: { width: 840, height: 1120 } });
    expect(picture).toHaveStyle({ width: 42, height: 56 });
    expect(view.getByRole('button', { name: '分享图片' })).toBeEnabled();
  });

  it('retries an uncached extensionless picture through the bounded SVG renderer with the original request policy', async () => {
    const uri = 'https://images.example/fresh-packet';
    const posterUri = 'file:///cache/fresh-packet.png';
    const fetchDocument = jest
      .spyOn(svgPosterRenderer, 'fetchBoundedSvgDocument')
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue({ base64: Buffer.from('<svg width="420" height="560"/>').toString('base64') });
    const poster = jest
      .spyOn(svgPosterRenderer, 'renderSvgPoster')
      .mockResolvedValue({ uri: posterUri, documentWidth: 420, documentHeight: 560, width: 840, height: 1120 });
    mockLoadImage.mockRejectedValueOnce(new Error('native SVG decode failed'));
    const context = {
      contentSource: 'linuxdo',
      sessionIdentity: 'linuxdo:3',
      referrer: { documentUrl: 'https://linux.do/t/42' }
    } as const;
    const view = await render(
      <TopicShareSheet
        topic={{
          ...topic,
          source: 'linuxdo',
          url: context.referrer.documentUrl,
          contentHtml: `<a href="/entry"><picture><source type="image/svg+xml" srcset="${uri} 1x"><img alt="新封面" referrerpolicy="origin"></picture></a>`
        }}
        mediaContext={context}
        onClose={jest.fn()}
      />
    );
    expect(view.getByRole('alert')).toHaveTextContent(/有图片未能加载/);
    await fireEvent.press(view.getByRole('button', { name: '重新加载图片' }));
    await layout(view);
    expect(fetchDocument).toHaveBeenCalledTimes(2);
    expect(fetchDocument).toHaveBeenCalledWith(
      uri,
      expect.objectContaining({ Referer: 'https://linux.do/', 'X-WZ-Forum-Media-Identity': 'linuxdo:3' }),
      expect.any(Number),
      expect.any(AbortSignal)
    );
    expect(poster).toHaveBeenCalledTimes(1);
    expect(mockLoadImage.mock.calls.map(([source]) => source.uri)).toEqual([uri, posterUri]);
    const picture = view.container.queryAll(
      ({ props }) => props.accessibilityLabel === '新封面' && typeof props.onDisplay === 'function'
    )[0];
    await fireEvent(picture, 'load', { source: { width: 840, height: 1120 } });
    expect(view.getByRole('button', { name: '分享图片' })).toBeDisabled();
    await fireEvent(picture, 'display');
    expect(view.getByRole('button', { name: '分享图片' })).toBeEnabled();
  });

  it('cancels every pending native decode when retrying and closing a multi-batch preview', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof mockLoadImage>>>();
    mockLoadImage.mockReturnValue(pending.promise);
    const view = await renderShareSheet({
      ...topic,
      contentHtml: Array.from({ length: 5 }, (_, i) => '<img src="https://example.com/' + i + '.png">').join('')
    });
    await act(async () => jest.advanceTimersByTime(30_000));
    expect(mockCancelImageLoad.mock.calls.flat()).toEqual(['1', '2', '3', '4']);
    await fireEvent.press(view.getByRole('button', { name: '重新加载图片' }));
    expect(mockLoadImage).toHaveBeenCalledTimes(8);
    await fireEvent.press(view.getByRole('button', { name: '关闭' }));
    expect(mockCancelImageLoad.mock.calls.flat()).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
    await view.unmount();
    await actResolveAndWait(pending, () => pending.promise, {
      uri: 'https://example.com/late.png',
      width: 10,
      height: 10,
      release: mockReleaseImage
    });
    expect(mockReleaseImage).toHaveBeenCalledTimes(8);
  });

  it.each(['native', 'idle'])(
    'stops all further batches after a %s deadline during mixed progress',
    async (deadline) => {
      const pending = Array.from({ length: 10 }, () =>
        Promise.withResolvers<Awaited<ReturnType<typeof mockLoadImage>>>()
      );
      let next = 0;
      mockLoadImage.mockImplementation(() => pending[next++].promise);
      const view = await renderShareSheet({
        ...topic,
        contentHtml: pending.map((_, i) => `<img alt="第${i}张" src="https://example.com/${i}.png">`).join('')
      });
      await layout(view);
      const display = async (i: number) => {
        await act(async () => {
          pending[i].resolve({ uri: `https://example.com/${i}.png`, width: 10, height: 10, release: mockReleaseImage });
        });
        await fireEvent(view.getByLabelText(`第${i}张`), 'load', { source: { width: 10, height: 10 } });
        await fireEvent(view.getByLabelText(`第${i}张`), 'display');
      };
      for (const i of [1, 2, 3]) await display(i);
      expect(mockLoadImage).toHaveBeenCalledTimes(7);
      await act(async () => {
        if (deadline === 'native') pending[0].resolve(null);
        else jest.advanceTimersByTime(30_000);
      });
      expect(view.getByRole('alert')).toHaveTextContent(/图片加载超时/);
      for (const i of [4, 5, 6]) await display(i);
      expect(mockLoadImage).toHaveBeenCalledTimes(7);
      expect(mockCancelImageLoad.mock.calls.flat()).toEqual(['1', '5', '6', '7']);
      expect(view.getByRole('button', { name: '分享图片' })).toBeDisabled();
    }
  );

  it('starts a fresh five-SVG preview before the closed preview receives any network response', async () => {
    const pending = Promise.withResolvers<null>();
    const fetchSvgDocument = jest.fn((url: string, _headers: unknown, _timeout: number, _id: string) =>
      url.includes('/old-')
        ? pending.promise
        : Promise.resolve({ base64: Buffer.from('<svg width="10" height="10"/>').toString('base64') })
    );
    const renderPoster = jest.fn(async (_svg: string, key: string) => ({
      uri: `file:///cache/${key}.png`,
      documentWidth: 10,
      documentHeight: 10,
      width: 10,
      height: 10
    }));
    const cancelSvgRequest = installSvgRenderer(fetchSvgDocument, renderPoster);
    const show = (prefix: string) =>
      renderShareSheet({
        ...topic,
        contentHtml: Array.from(
          { length: 5 },
          (_, i) => `<img alt="第${i}张" src="https://example.com/${prefix}-${i}.svg">`
        ).join('')
      });
    try {
      const first = await show('old');
      expect(fetchSvgDocument).toHaveBeenCalledTimes(2);
      await fireEvent.press(first.getByRole('button', { name: '关闭' }));
      await first.unmount();
      const second = await show('new');
      await layout(second);
      for (let i = 0; i < 5; i++) {
        const picture = second.getByLabelText(`第${i}张`);
        expect(picture.props.source?.uri).toMatch(/^file:/);
        await fireEvent(picture, 'load', { source: { width: 10, height: 10 } });
        await fireEvent(picture, 'display');
      }
      expect(second.getByRole('button', { name: '分享图片' })).toBeEnabled();
      expect(fetchSvgDocument).toHaveBeenCalledTimes(7);
      expect(cancelSvgRequest.mock.calls.flat()).toEqual(
        fetchSvgDocument.mock.calls.slice(0, 2).map((call) => call[3])
      );
      expect(renderPoster).toHaveBeenCalledTimes(5);
    } finally {
      await act(async () => pending.resolve(null));
    }
  });

  it.each(['fetch', 'render', 'refresh'])('cancels native SVG %s only after the last consumer exits', async (stage) => {
    const source = { uri: `https://example.com/shared-${stage}.svg` };
    const document = { base64: Buffer.from('<svg width="10" height="10"/>').toString('base64') };
    const poster = { uri: 'file:///cache/shared.png', documentWidth: 10, documentHeight: 10, width: 10, height: 10 };
    const bytes = Promise.withResolvers<typeof document>();
    const png = Promise.withResolvers<typeof poster>();
    const read = jest.fn((_url: string, _headers: unknown, _timeout: number, _id: string) => bytes.promise);
    const render = jest.fn((_svg: string, _key: string, _timeout: number, _id: string) => png.promise);
    const cancel = installSvgRenderer(read, render);
    if (stage !== 'fetch') bytes.resolve(document);
    const original =
      stage === 'refresh'
        ? await compatibleImages.recoverCompatibleSvgArtifact(source, { renderPoster: async () => poster })
        : null;
    const subscribe = (signal: AbortSignal) =>
      original
        ? compatibleImages.refreshCompatibleSvgPoster(original, { signal })
        : compatibleImages.recoverCompatibleSvgArtifact(source, { signal });
    const a = new AbortController();
    const b = new AbortController();
    const first = subscribe(a.signal);
    const second = subscribe(b.signal);
    const settled = Promise.allSettled([first, second]);
    try {
      await act(async () => {});
      expect(read).toHaveBeenCalledTimes(1);
      expect(render).toHaveBeenCalledTimes(stage === 'fetch' ? 0 : 1);
      a.abort();
      expect(cancel).not.toHaveBeenCalled();
      b.abort();
      const requestId = (stage === 'fetch' ? read : render).mock.calls[0][3];
      expect(requestId).toEqual(expect.any(String));
      expect(cancel.mock.calls).toEqual([[requestId]]);
      await settled;
    } finally {
      await act(async () => {
        bytes.resolve(document);
        png.resolve(poster);
      });
    }
    expect(compatibleImages.cachedCompatibleSvgArtifact(source)).toBe(original);
    if (stage === 'fetch') expect(render).not.toHaveBeenCalled();
  });

  it.each(['svg_fetch_timeout', 'svg_render_timeout', 'svg_visual_timeout'])(
    'ends the preview on %s without a raster retry',
    async (code) => {
      const timeout = Object.assign(new Error('timeout'), { code });
      installSvgRenderer(
        async () => {
          if (code === 'svg_fetch_timeout') throw timeout;
          return { base64: Buffer.from('<svg width="10" height="10"/>').toString('base64') };
        },
        async () => {
          throw timeout;
        }
      );
      const view = await renderShareSheet({ ...topic, contentHtml: `<img src="https://example.com/${code}.svg">` });
      expect(view.getByRole('alert')).toHaveTextContent(/图片加载超时/);
      expect(mockLoadImage).not.toHaveBeenCalled();
    }
  );

  it('cancels the remaining SVG reads before queued work can start on the same preview timeout', async () => {
    const slow = Promise.withResolvers<null>();
    const rest = Promise.withResolvers<null>();
    const read = jest.fn((url: string, _headers: unknown, _timeout: number, _id: string) =>
      url.endsWith('0.svg') ? slow.promise : rest.promise
    );
    const cancel = installSvgRenderer(read, jest.fn());
    try {
      const view = await renderShareSheet({
        ...topic,
        contentHtml: Array.from({ length: 5 }, (_, i) => `<img src="https://example.com/timeout-${i}.svg">`).join('')
      });
      expect(read).toHaveBeenCalledTimes(2);
      await act(async () => slow.reject(Object.assign(new Error('timeout'), { code: 'svg_fetch_timeout' })));
      expect(view.getByRole('alert')).toHaveTextContent(/图片加载超时/);
      expect(read).toHaveBeenCalledTimes(2);
      expect(cancel.mock.calls).toEqual([[read.mock.calls[1][3]]]);
      expect(mockLoadImage).not.toHaveBeenCalled();
    } finally {
      await act(async () => rest.resolve(null));
    }
  });

  it('treats a native deadline as terminal without starting a second SVG or raster request', async () => {
    mockLoadImage.mockResolvedValueOnce(null);
    const recovery = jest.spyOn(compatibleImages, 'recoverCompatibleSvgArtifact');
    const view = await renderShareSheet({ ...topic, contentHtml: '<img src="https://example.com/slow.png">' });
    expect(view.getByRole('alert')).toHaveTextContent(/图片加载超时/);
    expect(mockLoadImage).toHaveBeenCalledTimes(1);
    expect(recovery).not.toHaveBeenCalled();
  });

  it('releases a late decode exactly once when it arrives between timeout and retry', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof mockLoadImage>>>();
    mockLoadImage.mockReturnValueOnce(pending.promise);
    const view = await renderShareSheet({ ...topic, contentHtml: '<img src="https://example.com/late.png">' });
    await act(async () => jest.advanceTimersByTime(30_000));
    const release = jest.fn<() => void>();
    await actResolveAndWait(pending, () => pending.promise, {
      uri: 'https://example.com/late.png',
      width: 100,
      height: 100,
      release
    });
    expect(release).toHaveBeenCalledTimes(1);
    await fireEvent.press(view.getByRole('button', { name: '重新加载图片' }));
    await view.unmount();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('releases a decode that finishes after closing and lets a failed decode reload', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof mockLoadImage>>>();
    mockLoadImage.mockReturnValueOnce(pending.promise);
    const props = {
      topic: { ...topic, contentHtml: '<img src="https://example.com/original.png" alt="原图">' },
      mediaContext,
      onClose: jest.fn()
    };
    const closing = await render(<TopicShareSheet {...props} />);
    await closing.unmount();
    expect(mockCancelImageLoad).toHaveBeenCalledWith('1');
    await actResolveAndWait(pending, () => pending.promise, {
      uri: 'https://example.com/original.png',
      width: 1440,
      height: 1000,
      release: mockReleaseImage
    });
    expect(mockReleaseImage).toHaveBeenCalledTimes(1);

    mockLoadImage.mockRejectedValueOnce(new Error('decode failed'));
    const retrying = await render(<TopicShareSheet {...props} />);
    expect(retrying.getByRole('alert')).toHaveTextContent(/有图片未能加载/);
    expect(retrying.getByRole('button', { name: '分享图片' })).toBeDisabled();
    await fireEvent.press(retrying.getByRole('button', { name: '重新加载图片' }));
    await fireEvent(retrying.getByLabelText('原图'), 'load', { source: { width: 1440, height: 1000 } });
    await fireEvent(retrying.getByLabelText('原图'), 'display');
    await layout(retrying);
    expect(retrying.queryByRole('alert')).toBeNull();
    expect(retrying.getByRole('button', { name: '分享图片' })).toBeEnabled();
  });

  it('renders the complete opening and waits for every displayed image and content layout before sharing one PNG', async () => {
    const view = await renderShareSheet({
      ...topic,
      contentHtml:
        '<p>主帖开头</p><img src="https://example.com/first.png" alt="首图">' +
        Array.from({ length: 60 }, (_, index) => `<p>完整正文段落 ${index}</p>`).join('') +
        '<table><tr><th>表格标题</th></tr><tr><td>末行单元格</td></tr></table>' +
        '<pre><code>最后一行代码</code></pre>' +
        '<img src="https://example.com/last.png" alt="尾图"><p>主帖结尾</p>',
      replies: [{ author: '评论作者', contentHtml: '<p>不包含评论</p>', createdAt: '' }]
    });
    expectTexts(view, '主帖开头', '完整正文段落 59', '表格标题', '末行单元格', '最后一行代码', '主帖结尾');
    expect(view.queryByText('不包含评论')).toBeNull();
    expect(view.getByText(topic.url)).toBeTruthy();
    const content = within(view.getByTestId('topic-share-content'));
    const actions = within(view.getByTestId('topic-share-actions'));
    expect(content.queryByTestId('topic-share-actions')).toBeNull();
    expect(content.queryByRole('button', { name: '分享图片' })).toBeNull();
    expect(content.queryByRole('button', { name: '保存到相册' })).toBeNull();
    expect(actions.getByRole('button', { name: '分享图片' })).toBeDisabled();
    expect(actions.getByRole('button', { name: '保存到相册' })).toBeDisabled();
    expect(view.getByRole('button', { name: '分享图片' })).toBeDisabled();

    for (const name of ['首图', '尾图']) {
      await fireEvent(view.getByLabelText(name), 'load', { source: { width: 640, height: 480 } });
    }
    expect(view.getByRole('button', { name: '分享图片' })).toBeDisabled();
    await fireEvent(view.getByLabelText('首图'), 'display');
    expect(view.getByRole('button', { name: '分享图片' })).toBeDisabled();
    await fireEvent(view.getByLabelText('尾图'), 'display');
    expect(view.getByRole('button', { name: '分享图片' })).toBeDisabled();
    await layout(view, 6000);
    expect(view.getByRole('button', { name: '分享图片' })).toBeEnabled();

    const pendingShare = Promise.withResolvers<void>();
    mockShareAsync.mockReturnValueOnce(pendingShare.promise);
    const button = view.getByRole('button', { name: '分享图片' });
    await fireEvent.press(button);
    await fireEvent.press(button);
    await settleFrames();
    expect(mockLongCapture).toHaveBeenCalledTimes(1);
    expect(mockLongCapture).toHaveBeenCalledWith('long-capture', 73);
    expect(mockShareAsync).toHaveBeenCalledTimes(1);
    const [sharedUri, options] = mockShareAsync.mock.calls[0];
    expect(sharedUri).not.toBe(captureUri);
    expect(mockFiles.get(sharedUri)).toEqual(imageBytes);
    expect(options).toEqual({ dialogTitle: topic.title, mimeType: 'image/png', UTI: 'public.png' });
    expect(mockReleaseLongCapture).not.toHaveBeenCalled();
    await actResolveAndWait(pendingShare, () => pendingShare.promise);
    expect(mockReleaseLongCapture).toHaveBeenCalledWith('long-capture');
    expect(mockFiles.get(sharedUri)).toEqual(imageBytes);
  });

  it.each(['failure', 'timeout'])(
    'reloads images after %s and ignores callbacks from the old attempt',
    async (failure) => {
      const view = await renderShareSheet({
        ...topic,
        contentHtml: '<p>正文</p><img src="https://example.com/image.png" alt="正文图">'
      });
      await layout(view);
      const oldImage: ComponentProps<typeof Image> = view.getByLabelText('正文图').props;
      if (failure === 'failure') await fireEvent(view.getByLabelText('正文图'), 'error', { error: 'load failed' });
      else await act(async () => jest.advanceTimersByTime(30_000));
      await fireEvent(view.getByLabelText('正文图'), 'display');
      expect(view.getByRole('alert')).toHaveTextContent(failure === 'failure' ? /有图片未能加载/ : /图片加载超时/);
      expect(view.getByRole('button', { name: '分享图片' })).toBeDisabled();
      await fireEvent.press(view.getByRole('button', { name: '分享图片' }));
      await settleFrames();
      expectNoCalls({ mockLongCapture, mockShareAsync });

      await fireEvent.press(view.getByRole('button', { name: '重新加载图片' }));
      expect(view.queryByRole('alert')).toBeNull();
      await layout(view);
      await act(() => {
        oldImage.onDisplay?.();
        oldImage.onError?.({ error: 'old request failed' });
      });
      expect(view.queryByRole('alert')).toBeNull();
      expect(view.getByRole('button', { name: '分享图片' })).toBeDisabled();
      expect(view.getByRole('button', { name: '保存到相册' })).toBeDisabled();
      await fireEvent(view.getByLabelText('正文图'), 'load', { source: { width: 640, height: 480 } });
      expect(view.getByRole('button', { name: '分享图片' })).toBeDisabled();
      await fireEvent(view.getByLabelText('正文图'), 'display');
      await act(() => oldImage.onError?.({ error: 'late old request failed' }));
      expect(view.queryByRole('alert')).toBeNull();
      expect(view.getByRole('button', { name: '分享图片' })).toBeEnabled();
      expect(view.getByRole('button', { name: '保存到相册' })).toBeEnabled();
    }
  );

  it('keeps failures and timeouts terminal despite late display events until an explicit retry', async () => {
    const show = () =>
      renderShareSheet({
        ...topic,
        contentHtml: '<img alt="甲图" src="https://example.com/a.png"><img alt="乙图" src="https://example.com/b.png">'
      });
    const view = await show();
    await layout(view);
    await fireEvent(view.getByLabelText('甲图'), 'error', { error: 'native decode failed' });
    await act(async () => jest.advanceTimersByTime(31_000));
    expect(view.getByRole('alert')).toHaveTextContent(/有图片未能加载/);
    await fireEvent.press(view.getByRole('button', { name: '重新加载图片' }));
    await layout(view);
    await act(async () => jest.advanceTimersByTime(31_000));
    expect(view.getByRole('alert')).toHaveTextContent(/图片加载超时/);
    for (const label of ['甲图', '乙图']) await fireEvent(view.getByLabelText(label), 'display');
    await fireEvent(view.getByLabelText('甲图'), 'load', { source: { width: 420, height: 560 } });
    expect(view.getByRole('button', { name: '分享图片' })).toBeDisabled();
    await fireEvent(view.getByLabelText('乙图'), 'load', { source: { width: 420, height: 560 } });
    expect(view.getByRole('alert')).toHaveTextContent(/图片加载超时/);
    expect(view.getByRole('button', { name: '分享图片' })).toBeDisabled();
    await fireEvent.press(view.getByRole('button', { name: '重新加载图片' }));
    await layout(view);
    for (const label of ['甲图', '乙图']) {
      await fireEvent(view.getByLabelText(label), 'display');
      await fireEvent(view.getByLabelText(label), 'load', { source: { width: 420, height: 560 } });
    }
    expect(view.queryByRole('alert')).toBeNull();
    expect(view.getByRole('button', { name: '分享图片' })).toBeEnabled();
  });

  it('saves the captured PNG on Android 35 and releases it only after the media library finishes', async () => {
    jest.replaceProperty(Platform, 'OS', 'android');
    jest.spyOn(Platform, 'Version', 'get').mockReturnValue(35);
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockClear();
    // Paper computes this platform capability once at module evaluation.
    jest.replaceProperty(TouchableRipple, 'supported', true);
    const saving = Promise.withResolvers<void>();
    mockCreateAsset.mockReturnValueOnce(saving.promise);
    const view = await renderShareSheet();
    await layout(view);
    for (const name of ['保存到相册', '分享图片']) {
      const button = view.getByRole('button', { name });
      expect(button.props.nativeForegroundAndroid).toBeUndefined();
      expect(button.props.nativeBackgroundAndroid).toBeUndefined();
    }
    await fireEvent.press(view.getByRole('button', { name: '保存到相册' }));
    await settleFrames();
    expect(mockLongCapture).toHaveBeenCalledTimes(1);
    expect(mockCreateAsset).toHaveBeenCalledWith(captureUri);
    expectNoCalls({ mockRequestPermissions, mockShareAsync });
    expect(view.getByRole('button', { name: '保存到相册' })).toBeDisabled();
    expect(view.getByRole('button', { name: '分享图片' })).toBeDisabled();
    expectNoCalls({ mockReleaseLongCapture, announce });
    expect(mockFiles.get(captureUri)).toEqual(imageBytes);
    await actResolveAndWait(saving, () => saving.promise);
    expect(view.getByText('已保存到相册')).toBeTruthy();
    expect(mockReleaseLongCapture).toHaveBeenCalledWith('long-capture');
    expect(mockFiles.has(captureUri)).toBe(false);
    const saved = view.getByRole('button', { name: '已保存到相册' });
    expect(saved).toBeDisabled();
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith('已保存到相册');
    expect(view.getByRole('button', { name: '分享图片' })).toBeEnabled();
  });

  it('waits for redisplay after decoding restarts without unloading images already admitted', async () => {
    const names = ['图片一', '图片二', '图片三', '图片四', '图片五'];
    const view = await renderShareSheet({
      ...topic,
      contentHtml: names.map((name, index) => `<img src="https://example.com/${index}.png" alt="${name}">`).join('')
    });
    await layout(view);
    expect(view.getByLabelText('图片五').props.source).toBeNull();
    for (const name of names) {
      await fireEvent(view.getByLabelText(name), 'load', { source: { width: 640, height: 480 } });
      await fireEvent(view.getByLabelText(name), 'display');
    }
    expect(view.getByRole('button', { name: '分享图片' })).toBeEnabled();

    for (const name of names) await fireEvent(view.getByLabelText(name), 'loadStart');
    expect(view.getByLabelText('图片五').props.source.uri).toBe('https://example.com/4.png');
    expect(view.getByRole('button', { name: '分享图片' })).toBeDisabled();
    await fireEvent.press(view.getByRole('button', { name: '分享图片' }));
    await settleFrames();
    expect(mockLongCapture).not.toHaveBeenCalled();
    for (const name of names) {
      await fireEvent(view.getByLabelText(name), 'load', { source: { width: 320, height: 240 } });
      expect(view.getByRole('button', { name: '分享图片' })).toBeDisabled();
      await fireEvent(view.getByLabelText(name), 'display');
    }
    expect(view.getByRole('button', { name: '分享图片' })).toBeEnabled();
  });

  it('fits images within table cells and preserves small emoji dimensions', async () => {
    const view = await renderShareSheet({
      ...topic,
      contentHtml:
        '<table><tr><td><img src="https://example.com/table.png" alt="表格图"></td>' +
        '<td><img src="https://example.com/emoji.png" width="20" height="20" alt="表情图"></td></tr></table>'
    });
    for (const name of ['表格图', '表情图']) {
      const container = view.getByLabelText(name).parent;
      if (!container) throw new Error('Image container missing');
      await fireEvent(container, 'layout', layoutEvent(96, 120));
    }
    await fireEvent(view.getByLabelText('表格图'), 'load', { source: { width: 640, height: 480 } });
    await fireEvent(view.getByLabelText('表情图'), 'load', { source: { width: 128, height: 128 } });
    expect(StyleSheet.flatten(view.getByLabelText('表格图').props.style)).toMatchObject({ width: 96, height: 72 });
    expect(StyleSheet.flatten(view.getByLabelText('表情图').props.style)).toMatchObject({ width: 20, height: 20 });
  });

  it('keeps a table image mixed with text within the measured cell content width', async () => {
    const view = await renderShareSheet({
      ...topic,
      contentHtml:
        '<table><tr><td>前<img src="https://example.com/mixed.png" alt="混排图">后</td><td>另一列</td></tr></table>'
    });
    await fireEvent(view.getAllByTestId('topic-share-cell-content')[0], 'layout', layoutEvent(96, 120));
    await fireEvent(view.getByLabelText('混排图'), 'load', { source: { width: 640, height: 480 } });
    expect(view.getByLabelText('混排图')).toHaveStyle({ width: 96, height: 72 });
  });

  it.each(['before', 'after'] as const)(
    'fits a tall table image when the column is measured %s image load',
    async (order) => {
      const view = await renderShareSheet({
        ...topic,
        contentHtml:
          '<table><tr><td><img src="https://example.com/tall.png" alt="长图"></td><td>另一列</td></tr></table>'
      });
      const measureColumn = () =>
        fireEvent(view.getAllByTestId('topic-share-cell-content')[0], 'layout', layoutEvent(64, 100));

      if (order === 'before') await measureColumn();
      await fireEvent(view.getByLabelText('长图'), 'load', { source: { width: 100, height: 5_000 } });
      if (order === 'after') await measureColumn();
      await fireEvent(view.getByLabelText('长图'), 'display');
      await layout(view, 4_000);

      expect(view.getByLabelText('长图')).toHaveStyle({ width: 64, height: 3_200 });
      expect(view.queryByRole('alert')).toBeNull();
      expect(view.getByRole('button', { name: '分享图片' })).toBeEnabled();
    }
  );

  it('scales an oversized projected image to a bounded height without cropping', async () => {
    const view = await renderShareSheet({
      ...topic,
      contentHtml: '<img src="https://example.com/tall.png" width="240" alt="超长图">'
    });
    await fireEvent(view.getByLabelText('超长图'), 'load', { source: { width: 40, height: 4_000 } });
    await fireEvent(view.getByLabelText('超长图'), 'display');
    await layout(view, 12_000);

    expect(view.getByLabelText('超长图')).toHaveStyle({ width: 100, height: 10_000 });
    expect(view.getByRole('button', { name: '分享图片' })).toBeEnabled();
  });

  it.each(['share', 'save'])(
    'exports the complete high density long body through bounded capture for %s',
    async (action) => {
      jest.replaceProperty(Platform, 'OS', 'android');
      jest.spyOn(Platform, 'Version', 'get').mockReturnValue(35);
      jest.spyOn(PixelRatio, 'get').mockReturnValue(3);
      jest.spyOn(native, 'findNodeHandle').mockReturnValue(73);
      const view = await renderShareSheet();
      await layout(view, action === 'share' ? 10_000 : 1200);
      expectTexts(view, '主帖开头', '主帖结尾');
      const button = view.getByRole('button', { name: action === 'share' ? '分享图片' : '保存到相册' });
      expect(button).toBeEnabled();
      const consumer = Promise.withResolvers<void>();
      if (action === 'share') mockShareAsync.mockReturnValueOnce(consumer.promise);
      else mockCreateAsset.mockReturnValueOnce(consumer.promise);
      await fireEvent.press(button);
      // Read the current size after the final layout, including growth while export waits for its frames.
      await layout(view, 100_000);
      await settleFrames();
      expect(view.queryByRole('alert')).toBeNull();
      expect(mockLongCapture).toHaveBeenCalledWith('long-capture', 73);
      expect(mockShareAsync).toHaveBeenCalledTimes(action === 'share' ? 1 : 0);
      expect(mockCreateAsset).toHaveBeenCalledTimes(action === 'save' ? 1 : 0);
      expect(mockReleaseLongCapture).not.toHaveBeenCalled();
      expect(mockFiles.get(captureUri)).toEqual(imageBytes);
      await actResolveAndWait(consumer, () => consumer.promise);
      expect(mockReleaseLongCapture).toHaveBeenCalledWith('long-capture');
    }
  );

  it('cancels a long capture on close and releases a late result without sharing it', async () => {
    jest.replaceProperty(Platform, 'OS', 'android');
    jest.spyOn(native, 'findNodeHandle').mockReturnValue(73);
    const pending = Promise.withResolvers<{ uri: string; width: number; height: number }>();
    mockLongCapture.mockReturnValueOnce(pending.promise);
    const view = await renderShareSheet();
    await layout(view, 100_000);
    await fireEvent.press(view.getByRole('button', { name: '分享图片' }));
    await settleFrames();
    expect(mockLongCapture).toHaveBeenCalledTimes(1);
    await fireEvent.press(view.getByRole('button', { name: '关闭' }));
    expect(mockCancelLongCapture).toHaveBeenCalledWith('long-capture');
    await actResolveAndWait(pending, () => pending.promise, { uri: captureUri, width: 1080, height: 100_000 });
    expect(mockShareAsync).not.toHaveBeenCalled();
    expect(mockReleaseLongCapture).toHaveBeenCalledWith('long-capture');
  });

  it('invalidates a long capture if an image starts decoding again, even when it redisplays before capture returns', async () => {
    jest.replaceProperty(Platform, 'OS', 'android');
    jest.spyOn(native, 'findNodeHandle').mockReturnValue(73);
    const pending = Promise.withResolvers<{ uri: string; width: number; height: number }>();
    mockLongCapture.mockReturnValueOnce(pending.promise);
    const view = await renderShareSheet({
      ...topic,
      contentHtml: '<p>正文</p><img src="https://example.com/image.png" alt="正文图">'
    });
    await fireEvent(view.getByLabelText('正文图'), 'load', { source: { width: 640, height: 480 } });
    await fireEvent(view.getByLabelText('正文图'), 'display');
    await layout(view, 100_000);
    await fireEvent.press(view.getByRole('button', { name: '分享图片' }));
    await settleFrames();
    expect(mockLongCapture).toHaveBeenCalledTimes(1);
    await fireEvent(view.getByLabelText('正文图'), 'loadStart');
    expect(mockCancelLongCapture).toHaveBeenCalledWith('long-capture');
    await fireEvent(view.getByLabelText('正文图'), 'display');
    await actResolveAndWait(pending, () => pending.promise, { uri: captureUri, width: 1080, height: 100_000 });
    expect(mockShareAsync).not.toHaveBeenCalled();
    expect(mockReleaseLongCapture).toHaveBeenCalledWith('long-capture');
    expect(view.getByRole('button', { name: '分享图片' })).toBeEnabled();
  });

  it('discards a pending capture when an image reloads and preserves an image already shared', async () => {
    jest.replaceProperty(Platform, 'OS', 'android');
    jest.spyOn(native, 'findNodeHandle').mockReturnValue(73);
    const pending = Promise.withResolvers<void>();
    mockLongCapture.mockReturnValueOnce(
      pending.promise.then(() => ({ uri: captureUri, width: 1080, height: 100_000 }))
    );
    const view = await renderShareSheet({
      ...topic,
      contentHtml: '<p>正文</p><img src="https://example.com/image.png" alt="正文图">'
    });
    await fireEvent(view.getByLabelText('正文图'), 'load', { source: { width: 640, height: 480 } });
    await fireEvent(view.getByLabelText('正文图'), 'display');
    await layout(view, 100_000);
    await fireEvent.press(view.getByRole('button', { name: '分享图片' }));
    await settleFrames();
    expect(mockLongCapture).toHaveBeenCalledTimes(1);
    const image: ComponentProps<typeof Image> = view.getByLabelText('正文图').props;
    await act(() => {
      image.onLoadStart?.();
      image.onDisplay?.();
    });
    await actResolveAndWait(pending, () => pending.promise);
    expect(mockShareAsync).not.toHaveBeenCalled();
    expect(mockCancelLongCapture).toHaveBeenCalledWith('long-capture');
    expect(mockReleaseLongCapture).toHaveBeenCalledWith('long-capture');
    const chooser = Promise.withResolvers<void>();
    mockShareAsync.mockReturnValueOnce(chooser.promise);
    await fireEvent.press(view.getByRole('button', { name: '分享图片' }));
    await settleFrames();
    expect(mockShareAsync).toHaveBeenCalledTimes(1);
    const [sharedUri] = mockShareAsync.mock.calls[0];
    await act(() => {
      image.onLoadStart?.();
      image.onDisplay?.();
    });
    expect(mockFiles.get(sharedUri)).toEqual(imageBytes);
    await act(async () => chooser.resolve());
    expect(mockReleaseLongCapture).toHaveBeenCalledTimes(2);
    expect(mockFiles.get(sharedUri)).toEqual(imageBytes);
  });

  it.each(['short', 'long', 'unsupported'] as const)(
    'shows a %s capture failure and lets the user retry successfully',
    async (mode) => {
      jest.replaceProperty(Platform, 'OS', 'android');
      jest.spyOn(native, 'findNodeHandle').mockReturnValue(73);
      if (mode === 'unsupported') mockLongCaptureAvailable = false;
      else mockLongCapture.mockRejectedValueOnce(new Error('capture unavailable'));
      const view = await renderShareSheet();
      await layout(view, mode === 'short' ? 1200 : 100_000);
      await fireEvent.press(view.getByRole('button', { name: '分享图片' }));
      await settleFrames();
      expect(view.getByRole('alert')).toHaveTextContent(
        mode === 'unsupported' ? /请更新后重试/ : /capture unavailable/
      );
      expect(view.getByRole('button', { name: '分享图片' })).toBeEnabled();
      expect(mockShareAsync).not.toHaveBeenCalled();
      if (mode !== 'unsupported') expect(mockReleaseLongCapture).toHaveBeenCalledWith('long-capture');
      mockLongCaptureAvailable = true;
      await fireEvent.press(view.getByRole('button', { name: '分享图片' }));
      await settleFrames();
      expect(mockLongCapture).toHaveBeenCalledTimes(mode === 'unsupported' ? 1 : 2);
      expect(mockShareAsync).toHaveBeenCalledTimes(1);
      expect(view.queryByRole('alert')).toBeNull();
    }
  );

  it.each(['close button', 'Android back', 'Android back to options', 'unmount'])(
    'does not share a late capture after %s',
    async (action) => {
      jest.replaceProperty(Platform, 'OS', 'android');
      jest.spyOn(native, 'findNodeHandle').mockReturnValue(73);
      const pendingCapture = Promise.withResolvers<{ uri: string; width: number; height: number }>();
      mockLongCapture.mockReturnValueOnce(pendingCapture.promise);
      const onClose = jest.fn();
      const onBack = jest.fn();
      const view = await render(
        <TopicShareSheet
          topic={topic}
          mediaContext={mediaContext}
          onClose={onClose}
          onBack={action === 'close button' || action === 'Android back to options' ? onBack : undefined}
        />
      );
      await layout(view);
      await fireEvent.press(view.getByRole('button', { name: '分享图片' }));
      await settleFrames();
      expect(mockLongCapture).toHaveBeenCalledTimes(1);
      if (action === 'close button') await fireEvent.press(view.getByRole('button', { name: '关闭' }));
      else if (action === 'Android back' || action === 'Android back to options') {
        const [modal] = view.container.queryAll(({ props }) => typeof props.onRequestClose === 'function');
        await fireEvent(modal, 'requestClose');
      } else await view.unmount();
      expect(onClose).toHaveBeenCalledTimes(action === 'close button' || action === 'Android back' ? 1 : 0);
      expect(onBack).toHaveBeenCalledTimes(action === 'Android back to options' ? 1 : 0);
      expect(mockCancelLongCapture).toHaveBeenCalledWith('long-capture');
      await actResolveAndWait(pendingCapture, () => pendingCapture.promise, {
        uri: captureUri,
        width: 1080,
        height: 30_000
      });
      expect(mockShareAsync).not.toHaveBeenCalled();
      expect(mockReleaseLongCapture).toHaveBeenCalledWith('long-capture');
    }
  );

  it('does not open the share chooser if the user closes while the image file is being copied', async () => {
    const copying = Promise.withResolvers<void>();
    mockCopyWait = copying.promise;
    const onClose = jest.fn();
    const view = await render(<TopicShareSheet topic={topic} mediaContext={mediaContext} onClose={onClose} />);
    await layout(view);
    await fireEvent.press(view.getByRole('button', { name: '分享图片' }));
    await settleFrames();
    expect(mockLongCapture).toHaveBeenCalledTimes(1);
    expect(mockReleaseLongCapture).not.toHaveBeenCalled();
    await fireEvent.press(view.getByRole('button', { name: '关闭' }));
    await actResolveAndWait(copying, () => copying.promise);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockShareAsync).not.toHaveBeenCalled();
    expect(mockReleaseLongCapture).toHaveBeenCalledWith('long-capture');
  });
});

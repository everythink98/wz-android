import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { createImageTouch } from '../imageTouchFixture';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createStardustPayments } from '@/features/topic/actions/stardustPayments';
import * as Clipboard from 'expo-clipboard';
import { inactiveTopicActions, inactiveTopicRead } from '../topicInteractionFixture';
import { LinuxDoPacketViewer } from '@/ui/content/LinuxDoPacketCover';
import React, { type ReactNode, type RefObject } from 'react';
import type { FlashListRef } from '@shopify/flash-list';
import {
  AppState,
  DeviceEventEmitter,
  type NativeScrollEvent,
  PixelRatio,
  Platform,
  StyleSheet,
  Text,
  ToastAndroid,
  View
} from 'react-native';
import type { PanGestureHandlerEventPayload } from 'react-native-gesture-handler';
import { createGestureController, getByGestureTestId } from 'react-native-gesture-handler/jest-utils';
import RenderHTML, {
  RenderHTMLConfigProvider,
  TRenderEngineProvider,
  useContentWidth,
  useSharedProps,
  type CustomTextualRenderer
} from 'react-native-render-html';
import { createEmptyReaderData, type ReaderSettings } from '@/domain/reader/readerData';
import { compiledForumContent } from '../../helpers/forumContent';
import {
  forumContentRowPlainText,
  forumSelectionPlainText,
  prepareTopicContent,
  prepareReplyContent
} from '@/domain/forum/topicContentSplit';
import { sanitizeContentHtml } from '@/domain/forum/contentSanitizer';
import { FORUM_LINK_CARD_TAG } from '@/domain/forum/contentTags';
import { normalizePostData, prepareNodeSeekOpeningWithPolls } from '@/sources/nodeseek/topicParser';
import { prepareLinuxDoContent } from '@/sources/linuxdo/parser';
import { TopicContentList } from '@/features/topic/components/TopicContentList';
import { TopicScreen } from '@/features/topic/TopicScreen';
import { TopicContentBlock } from '@/features/topic/components/TopicContentBlock';
import { useForumContentWidth } from '@/ui/content/ForumContentWidth';
import { useTopicSessionController } from '@/features/topic/useTopicSessionController';
import { createHtmlCustomElementModels } from '@/features/topic/rendering/htmlElementModels';
import { buildHtmlRenderingStyles } from '@/ui/content/forumHtmlStyles';
import { resolveReaderStyleSettings, createTheme, READER_APP_FONT_FAMILY } from '@/ui/theme/tokens';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { useHtmlRenderingController } from '@/features/topic/rendering/useHtmlRenderingController';
import {
  TopicBodyMediaCoordinatorProvider,
  TopicBodyMediaRowBoundary
} from '@/features/topic/media/TopicBodyMediaCoordinator';
import type { Reply, TopicDetail } from '@/domain/forum/models';
import { act, fireEvent, render, within } from '../render';
import { layoutRows } from '../shared/nativeScrollAnchor';
import { TopicRouteBackBoundary } from '@/features/topic/useTopicRouteBeforeRemove';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { QueryClient } from '@tanstack/react-query';
import {
  createDiscourseReadingRuntime,
  type DiscourseReadingRuntime
} from '../../../src/sources/discourseReadingRuntime';
import type { TopicListItem, TopicSelectionItem } from '@/features/topic/model/topicListModel';

let mockReadingList: {
  data: TopicListItem[];
  onLayout: (event: { nativeEvent: { layout: { height: number } } }) => void;
  onLoad: () => void;
  onScroll: (event: {
    nativeEvent: Pick<NativeScrollEvent, 'contentOffset' | 'contentSize' | 'layoutMeasurement'>;
  }) => void;
  showCells: (visible: boolean) => void;
  onViewableItemsChanged: (event: {
    viewableItems: { item: TopicListItem; index: number; isViewable: boolean }[];
  }) => void;
};

let mockPreventRemove = false;
const mockSelectionEventRebuilds = jest.fn<(name: string) => void>();
let mockRecycledGallerySlot = false;
const mockCancelNativeSelection = jest.fn<() => Promise<void>>(() => Promise.resolve());
const mockReadingImages = new Map<
  string,
  {
    source?: { headers?: Record<string, string> };
    onDisplay?: () => void;
    onLoad?: (event: unknown) => void;
    originalUpgradeEnabled: boolean;
    style?: unknown;
    contentFit?: string;
    contentPosition?: string;
  }
>();
const mockReadingImageMounts = new Map<string, number>();
beforeEach(() => {
  mockReadingImages.clear();
  mockReadingImageMounts.clear();
});

jest.mock('expo-image', () => ({
  ...jest.requireActual<typeof import('expo-image')>('expo-image'),
  Image: (props: {
    source?: { uri?: string; headers?: Record<string, string> };
    onDisplay?: () => void;
    onLoad?: (event: unknown) => void;
  }) => {
    const { useOriginalImageUpgradeEnabled } =
      require('@/platform/media/originalImageLoading') as typeof import('@/platform/media/originalImageLoading');
    const originalUpgradeEnabled = useOriginalImageUpgradeEnabled();
    if (props.source?.uri) mockReadingImages.set(props.source.uri, { ...props, originalUpgradeEnabled });
    const uri = props.source?.uri;
    require('react').useEffect(() => {
      if (uri) mockReadingImageMounts.set(uri, (mockReadingImageMounts.get(uri) || 0) + 1);
    }, [uri]);
    return require('react').createElement(require('react-native').View, props);
  }
}));
let mockHandleBack = () => {};
jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual<typeof import('@react-navigation/native')>('@react-navigation/native'),
  usePreventRemove: (prevent: boolean, callback: (event: { data: { action: { type: string } } }) => void) => {
    mockPreventRemove = prevent;
    mockHandleBack = () => callback({ data: { action: { type: 'GO_BACK' } } });
  }
}));
import { QueryTestWrapper } from '../QueryTestWrapper';
import {
  TopicSelectionSurface,
  TopicSelectionRowProvider,
  useTopicSelectionRowActive,
  useTopicSelectionRowRef
} from '@/features/topic/selection/TopicSelectionSurface';
import { expectCalledOnce } from '../checks';

jest.mock('react-native', () => {
  const actual = jest.requireActual<typeof import('react-native')>('react-native');
  Object.defineProperty(actual.Platform, 'OS', { configurable: true, value: 'android' });
  return actual;
});

// Exercise Text's native responder handlers for phrasing links, rather than the preset's passthrough mock.
jest.unmock('react-native/Libraries/Text/Text');

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }));

jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual<typeof import('react-native-gesture-handler')>('react-native-gesture-handler'),
  ScrollView: require('react-native').ScrollView
}));

jest.mock('react-native-reanimated', () =>
  require('../reanimatedMock').createReanimatedMock({
    base: 'mock',
    overrides: {
      isSharedValue: (value: unknown) => Boolean(value && typeof value === 'object' && 'value' in value),
      useReducedMotion:
        jest.requireActual<typeof import('react-native-reanimated')>('react-native-reanimated').useReducedMotion
    },
    sharedValue: 'actual-ref',
    useEvent: (handler: (event: unknown) => void, names?: string[], rebuild?: boolean) => {
      if (rebuild && names?.[0]) mockSelectionEventRebuilds(names[0]);
      return (event: { nativeEvent: unknown }) => handler(event.nativeEvent);
    }
  })
);

jest.mock('@shopify/flash-list', () => {
  const ReactModule = require('react') as typeof React;
  const flashListMock = require('../flashListMock');
  return flashListMock.createFlashListMock({
    containerProps: () => ({}),
    getHandle: false,
    getItemKey: (item: any) =>
      mockRecycledGallerySlot &&
      ((item.type === 'reply' && item.bodyContent?.type === 'imageGallery') ||
        (item.type === 'replyContent' && item.content.type === 'imageGallery'))
        ? 'recycled-gallery-slot'
        : item.key,
    itemWrapper: 'fragment',
    onRender: (props: Omit<typeof mockReadingList, 'showCells'>) => {
      const [visible, showCells] = ReactModule.useState(true);
      mockReadingList = {
        ...props,
        showCells,
        onLoad: () => {
          props.onLayout({ nativeEvent: { layout: { height: 640 } } });
          props.onLoad();
        },
        onViewableItemsChanged: (event) => flashListMock.reportSettledViewability(props, event)
      };
      return { renderItems: visible };
    },
    renderTarget: 'Cell'
  });
});

jest.mock('expo-modules-core', () => {
  const ReactModule = require('react') as typeof React;
  const NativeView = require('react-native').View;
  const actual = jest.requireActual<typeof import('expo-modules-core')>('expo-modules-core');
  const NativeSelectionView = ReactModule.forwardRef(function NativeSelectionView(
    props: Record<string, unknown> & { children?: ReactNode },
    ref: React.Ref<{ cancelSelection: () => Promise<void> }>
  ) {
    ReactModule.useImperativeHandle(ref, () => ({ cancelSelection: mockCancelNativeSelection }), []);
    return ReactModule.createElement(NativeView, props, props.children);
  });
  return {
    ...actual,
    requireNativeViewManager: jest.fn((name: string) =>
      name === 'ForumContentSelection' ? NativeSelectionView : actual.requireNativeViewManager(name)
    )
  };
});

function SelectionRow({ children, item }: { children: ReactNode; item: TopicSelectionItem }) {
  const marker = useTopicSelectionRowRef(item.rowKey);
  return (
    <TopicSelectionRowProvider active={marker.active}>
      <View ref={marker.ref} nativeID={marker.nativeID} testID={`selection-row-${item.rowKey}`}>
        {children}
      </View>
    </TopicSelectionRowProvider>
  );
}

const SelectionTextProbe = React.memo(function SelectionTextProbe({
  onRender
}: {
  onRender: (active: boolean) => void;
}) {
  const active = useTopicSelectionRowActive();
  React.useEffect(() => onRender(active));
  return <View accessibilityState={{ selected: active }} />;
});

function SelectionCoordinatorProbe() {
  const { active: enabled } = useTopicSelectionRowRef(undefined);
  return <View accessibilityState={{ selected: enabled }} testID="selection-coordinator-probe" />;
}

const selectionReaderData = createEmptyReaderData();
const selectionTheme = createTheme(selectionReaderData.settings);
const selectionTopic: TopicDetail = {
  author: 'alice',
  contentHtml: '',
  createdAt: '2026-09-02T00:00:00.000Z',
  id: 'selection-topic',
  replies: [],
  replyCount: 0,
  source: 'nodeseek',
  title: '选择测试',
  url: 'https://www.nodeseek.com/post-1-1'
};

type ImagePreviewSpy = jest.Mock<Parameters<typeof useHtmlRenderingController>[0]['onOpenImagePreview']>;
type ReadingSendSpy = jest.Mock<Parameters<typeof createDiscourseReadingRuntime>[0]['send']>;

const flatStyle = (element: { props: { style?: unknown } }) => StyleSheet.flatten(element.props.style as never);

const sanitizedLinuxDo = (html: string) => sanitizeContentHtml(html, 'https://linux.do/');

const packetCoverHtml = (href: string, cover: string) =>
  sanitizedLinuxDo(
    `<a href="${href}"><picture><source type="image/svg+xml" srcset="${cover} 1x"><img width="300" height="400" alt="红包封面"></picture></a>`
  );

const carouselHtml = (slides: string[]) =>
  sanitizedLinuxDo(`<div class="d-image-grid" data-mode="carousel">${slides.join('')}</div>`);

const linuxDoReply = (
  floor: number,
  contentHtml: string,
  overrides: Partial<Reply> = {},
  kind?: 'reply' | 'quoted-reply'
) => prepareReplyContent({ author: 'reader', floor, contentHtml, createdAt: '', ...overrides }, 'linuxdo', kind);

const linuxDoTopic = (overrides: Partial<TopicDetail> = {}) =>
  prepareTopicContent({ ...selectionTopic, source: 'linuxdo', url: 'https://linux.do/t/42', ...overrides });

const roleContentTopic = (role: 'opening' | 'reply', html: string, openingPrefix = '') =>
  linuxDoTopic({
    contentHtml: role === 'opening' ? openingPrefix + html : openingPrefix || '<p>opening</p>',
    replies: role === 'reply' ? [linuxDoReply(2, html, { author: 'alice' })] : []
  });

async function displayReadingImage(uri: string, width: number, height: number) {
  const image = mockReadingImages.get(uri);
  expect(image).toBeDefined();
  await act(async () => {
    image!.onLoad?.({ source: { width, height } });
    image!.onDisplay?.();
  });
}

async function withReadingRuntime(
  scope: string,
  run: (ctx: {
    advance: (ms: number) => Promise<void>;
    reading: DiscourseReadingRuntime;
    send: ReadingSendSpy;
  }) => Promise<void>
) {
  jest.useFakeTimers({ doNotFake: ['performance'] });
  let clock = 0;
  const send: ReadingSendSpy = jest.fn(async () => undefined);
  const reading = createDiscourseReadingRuntime({
    onVerificationRequired: () => undefined,
    queryClient: new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } }),
    scope: () => scope,
    send,
    now: () => clock
  });
  const advance = (ms: number) =>
    act(async () => {
      clock += ms;
      await jest.advanceTimersByTimeAsync(ms);
    });
  try {
    await run({ advance, reading, send });
  } finally {
    reading.dispose();
    jest.useRealTimers();
  }
}

function measuredReadingRow(index: number) {
  return { x: 0, y: index * 50, height: 50, width: 320, isHeightMeasured: true };
}

function fixtureFloor(item: TopicListItem) {
  if (item.type === 'topicContent') return 1;
  if (item.type === 'reply' || item.type === 'replyContent') return item.reply.floor;
}

function reportVisibleFloors(floors: number[], { load = false } = {}) {
  return act(async () => {
    mockReadingList.onViewableItemsChanged({
      viewableItems: mockReadingList.data.flatMap((item, index) =>
        floors.includes(fixtureFloor(item) ?? 0) ? [{ item, index, isViewable: true }] : []
      )
    });
    if (load) mockReadingList.onLoad();
  });
}

function showAllReadingRows({ load = true } = {}) {
  return act(async () => {
    mockReadingList.onViewableItemsChanged({
      viewableItems: mockReadingList.data.map((item, index) => ({ item, index, isViewable: true }))
    });
    if (load) mockReadingList.onLoad();
  });
}

function BackBoundary({ children }: { children: ReactNode }) {
  return (
    <TopicRouteBackBoundary
      imagePreviewOpen={false}
      replyComposerOpen={false}
      closeImagePreview={jest.fn()}
      closeReplyComposer={jest.fn()}
    >
      {children}
    </TopicRouteBackBoundary>
  );
}

function compileRichRow(
  html: string,
  source: TopicDetail['source'] = 'nodeseek',
  role: 'opening' | 'reply' = 'opening'
) {
  const row = compiledForumContent({ html, role, source }).rows[0];
  if (!row || !('html' in row)) throw new Error('Expected one rich-text row.');
  return row;
}

function openingSelectionItem(html: string, rowKey = 'opening:body', source: TopicDetail['source'] = 'nodeseek') {
  return {
    documentId: 'opening',
    rowKey,
    selectionToken: compileRichRow(html, source).selectionToken
  } satisfies TopicSelectionItem;
}

function mockScrollListRef(offset = 0, scrollToOffset = jest.fn()) {
  return { current: { getAbsoluteLastScrollOffset: () => offset, scrollToOffset } };
}

function selectionSurfaceProps(view: Awaited<ReturnType<typeof render>>) {
  return view.getByTestId('topic-selection-surface').props;
}

function selectionText(view: Awaited<ReturnType<typeof render>>) {
  const rows = selectionSurfaceProps(view).rows as TopicSelectionItem[];
  return forumSelectionPlainText(rows.filter((row) => row.documentId === 'opening'));
}

function emitSelectionActive(
  surface: { onSelectionChange?: (event: unknown) => void; revision?: string },
  active = true
) {
  return act(async () => surface.onSelectionChange?.({ nativeEvent: { active, revision: surface.revision } }));
}

function expectImagePreviewCall(spy: ImagePreviewSpy, url: string, original?: string, last = false) {
  if (last) expect(spy).toHaveBeenLastCalledWith(url, undefined, undefined, undefined, original);
  else expect(spy).toHaveBeenCalledWith(url, undefined, undefined, undefined, original);
}

function StyledHtml({ html, ...props }: { html: string } & Partial<React.ComponentProps<typeof RenderHTML>>) {
  const settings = selectionReaderData.settings;
  const styles = buildHtmlRenderingStyles({ settings, theme: selectionTheme });
  return (
    <RenderHTML
      baseStyle={styles.htmlBaseStyle}
      classesStyles={styles.htmlClassesStyles}
      contentWidth={320}
      ignoredStyles={styles.htmlIgnoredStyles}
      source={{ html }}
      tagsStyles={styles.htmlTagsStyles}
      {...props}
    />
  );
}

function SelectionSurfaceFixture({
  active = true,
  backBoundary = false,
  children,
  items,
  listRef = mockScrollListRef(),
  sessionKey = 'nodeseek:topic-1:320:1:standard',
  Surface = TopicSelectionSurface
}: {
  active?: boolean;
  backBoundary?: boolean;
  children: ReactNode;
  items: TopicSelectionItem[];
  listRef?: React.ComponentProps<typeof TopicSelectionSurface>['listRef'];
  sessionKey?: string;
  Surface?: typeof TopicSelectionSurface;
}) {
  const surface = (
    <Surface active={active} items={items} listRef={listRef} sessionKey={sessionKey}>
      {children}
    </Surface>
  );
  return backBoundary ? <BackBoundary>{surface}</BackBoundary> : surface;
}

function ProductionRichTextRow({
  contentWidth = 320,
  html,
  settings = selectionReaderData.settings,
  topic = selectionTopic,
  onOpenTopic = () => undefined,
  onOpenUser = () => undefined
}: {
  contentWidth?: number;
  html: string;
  settings?: ReaderSettings;
  topic?: TopicDetail;
  onOpenTopic?: Parameters<typeof useHtmlRenderingController>[0]['onOpenTopic'];
  onOpenUser?: Parameters<typeof useHtmlRenderingController>[0]['onOpenUser'];
}) {
  const controller = useHtmlRenderingController({
    mediaSessionIdentity: 'nodeseek:selection-test',
    onOpenExternalUrl: () => undefined,
    onOpenImagePreview: () => undefined,
    onOpenTopic,
    onOpenUser,
    selectedTopic: topic,
    settings,
    theme: selectionTheme,
    topicDetail: topic,
    webViewBlockMessage: ''
  });
  return (
    <RenderHTML
      baseStyle={controller.htmlBaseStyle}
      classesStyles={controller.htmlClassesStyles}
      contentWidth={contentWidth}
      customHTMLElementModels={createHtmlCustomElementModels(settings.lineHeight)}
      defaultTextProps={{ selectable: true }}
      ignoredStyles={controller.htmlIgnoredStyles}
      renderers={controller.htmlRenderers}
      renderersProps={controller.htmlRenderersProps}
      source={{ html }}
      tagsStyles={controller.htmlTagsStyles}
    />
  );
}

it.each([118, 320])(
  'keeps all five emoji in one native text while the image queue advances at %i dp',
  async (width) => {
    const emoji = '<img class="emoji" alt=":sob:" src="https://img.example.com/sob.png" width="20" height="20">';
    const { rows } = compiledForumContent({ source: 'linuxdo', role: 'reply', html: `<p>前${emoji.repeat(5)}后</p>` });
    const content = rows.map((row) =>
      row.type === 'richText' ? (
        <ProductionRichTextRow key={row.keySuffix} html={row.html} contentWidth={width} />
      ) : null
    );
    const tree = (paused: boolean) => (
      <TopicBodyMediaCoordinatorProvider active paused={paused} viewportRowKeys={['emoji']}>
        <TopicBodyMediaRowBoundary rowKey="emoji">{content}</TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    const screen = await render(tree(true));
    function geometry() {
      const attachments = screen.getAllByTestId('topic-inline-image-attachment');
      expect(attachments).toHaveLength(5);
      const owners = attachments.map((attachment) => {
        let owner = attachment.parent;
        while (owner && !owner.props.selectable) owner = owner.parent;
        return owner;
      });
      expect(owners[0]).toBeTruthy();
      expect(new Set(owners).size).toBe(1);
      return attachments.map(flatStyle);
    }
    expect(screen.getAllByTestId('topic-inline-image-waiting')).toHaveLength(5);
    const waiting = geometry();
    await screen.rerender(tree(false));
    for (let index = 0; index < 5; index++) {
      expect(geometry()).toEqual(waiting);
      const image = screen.getAllByTestId('topic-inline-image')[index]!;
      await fireEvent(image, 'load', {
        nativeEvent: {
          requestGeneration: image.props.internal_analyticTag,
          source: { width: 72, height: 72, uri: image.props.source.uri }
        }
      });
    }
    expect(screen.queryByTestId('topic-inline-image-waiting')).toBeNull();
    expect(geometry()).toEqual(waiting);
  }
);

it.each([
  { sizing: '', width: 320, expectedWidth: 320 },
  { sizing: '', width: 260, expectedWidth: 260 },
  { sizing: ' style="max-width: 180px"', width: 320, expectedWidth: 180 },
  { sizing: ' style="max-width: 180px"', width: 160, expectedWidth: 160 }
])(
  'keeps the image row at the same physical height through admission at $width dp with $sizing',
  async ({ sizing, width, expectedWidth }) => {
    const uri = `https://img.example.com/standalone-admission-geometry-${width}.png`;
    const html = `<img src="${uri}" width="1000" height="505"${sizing}>`;
    const image = <ProductionRichTextRow contentWidth={width} html={html} />;
    const row = (paused: boolean) => (
      <TopicBodyMediaCoordinatorProvider active paused={paused} viewportRowKeys={['geometry']}>
        <TopicBodyMediaRowBoundary rowKey="geometry">{image}</TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    const screen = await render(row(true));
    const idle = flatStyle(screen.getByTestId('topic-image-idle'));
    await screen.rerender(row(false));
    const admitted = flatStyle(screen.getByTestId('topic-image-frame'));
    expect(admitted.width).toBe(expectedWidth);
    expect(admitted.height).toBeCloseTo((expectedWidth * 505) / 1000);
    expect(Math.round(idle.height * 3)).toBe(Math.round(admitted.height * 3));
  }
);

it('applies decoded image dimensions when the reader width and font scale change', async () => {
  const uri = 'https://img.example.com/reader-size-and-decoded-ratio.png';
  const html = `<img src="${uri}" width="1000" height="505">`;
  const row = (width: number, fontScale: number, active: boolean) => (
    <TopicBodyMediaCoordinatorProvider active={active} paused={false} viewportRowKeys={['sizing']}>
      <TopicBodyMediaRowBoundary rowKey="sizing">
        <ProductionRichTextRow
          contentWidth={width}
          html={html}
          settings={{ ...selectionReaderData.settings, fontScale }}
        />
      </TopicBodyMediaRowBoundary>
    </TopicBodyMediaCoordinatorProvider>
  );
  const screen = await render(row(320, 1, true));
  const height = (id: string) => flatStyle(screen.getByTestId(id)).height;
  expect(height('topic-image-frame')).toBeCloseTo((320 * 505) / 1000);
  await displayReadingImage(uri, 1000, 1000);
  expect(height('topic-image-frame')).toBe(320);
  await screen.rerender(row(260, 1.4, true));
  expect(height('topic-image-frame')).toBe(260);
  await screen.rerender(row(260, 1.4, false));
  expect(height('topic-image-idle')).toBe(260);
});

it('loads a single image when the displayed URL and original URL match', async () => {
  const uri = 'https://img.example.com/equal-display-and-original.png';
  const view = await render(
    <ProductionRichTextRow html={`<img src="${uri}" data-original="${uri}" width="320" height="160">`} />
  );
  await displayReadingImage(uri, 320, 160);
  expect(view.queryByTestId('topic-image-original')).toBeNull();
  expect(mockReadingImageMounts.get(uri)).toBe(1);
});

it('opens the V2EX user from a mention and the exact reply from its compiled inline floor', async () => {
  const onOpenTopic = jest.fn<Parameters<typeof useHtmlRenderingController>[0]['onOpenTopic']>();
  const onOpenUser = jest.fn<Parameters<typeof useHtmlRenderingController>[0]['onOpenUser']>();
  const topic: TopicDetail = { ...selectionTopic, id: '945124', source: 'v2ex', url: 'https://www.v2ex.com/t/945124' };
  const prepared = prepareTopicContent({ ...topic, contentHtml: '<p>@Pipecraft #6</p>' });
  let replyReads = 0;
  topic.replies = new Proxy(
    Array.from({ length: 2_000 }, () => ({
      author: 'reader',
      contentHtml: '',
      createdAt: ''
    })),
    {
      get(replies, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) replyReads++;
        return Reflect.get(replies, key, receiver);
      }
    }
  );
  const row = prepared.preparedContent.contentPlan.rows.find((item) => item.type === 'richText');
  if (!row || !('html' in row)) throw new Error('Expected a compiled text row');
  const view = await render(
    <ProductionRichTextRow html={row.html} topic={topic} onOpenTopic={onOpenTopic} onOpenUser={onOpenUser} />
  );
  await fireEvent.press(view.getByText('#6'));
  expect(replyReads).toBeLessThanOrEqual(32);
  expect(onOpenTopic).toHaveBeenCalledWith(expect.objectContaining({ source: 'v2ex', id: '945124' }), {
    kind: 'reply',
    target: { floor: 6, expectedAuthorUsername: 'Pipecraft' }
  });
  await fireEvent.press(view.getByText('@Pipecraft'));
  expect(onOpenUser).toHaveBeenCalledWith(expect.objectContaining({ source: 'v2ex', username: 'Pipecraft' }));
  expect(onOpenTopic).toHaveBeenCalledTimes(1);
});

it.each(['text', 'poll'] as const)(
  'reports visible %s opening and reply floors only after layout and pauses under the editor',
  async (opening) =>
    withReadingRuntime('alice', async ({ advance, reading, send }) => {
      const topic = linuxDoTopic({
        id: '42',
        contentHtml:
          opening === 'poll'
            ? '<forum-discourse-poll name="choice"></forum-discourse-poll>'
            : '<p>opening body</p><pre>opening code</pre>',
        polls: opening === 'poll' ? [{ name: 'choice', options: [{ id: 'a', label: 'A' }] }] : [],
        replyCount: 100,
        replies: [2, 100].map((floor) => linuxDoReply(floor, `<p>reply ${floor}</p>`, { commentId: floor }))
      });
      const tree = (paused = false) => (
        <ContentListFixture topic={topic} readingRuntime={reading} readingPaused={paused} />
      );
      const view = await render(tree());
      await reportVisibleFloors([1, 100]);
      await advance(1000);
      expect(send).not.toHaveBeenCalled();
      await act(async () => mockReadingList.onLoad());
      await advance(1000);
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ topicTime: 1000, timings: { 1: 1000, 100: 1000 } }),
        'alice',
        expect.anything(),
        expect.anything()
      );
      expect(reading.state()['42'].readPosts[2]).toBeUndefined();
      await reportVisibleFloors([2]);
      await advance(1000);
      expect(reading.state()['42'].readPosts[2]).toBe(true);
      await view.rerender(tree(true));
      expect(send).toHaveBeenLastCalledWith(
        expect.objectContaining({ topicTime: 1000, timings: { 2: 1000 } }),
        'alice',
        expect.anything(),
        expect.anything()
      );
      const before = send.mock.calls.length;
      await advance(10000);
      expect(send).toHaveBeenCalledTimes(before);
      await view.unmount();
    })
);

it('waits for actual pixels before recording an image-only visible content row', async () =>
  withReadingRuntime('alice', async ({ advance, reading, send }) => {
    const topic = linuxDoTopic({
      id: '43',
      replyCount: 0,
      replies: [],
      contentHtml: '<img src="https://images.invalid/reading.png" width="100" height="100" alt="晚霞">'
    });
    const view = await render(<ContentListFixture topic={topic} readingRuntime={reading} />);
    await reportVisibleFloors([1], { load: true });
    await advance(1000);
    expect(send).not.toHaveBeenCalled();
    await displayReadingImage('https://images.invalid/reading.png', 100, 100);
    await advance(1000);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ topicTime: 1000, timings: { 1: 1000 } }),
      'alice',
      expect.anything(),
      expect.anything()
    );
    await view.unmount();
  }));

it('ignores a delayed visibility report after disposal and reports the row when visible again', () => {
  const report = jest.fn();
  const manager = layoutRows(
    { data: [3], renderItem: null, viewabilityConfig: { minimumViewTime: 250 }, onViewableItemsChanged: report },
    { width: 320, height: 100 },
    100
  );
  jest.useFakeTimers();
  try {
    manager.computeItemViewability();
    jest.advanceTimersByTime(249);
    manager.dispose();
    manager.dispose();
    jest.advanceTimersByTime(1);
    expect(report).not.toHaveBeenCalled();
    manager.restoreIfNeeded();
    manager.computeItemViewability();
    jest.advanceTimersByTime(250);
    expect(report).toHaveBeenCalledTimes(1);
    const row = expect.objectContaining({ index: 0, item: 3, isViewable: true });
    expect(report).toHaveBeenCalledWith({ viewableItems: [row], changed: [row] });
  } finally {
    manager.dispose();
    jest.useRealTimers();
  }
});

it('records the current floor when filtering replaces content at the same visible index', async () =>
  withReadingRuntime('reading-filter', async ({ advance, reading, send }) => {
    const topic = linuxDoTopic({
      id: '44',
      author: 'op',
      authorId: 'op',
      contentHtml: '<p>opening</p>',
      replyCount: 2,
      replies: [
        linuxDoReply(2, '<p>other reply</p>', { author: 'reader', authorId: 'reader', commentId: 2 }),
        linuxDoReply(100, '<p>author reply</p>', { author: 'op', authorId: 'op', commentId: 100 })
      ]
    });
    let index = -1;
    const report = () => {
      if (index < 0) return;
      mockReadingList.onViewableItemsChanged({
        viewableItems: [{ index, item: mockReadingList.data[index], isViewable: true }]
      });
    };
    const scrollRef = {
      current: { getLayout: measuredReadingRow, recomputeViewableItems: report }
    } as RefObject<FlashListRef<TopicListItem> | null>;
    const view = await render(<ContentListFixture topic={topic} readingRuntime={reading} scrollRef={scrollRef} />);
    index = mockReadingList.data.findIndex((item) => fixtureFloor(item) === 2);
    expect(index).toBeGreaterThan(-1);
    await act(async () => {
      mockReadingList.onLoad();
      report();
    });
    await advance(500);
    await fireEvent.press(view.getByLabelText('只看楼主'));
    expect(fixtureFloor(mockReadingList.data[index])).toBe(100);
    await advance(1000);
    expect(reading.state()[topic.id]?.readPosts[100]).toBe(true);
    expect(reading.state()[topic.id]?.readPosts[2]).toBeUndefined();
    expect(reading.state()[topic.id]?.anchor?.floor).toBe(100);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ timings: { 100: 1000 } }),
      'reading-filter',
      expect.anything(),
      expect.anything()
    );
    await view.unmount();
  }));

function ContentListFixture(props: React.ComponentProps<typeof ProductionContentList>) {
  return (
    <QueryTestWrapper>
      <ProductionContentList {...props} />
    </QueryTestWrapper>
  );
}

function ProductionContentList({
  active = true,
  actions,
  withMenu = false,
  contentWidth = 320,
  discourseEmojiUrls = {},
  mediaSessionIdentity = 'selection-test',
  settings = selectionReaderData.settings,
  topic,
  quotedReplies = {},
  onOpenExternalUrl = () => undefined,
  onOpenImagePreview = () => undefined,
  renderers,
  readingRuntime,
  readingPaused = false,
  scrollRef
}: {
  active?: boolean;
  actions?: Partial<React.ComponentProps<typeof TopicContentList>['actions']>;
  withMenu?: boolean;
  contentWidth?: number;
  discourseEmojiUrls?: React.ComponentProps<typeof TopicContentList>['discourseEmojiUrls'];
  mediaSessionIdentity?: string;
  settings?: typeof selectionReaderData.settings;
  topic: ReturnType<typeof prepareTopicContent>;
  quotedReplies?: Record<string, Reply>;
  onOpenExternalUrl?: Parameters<typeof useHtmlRenderingController>[0]['onOpenExternalUrl'];
  onOpenImagePreview?: Parameters<typeof useHtmlRenderingController>[0]['onOpenImagePreview'];
  renderers?: React.ComponentProps<typeof RenderHTMLConfigProvider>['renderers'];
  readingRuntime?: DiscourseReadingRuntime;
  readingPaused?: boolean;
  scrollRef?: RefObject<FlashListRef<TopicListItem> | null>;
}) {
  const session = useTopicSessionController({ topic, notify: () => undefined });
  const [expandedQuotes, setExpandedQuotes] = React.useState<Record<string, boolean>>({});
  const topicScrollRef = React.useRef<FlashListRef<TopicListItem> | null>(
    readingRuntime ? ({ getLayout: measuredReadingRow } as FlashListRef<TopicListItem>) : null
  );
  const controller = useHtmlRenderingController({
    mediaSessionIdentity,
    onOpenExternalUrl,
    onOpenImagePreview,
    onOpenTopic: () => undefined,
    onOpenUser: () => undefined,
    selectedTopic: topic,
    settings,
    theme: selectionTheme,
    topicDetail: topic,
    webViewBlockMessage: ''
  });
  const unexpected = React.useCallback(() => {
    throw new Error('Selection fixture must not perform a read or write transaction.');
  }, []);
  const [stardustPayments] = React.useState(createStardustPayments);
  const List = withMenu ? TopicScreen : TopicContentList;
  return (
    <List
      chrome={{
        favorite: false,
        getDiscourseEmojiUrls: async () => ({}),
        back: unexpected,
        openOriginal: unexpected,
        openReadingSettings: unexpected,
        openTopic: unexpected,
        openUser: unexpected,
        refreshReplies: unexpected,
        refreshTopic: unexpected
      }}
      commentSearchFocused={false}
      onCommentSearchFocusChange={() => undefined}
      active={active}
      readingPaused={readingPaused}
      actions={{
        ...inactiveTopicActions(stardustPayments, () => ({ allowed: false, reason: 'login-required' })),
        stardustReadScope: 'nodeseek:fixture:topic',
        ...actions,
        payNodeSeekStardust: stardustPayments.paymentCommand(
          actions?.stardustPayer ?? 'nodeseek:fixture',
          actions?.stardustReadScope ?? 'nodeseek:fixture:topic',
          actions?.payNodeSeekStardust ?? unexpected
        )
      }}
      article={{ busy: false, error: null, topic }}
      discourseEmojiUrls={discourseEmojiUrls}
      headerError={null}
      html={{
        ...controller,
        ...(renderers ? { htmlRenderers: { ...controller.htmlRenderers, ...renderers } } : {}),
        contentWidth,
        mediaSessionIdentity
      }}
      nodeSeekUserId={null}
      onImagePreviewDescriptors={() => undefined}
      onOpenTopic={unexpected}
      onOpenUser={unexpected}
      session={session}
      topicScrollRef={scrollRef || topicScrollRef}
      read={{
        ...inactiveTopicRead(topic),
        readingRuntime,
        cancelReplyLocation: jest.fn(),
        expandedQuotes,
        loadedQuotedReplies: quotedReplies,
        toggleTopicBodyQuote: ({ instanceKey }) => {
          setExpandedQuotes((current) => ({ ...current, [instanceKey]: !current[instanceKey] }));
          return Promise.resolve('completed');
        }
      }}
    />
  );
}

async function readAllRows(
  topic: React.ComponentProps<typeof ContentListFixture>['topic'],
  props: Omit<React.ComponentProps<typeof ContentListFixture>, 'topic'> = {}
) {
  const view = await render(<ContentListFixture topic={topic} {...props} />);
  await showAllReadingRows();
  return view;
}

function photoGroups() {
  return mockReadingList.data.flatMap((item, index) =>
    item.type === 'topicContent' && item.content.type === 'content' && item.content.row.networkMediaCount === 4
      ? [{ item, index, isViewable: true }]
      : []
  );
}

function admittedPhotos(view: Awaited<ReturnType<typeof render>>) {
  return view
    .getAllByTestId(/^topic-image-(idle|frame)$/)
    .flatMap((frame, index) => (frame.props.testID === 'topic-image-frame' ? [index] : []));
}

function htmlWithReply(html: string) {
  return linuxDoTopic({ contentHtml: html, replies: [linuxDoReply(2, html)] });
}
describe('article and reply text flow (TOPIC-01/02/03)', () => {
  const exactText = { normalizer: (text: string) => text };
  const picture = (index: number) => `![图${index}](https://img.example.com/flow-${index}.jpg)`;
  const stickerHtml = (path: string, label: string) =>
    `<img class="sticker" src="https://www.nodeseek.com/static/image/sticker/${path}" alt="${label}">`;
  const linuxDoOpening = (html: string) =>
    prepareLinuxDoContent(html, [], { role: 'opening', topicId: '42' }).preparedContent;
  const markdownTopic = (markdown: string) =>
    prepareTopicContent(
      prepareNodeSeekOpeningWithPolls(
        normalizePostData(
          { title: '排版', comments: [{ markdown }, { markdown }], replyCount: 1 },
          '42',
          'https://www.nodeseek.com/post-42-1'
        )
      )
    );
  const paragraphs = (view: Awaited<ReturnType<typeof render>>) =>
    view.getAllByTestId('p').map((p) => flatStyle(p).marginBottom);
  const verticalMargins = (node: Parameters<typeof flatStyle>[0]) => {
    const { marginTop, marginBottom } = flatStyle(node);
    return [marginTop, marginBottom];
  };
  const imageMargins = (view: Awaited<ReturnType<typeof render>>) =>
    view.getAllByTestId(/^topic-image-(idle|frame)$/).map((frame) => verticalMargins(frame.parent!));

  async function receiveHeader(headers: Record<string, string> | undefined, width: number, height: number) {
    const sessionId = headers?.['X-WZ-Image-Session'];
    const traceId = headers?.['X-WZ-Image-Trace'];
    expect(sessionId).toBeTruthy();
    expect(traceId).toBeTruthy();
    await act(() => DeviceEventEmitter.emit('forumImageDimensions', { sessionId, traceId, width, height }));
  }

  it.each([
    [1000, 1500],
    [32, 16]
  ])('sizes an inline reply from its %i × %i header before decode and reuses it', async (width, height) => {
    const uri = `https://img.example.com/no-size-${width}.jpg`;
    const html = `<a href="${uri}"><img src="${uri}" class="embedded_image"></a>DSC04426.jpg`;
    const topic = linuxDoTopic({ replies: [linuxDoReply(2, html), linuxDoReply(3, '<p>后续楼层</p>')] });
    const tree = <ContentListFixture topic={topic} />;
    const view = await render(tree);
    const frame = () => flatStyle(view.getByTestId('topic-inline-image-attachment'));
    const waiting = frame();
    await showAllReadingRows();
    expect(frame()).toEqual(waiting);
    const image = view.getByTestId('topic-inline-image');
    await receiveHeader(image.props.source.headers, width, height);
    const beforeLoad = frame();
    expect(beforeLoad.height).toBe(Math.round(((beforeLoad.width - 4) * height) / width));
    if (width === 32) expect(beforeLoad).toMatchObject({ width: 36, height: 16 });
    expect(view.getByTestId('topic-inline-image')).toBe(image);
    expect(waiting.height).toBeLessThanOrEqual(48);
    await fireEvent(image, 'load', {
      nativeEvent: { requestGeneration: image.props.internal_analyticTag, source: { width, height, uri } }
    });
    const decoded = frame();
    expect(decoded).toEqual(beforeLoad);
    expect(view.getByText('DSC04426.jpg')).toBeTruthy();
    expect(view.getByText('后续楼层')).toBeTruthy();
    await view.unmount();
    const revisit = await render(tree);
    expect(flatStyle(revisit.getByTestId('topic-inline-image-attachment'))).toEqual(decoded);
  });

  it('reserves space for consecutive unsized photos and replaces only the measured frame', async () => {
    const src = 'https://img.example.com/grouped-wide.jpg';
    const html = `<p><img src="${src}"></p><p><img src="https://img.example.com/grouped-tall.jpg"></p><p><img width="120" height="60" src="https://img.example.com/grouped-known.jpg"></p>`;
    const view = await render(<ContentListFixture topic={linuxDoTopic({ contentHtml: html })} />);
    const sizes = () =>
      view.getAllByTestId(/^topic-image-(idle|frame)$/).map((node) => {
        const { width, height } = flatStyle(node);
        return { width, height };
      });
    const waiting = sizes();
    expect(waiting).toHaveLength(3);
    for (const frame of waiting.slice(0, 2)) expect(frame.height).toBeGreaterThanOrEqual(frame.width);
    expect(waiting[2]).toEqual({ width: 120, height: 60 });
    await showAllReadingRows();
    expect(sizes()).toEqual(waiting);
    await receiveHeader(mockReadingImages.get(src)?.source?.headers, 1000, 500);
    const width = waiting[0]!.width;
    const measured = [{ width, height: width / 2 }, ...waiting.slice(1)];
    expect(sizes()).toEqual(waiting);
    await displayReadingImage(src, 1000, 500);
    expect(sizes()).toEqual(measured);
    expect(mockReadingImageMounts.get(src)).toBe(1);
  });

  it('displays full-width grouped photos at their natural ratio with one stable decode size', async () => {
    const ratio = jest.spyOn(PixelRatio, 'get').mockReturnValue(2.625);
    try {
      const wide = 'https://img.example.com/grouped-landscape-decode.jpg';
      const tall = 'https://img.example.com/grouped-portrait-decode.jpg';
      const contentHtml = `<p><img src="${wide}"></p><p><img src="${tall}"></p>`;
      const view = await readAllRows(linuxDoTopic({ contentHtml }), { contentWidth: 975 / PixelRatio.get() });
      const target = (uri: string) => {
        const props = mockReadingImages.get(uri)!;
        expect(props.contentFit).toBe('contain');
        const { width, height } = flatStyle({ props });
        return { width: Number(width), height: Number(height) };
      };
      const waiting = target(wide);
      expect(Math.round(waiting.width * PixelRatio.get())).toBe(975);
      await displayReadingImage(wide, 975, 696);
      expect(target(wide)).toEqual(waiting);
      // Settling an earlier photo shifts the target across a pixel boundary.
      const physicalHeight = (top: number) => Math.round(top + waiting.height * PixelRatio.get()) - Math.round(top);
      expect(physicalHeight(0.45)).toBe(physicalHeight(0.55));
      await displayReadingImage(tall, 1200, 2850);
      const frames = view.getAllByTestId('topic-image-frame').map(flatStyle);
      for (const [index, uri, aspect] of [
        [0, wide, 696 / 975],
        [1, tall, 2850 / 1200]
      ] as const) {
        const frame = frames[index]!;
        const box = target(uri);
        const displayedWidth = Math.min(box.width, box.height / aspect);
        expect(displayedWidth).toBeCloseTo(frame.width);
        expect(displayedWidth * aspect).toBeCloseTo(frame.height);
        // The fixed box can have an odd number of spare pixels. Align both top edges.
        if (box.height > frame.height) {
          expect(frame.justifyContent ?? 'flex-start').toBe('flex-start');
          expect(mockReadingImages.get(uri)?.contentPosition).toBe('top');
        }
      }
    } finally {
      ratio.mockRestore();
    }
  });

  it('covers both visible photo groups before filling the gaps and finishes each photo once', async () => {
    const photos = Array.from({ length: 12 }, (_, i) => `https://img.example.com/coverage-${i}.jpg`);
    const contentHtml = photos.map((uri) => `<p><img src="${uri}"></p>`).join('');
    const view = await render(<ContentListFixture topic={linuxDoTopic({ contentHtml })} />);
    const groups = photoGroups();
    expect(groups).toHaveLength(3);
    await act(async () => {
      mockReadingList.onViewableItemsChanged({ viewableItems: groups.slice(0, 2) });
      mockReadingList.onLoad();
    });
    expect(admittedPhotos(view)).toEqual([0, 2, 4, 6]);
    await displayReadingImage(photos[0]!, 960, 540);
    expect(admittedPhotos(view)).toEqual([0, 2, 4, 6, 8]);
    // At rest, the four ongoing loads get to finish, then both rows fill in.
    const displayed = new Set([0]);
    while (displayed.size < photos.length) {
      const next = admittedPhotos(view).filter((index) => !displayed.has(index));
      expect(next).toHaveLength(Math.min(4, photos.length - displayed.size));
      for (const index of next) {
        await displayReadingImage(photos[index]!, 960, 540);
        displayed.add(index);
      }
    }
    expect(photos.map((uri) => mockReadingImageMounts.get(uri))).toEqual(photos.map(() => 1));
  });

  it.each([
    { direction: 'down', start: 0, seen: -1, ahead: [13, 15] },
    { direction: 'up', start: 4, seen: -1, ahead: [4, 6] },
    { direction: 'down again', start: 0, seen: 12, ahead: [12, 15] },
    { direction: 'up again', start: 4, seen: 5, ahead: [4, 5] }
  ])(
    'covers separated parts of both photo groups and reuses familiar photos while scrolling $direction',
    async ({ start, seen, ahead }) => {
      jest.useFakeTimers();
      try {
        const photos = Array.from(
          { length: 20 },
          (_, i) => `https://img.example.com/approach-${start}-${seen}-${i}.jpg`
        );
        const contentHtml = photos.map((uri) => `<p><img src="${uri}"></p>`).join('');
        const renderGallery = () => render(<ContentListFixture topic={linuxDoTopic({ contentHtml })} />);
        if (seen >= 0) {
          const prior = await renderGallery();
          const priorGroup = photoGroups()[Math.floor(seen / 4)]!;
          await act(() => {
            mockReadingList.onViewableItemsChanged({ viewableItems: [priorGroup] });
            mockReadingList.onLoad();
          });
          await displayReadingImage(photos[seen]!, 1200, 800);
          await prior.unmount();
        }
        const before = new Map(mockReadingImageMounts);
        const view = await renderGallery();
        const groups = photoGroups();
        expect(groups).toHaveLength(5);
        await act(() => {
          mockReadingList.onViewableItemsChanged({ viewableItems: [groups[start]!] });
          mockReadingList.onLoad();
        });
        await act(() => {
          mockReadingList.onScroll({
            nativeEvent: {
              contentOffset: { x: 0, y: 3600 },
              contentSize: { width: 320, height: 10000 },
              layoutMeasurement: { width: 320, height: 800 }
            }
          });
          mockReadingList.onViewableItemsChanged({ viewableItems: [groups[2]!] });
        });
        expect(admittedPhotos(view)).toEqual([8, 10, ...ahead].sort((a, b) => a - b));
        await displayReadingImage(photos[ahead[0]!]!, 1200, 800);
        expect(admittedPhotos(view)).toEqual([8, 9, 10, ...ahead].sort((a, b) => a - b));
        await act(() => jest.advanceTimersByTime(500));
        await displayReadingImage(photos[8]!, 1200, 800);
        for (const index of [8, 9, 10, ...ahead])
          expect(mockReadingImageMounts.get(photos[index]!)).toBe((before.get(photos[index]!) ?? 0) + 1);
        expect(admittedPhotos(view)).toEqual(expect.arrayContaining([8, 9, 10, ...ahead]));
        await view.unmount();
      } finally {
        jest.useRealTimers();
      }
    }
  );

  it('keeps the previous group stable while it loads above the reading position', async () => {
    const photos = Array.from({ length: 4 }, (_, i) => `https://img.example.com/previous-${i}.jpg`);
    const topic = linuxDoTopic({
      contentHtml: photos.map((src) => `<p><img src="${src}"></p>`).join(''),
      replies: [linuxDoReply(2, '<p>reading here</p>')]
    });
    const view = await render(<ContentListFixture topic={topic} contentWidth={320} />);
    const frames = () => view.getAllByTestId(/^topic-image-(idle|frame)$/).map(flatStyle);
    const initial = frames().map(({ height }) => height);
    await showAllReadingRows();
    const index = mockReadingList.data.findIndex(
      (row) => row.type === 'topicContent' && row.content.type === 'content' && row.content.row.networkMediaCount === 4
    );
    expect(index).toBeGreaterThanOrEqual(0);
    const next = index + 1;
    await act(async () =>
      mockReadingList.onViewableItemsChanged({
        viewableItems: [{ item: mockReadingList.data[next]!, index: next, isViewable: true }]
      })
    );
    expect(view.getAllByTestId('topic-image-frame')).toHaveLength(4);
    const first = photos[0]!;
    await receiveHeader(mockReadingImages.get(first)?.source?.headers, 1280, 640);
    expect(frames().map(({ height }) => height)).toEqual(initial);
    await displayReadingImage(first, 1280, 640);
    const width = Number(frames()[0]?.width);
    expect(frames().map(({ height }) => height)).toEqual([width / 2, ...initial.slice(1)]);
    expect(photos.map((uri) => mockReadingImageMounts.get(uri))).toEqual([1, 1, 1, 1]);
  });

  it.each(['viewport', 'recycle'] as const)(
    'preserves the size of a pending group across %s changes within the same topic',
    async (change) => {
      const photos = Array.from({ length: 4 }, (_, i) => `https://img.example.com/still-${change}-${i}.jpg`);
      const topic = linuxDoTopic({
        contentHtml: photos.map((src) => `<p><img src="${src}"></p>`).join(''),
        replies: [linuxDoReply(2, '<p>next</p>'), linuxDoReply(3, '<p>tail</p>')]
      });
      const tree = <ContentListFixture topic={topic} contentWidth={320} />;
      const view = await render(tree);
      const frames = () => view.getAllByTestId(/^topic-image-(idle|frame)$/).map(flatStyle);
      const heights = () => frames().map(({ height }) => height);
      const mounts = () => photos.map((uri) => mockReadingImageMounts.get(uri));
      const width = Number(frames()[0]!.width);
      const waiting = heights();
      await showAllReadingRows();
      const firstPhoto = photos[0]!;
      const headers = mockReadingImages.get(firstPhoto)?.source?.headers;
      await receiveHeader(headers, 1280, 640);
      if (change === 'viewport') {
        // The next row is short. When the group shrinks, the same offset lands two rows later.
        const offset = width * 5.5;
        const readAtRest = () => {
          const afterNextRow = frames().reduce((height, frame) => height + Number(frame.height), width / 4);
          return reportVisibleFloors([offset >= afterNextRow ? 3 : 1]);
        };
        await readAtRest();
        await readAtRest();
        expect(view.getAllByTestId('topic-image-frame')).toHaveLength(4);
        expect(mounts()).toEqual([1, 1, 1, 1]);
        expect(heights()).toEqual(waiting);
        await reportVisibleFloors([3]);
        expect(view.getAllByTestId('topic-image-idle')).toHaveLength(4);
        await showAllReadingRows({ load: false });
      } else {
        // During scroll compensation the list can remove the group and immediately draw it again.
        await act(async () => mockReadingList.showCells(false));
        expect(view.queryByTestId('topic-image-frame')).toBeNull();
        await act(async () => mockReadingList.showCells(true));
      }
      expect(heights()).toEqual(waiting);
      expect(mounts()).toEqual([2, 2, 2, 2]);
      await receiveHeader(headers, 1280, 2560);
      expect(heights()).toEqual(waiting);
      const second = photos[1]!;
      await receiveHeader(mockReadingImages.get(second)?.source?.headers, 1000, 500);
      await displayReadingImage(second, 1000, 1000);
      expect(heights()).toEqual([waiting[0], width, ...waiting.slice(2)]);
      await view.unmount();

      const fresh = await render(tree);
      const reopened = fresh.getAllByTestId('topic-image-idle').map((frame) => flatStyle(frame).height);
      expect(reopened).toEqual([waiting[0], width, ...waiting.slice(2)]);
    }
  );

  it('settles an unknown block photo to its natural ratio without changing known image or emoji frames', async () => {
    const src = 'https://img.example.com/no-size-wide.png';
    const html = `<p><img src="${src}"></p><p><img width="120" height="60" src="https://img.example.com/known.jpg"></p><p>文<img class="emoji" width="20" height="20" src="https://img.example.com/smile.png"></p>`;
    const view = await render(<ContentListFixture topic={linuxDoTopic({ contentHtml: html })} />);
    const sizes = () => view.getAllByTestId(/^topic-image-(idle|frame)$/).map((node) => flatStyle(node).height);
    const waiting = sizes();
    await showAllReadingRows();
    expect(sizes()).toEqual(waiting);
    await receiveHeader(mockReadingImages.get(src)?.source?.headers, 2602, 278);
    const width = flatStyle(view.getAllByTestId('topic-image-frame')[0]).width;
    expect(sizes()[0]).toBeCloseTo((width * 278) / 2602);
    expect(waiting[0]).toBeLessThanOrEqual(48);
    const measured = sizes();
    expect(measured[1]).toBe(60);
    await displayReadingImage(src, 2602, 278);
    expect(sizes()).toEqual(measured);
    expect(mockReadingImageMounts.get(src)).toBe(1);
    expect(flatStyle(view.getByTestId('topic-inline-image-attachment')).height).toBe(20);
  });

  it('keeps paragraph and heading gaps when a long paragraph spans rows', async () => {
    const view = await readAllRows(markdownTopic(`${'文'.repeat(3000)}\n\n下一段\n\n# 标题`));
    const margins = paragraphs(view);
    expect([margins[0], margins[2]]).toEqual([18, 18]);
    expect(view.getAllByTestId('h1').map((heading, i) => margins[i * 2 + 1] + flatStyle(heading).marginTop)).toEqual([
      20, 20
    ]);
  });

  it('ignores source indentation between nested paragraphs and headings across rows', async () => {
    const image = (i: number) => `<img src="https://img.example.com/flow-${i}.png">`;
    const pictures = Array.from({ length: 4 }, (_, i) => `<p>${image(i)}</p>`).join('\n');
    const html = `<div>${pictures}\n  <h1>标题${image(4)}</h1></div>`;
    const view = await readAllRows(htmlWithReply(html));
    const before = paragraphs(view);
    expect(view.getAllByTestId('h1').map((heading, i) => before[i * 4 + 3] + flatStyle(heading).marginTop)).toEqual([
      20, 20
    ]);
  });

  it.each([
    { count: 1, fontScale: 1, lineHeight: 'standard' },
    { count: 2, fontScale: 1.3, lineHeight: 'compact' },
    { count: 3, fontScale: 1.3, lineHeight: 'loose' }
  ] as const)(
    'preserves blank lines from $count breaks between linked images at $lineHeight spacing',
    async ({ count, fontScale, lineHeight }) => {
      const image =
        '<span><a href="https://img.example.com/a.png"><img src="https://img.example.com/a.png"></a></span>';
      const html = `<p>行高样本</p><p>${image}${'<br>'.repeat(count)}${image}</p>`;
      const topic = htmlWithReply(html);
      const settings = { ...selectionReaderData.settings, fontScale, lineHeight };
      const view = await render(
        <ReaderStyleProvider value={{ settings: resolveReaderStyleSettings(settings), theme: selectionTheme }}>
          <ContentListFixture settings={settings} topic={topic} />
        </ReaderStyleProvider>
      );
      await showAllReadingRows();
      const heights = view
        .getAllByTestId('p')
        .filter((p) => within(p).queryByText('行高样本') === null)
        .map((p) =>
          p.children.slice(1, -1).map((line) => {
            const space = typeof line === 'string' ? undefined : line.children[0];
            return space && typeof space !== 'string' ? flatStyle(space).height : undefined;
          })
        );
      expect(heights).toEqual(
        view.getAllByText('行高样本').map((text) => Array(count - 1).fill(flatStyle(text).lineHeight))
      );
    }
  );

  it('keeps both blank lines before an image at the beginning of a paragraph', async () => {
    const html = '<p><br>\n<br><img src="https://img.example.com/line.png" alt="图"></p>';
    const view = await readAllRows(htmlWithReply(html));
    expect(view.getAllByTestId('p').map((p) => p.children.slice(0, -1).length)).toEqual([2, 2]);
  });

  it.each([
    '前文<br><a href="https://img.example.com/a.png">图</a><br>后文',
    '<strong>前文<br>图</strong><br>后文',
    '前文<br>图<em><br>后文</em>'
  ])('keeps image lines independent of inline formatting in %s', async (source) => {
    const html = '<p>' + source.replace('图', '<img src="https://img.example.com/a.png" alt="图">') + '</p>';
    const view = await readAllRows(htmlWithReply(html));
    expect(imageMargins(view)).toEqual([
      [6, 8],
      [6, 8]
    ]);
    expect(view.getAllByText('后文')).toHaveLength(2);
    expect(view.queryAllByText(/\n后文/, exactText)).toHaveLength(0);
  });

  it('leaves a single line break to the block image and keeps the following text on its first line', async () => {
    const view = await readAllRows(markdownTopic(`前文\n${picture(1)}\n后文\n续行`));
    const checkFlow = () => {
      expect(imageMargins(view)).toEqual([
        [6, 8],
        [6, 8]
      ]);
      expect(view.getAllByText('后文\n续行', exactText)).toHaveLength(2);
    };
    checkFlow();
    await displayReadingImage('https://img.example.com/flow-1.jpg', 1080, 720);
    checkFlow();
  });

  it('uses only paragraph spacing for image paragraphs, including the fourth and fifth images', async () => {
    const view = await readAllRows(markdownTopic(Array.from({ length: 5 }, (_, i) => picture(i)).join('\n\n')));
    expect(imageMargins(view)).toEqual(Array(10).fill([0, 0]));
    expect(paragraphs(view)).toEqual([18, 18, 18, 18, 18, 18, 18, 18, 18, 0]);
  });

  it('keeps the same line spacing inside a single paragraph split across image rows', async () => {
    const view = await readAllRows(markdownTopic(Array.from({ length: 5 }, (_, i) => picture(i)).join('\n')));
    const block = [
      [0, 0],
      [6, 0],
      [6, 0],
      [6, 0],
      [6, 0]
    ];
    expect(imageMargins(view)).toEqual([...block, ...block]);
    expect(paragraphs(view)).toEqual([0, 18, 0, 0]);
  });

  it('keeps the gap between independent lightboxes across the four-image boundary', async () => {
    const html = Array.from(
      { length: 5 },
      (_, i) =>
        `<div class="lightbox-wrapper"><a class="lightbox" href="https://img.example.com/full-${i}.png">` +
        `<img src="https://img.example.com/flow-${i}.png" alt="图${i}"></a></div>`
    ).join('<br>');
    const preparedContent = linuxDoOpening(html);
    const topic = linuxDoTopic({ id: '42', contentHtml: preparedContent.contentHtml, preparedContent });
    const view = await readAllRows(topic);
    expect(imageMargins(view)).toEqual([...Array(4).fill([6, 0]), [6, 8]]);
  });

  it('separates captions and lightboxes by one paragraph gap on both sides', async () => {
    const photo =
      '<div class="lightbox-wrapper"><a class="lightbox" href="https://img.example.com/full.jpg"><img src="https://img.example.com/a.jpg"></a></div>';
    const html = `<p>文档<br></p>${photo}<p>对比一下</p>${photo}<br>配图说明<img class="emoji" src="https://linux.do/images/emoji/twemoji/smile.png"><p>下一段</p>`;
    const view = await readAllRows(htmlWithReply(html));
    expect(imageMargins(view)).toEqual([
      [0, 18],
      [0, 8],
      [0, 18],
      [0, 8]
    ]);
    expect(view.getAllByTestId('p').map((p) => flatStyle(p).marginTop)).toEqual([0, 0, 18, 0, 0, 18]);
    expect(paragraphs(view)).toEqual([18, 18, 18, 18, 18, 0]);
  });

  it('aligns a picture with its paragraph in both the article and reply', async () => {
    const { contentHtml } = linuxDoOpening(
      '<p style="text-align:right"><img src="https://img.example.com/align.png" width="80" height="40"></p>'
    );
    const view = await readAllRows(htmlWithReply(contentHtml));
    expect(
      view.getAllByTestId(/^topic-image-(idle|frame)$/).map((frame) => flatStyle(frame.parent!).justifyContent)
    ).toEqual(['flex-end', 'flex-end']);
  });

  it('keeps a break at the end of emphasis in copied text without shifting native offsets', async () => {
    const view = await readAllRows(htmlWithReply('<p>甲<strong>乙<br></strong>丙</p>'));
    const rows = selectionSurfaceProps(view).rows as TopicSelectionItem[];
    const opening = rows.find((row) => row.documentId === 'opening')!;
    const nativeText = JSON.parse(opening.selectionToken).owners[0].text;
    expect(view.getAllByText(nativeText, exactText)).toHaveLength(2);
    expect(selectionText(view)).toBe('甲乙\n丙');
  });

  it('keeps mid-sentence and trailing stickers in the text of the article and reply', async () => {
    const html = `<p>开头<br>前文 ${stickerHtml('ac/01.png', 'ac01')} 后文<br>结尾 ${stickerHtml('xhj/001.png', 'xhj001')}</p>`;
    const view = await readAllRows(htmlWithReply(html));
    expect(selectionText(view)).toContain('开头\n前文 ac01 后文\n结尾 xhj001');
    const text = '开头\n前文  后文\n结尾 ';
    const sentences = view.getAllByText(text, exactText);
    expect(sentences).toHaveLength(2);
    for (const sentence of sentences) {
      expect(within(sentence).getAllByTestId('topic-inline-image-attachment')).toHaveLength(2);
    }
  });

  it('preserves the paragraphs around mixed stickers without separating lines in the same paragraph', async () => {
    const sticker = stickerHtml('ac/01.png', 'ac01');
    const html = `<p>一${sticker}</p><p>二${sticker}<br>三${sticker}</p>`;
    const view = await readAllRows(htmlWithReply(html));
    expect(paragraphs(view)).toEqual([18, 18, 18, 0]);
    expect(view.getAllByText('二\n三', exactText)).toHaveLength(2);
  });

  it('copies only the authored spaces between NodeSeek stickers in an article and reply', async () => {
    const topic = markdownTopic('开头\n:ac01: :ac02::ac03:\n结尾');
    const view = await readAllRows(topic);
    const opening = selectionSurfaceProps(view).rows as TopicSelectionItem[];
    const reply = topic.replies[0].preparedContent.contentPlan.rows;
    for (const rows of [opening, reply]) {
      expect(forumSelectionPlainText(rows)).toBe('开头\nac01 ac02ac03\n结尾');
    }
  });

  it('keeps authored line breaks on both sides of a NodeSeek sticker row in the article and reply', async () => {
    const view = await readAllRows(markdownTopic('第一行\n第二行\n:ac01:\n第三行\n第四行\n\n另起一段'));
    expect(view.getAllByTestId('forum-sticker-row')).toHaveLength(2);
    expect(paragraphs(view)).toEqual([18, 18, 18, 0]);
    for (const text of ['第一行\n第二行', '第三行\n第四行']) {
      expect(view.getAllByText(text, exactText)).toHaveLength(2);
    }
  });

  it('keeps a video sticker row and its adjacent lines inside one paragraph in both reading surfaces', async () => {
    const { contentHtml } = linuxDoOpening(
      '<p>第一行<br><video class="sticker" alt="贴纸"><source src="https://www.nodeseek.com/static/image/sticker/emoji/13.webm"></video><br>下一行</p>'
    );
    const view = await readAllRows(htmlWithReply(contentHtml));
    expect(view.getAllByTestId('forum-sticker-row')).toHaveLength(2);
    expect(paragraphs(view)).toEqual([18, 0]);
  });

  it('keeps a known inline sticker frame stable when its image header arrives', async () => {
    const topic = markdownTopic('加载前 :ac02: 加载后');
    const view = await render(<ContentListFixture topic={topic} />);
    const frame = () => flatStyle(view.getAllByTestId('topic-inline-image-attachment')[0]);
    const waiting = frame();
    await showAllReadingRows();
    const image = view.getAllByTestId('topic-inline-image')[0];
    await receiveHeader(image.props.source.headers, 150, 130);
    expect(frame()).toMatchObject({ width: 104, height: 87 });
    expect(frame()).toEqual(waiting);
  });

  it('leaves outer spacing to the paragraph when a sticker is its first or last line', async () => {
    const view = await readAllRows(markdownTopic(':ac01:\n中间一行\n:ac02:'));
    expect(view.getAllByTestId('forum-sticker-row').map(verticalMargins)).toEqual([
      [0, 10],
      [8, 0],
      [0, 10],
      [8, 0]
    ]);
  });

  it('honors line breaks inside emphasis when the line contains only stickers', async () => {
    const view = await readAllRows(markdownTopic('**开头\n:ac01:\n:ac02:\n结束**'));
    expect(view.getAllByTestId('forum-sticker-row')).toHaveLength(4);
    expect(paragraphs(view)).toEqual([18, 0]);
    for (const text of ['开头', '结束']) {
      expect(view.getAllByText(text)).toHaveLength(2);
    }
  });

  it('flows the still image for a small video sticker with its sentence', async () => {
    const html =
      '<p>贴纸前<forum-video-sticker class="sticker" src="https://www.nodeseek.com/static/image/sticker/emoji/00.webm" ' +
      'data-fallback-src="https://www.nodeseek.com/static/image/sticker/emoji/00.png" ' +
      'alt="emoji00" width="50" height="50"></forum-video-sticker>贴纸后</p>';
    const view = await readAllRows(htmlWithReply(html));
    const sentences = view.getAllByText('贴纸前贴纸后');
    expect(sentences).toHaveLength(2);
    for (const sentence of sentences) {
      expect(within(sentence).getByTestId('topic-inline-image-attachment')).toHaveStyle({ width: 54, height: 50 });
    }
  });

  it('fits an inline sticker and its insets inside the available text column', async () => {
    const row = compileRichRow(`<p>表格内 ${stickerHtml('ac/03.png', 'ac03')}</p>`);
    const view = await render(<ProductionRichTextRow html={row.html} contentWidth={76} />);
    const image = view.getByTestId('topic-inline-image');
    await receiveHeader(image.props.source.headers, 150, 130);
    expect(flatStyle(view.getByTestId('topic-inline-image-attachment'))).toMatchObject({ width: 76, height: 62 });
  });

  it('aligns a short decoded sticker using its measured height', async () => {
    const row = compileRichRow('<p>文字<img class="sticker" src="https://img.example.com/short.png" alt="笑"></p>');
    const view = await render(<ProductionRichTextRow html={row.html} />);
    const image = view.getByTestId('topic-inline-image');
    await receiveHeader(image.props.source.headers, 40, 12);
    const style = flatStyle(view.getByTestId('topic-inline-image-attachment'));
    expect(style).toMatchObject({ height: 12, transform: [{ translateY: 6 }] });
  });

  it('trims the same final reply paragraph after a quote or code block', async () => {
    const topic = linuxDoTopic({
      contentHtml: '<p>主楼</p>',
      replies: [
        linuxDoReply(2, '<p>结尾</p>'),
        linuxDoReply(3, '<blockquote>引用</blockquote><p>结尾</p>'),
        linuxDoReply(4, '<pre>代码</pre><p>结尾</p>')
      ]
    });
    const view = await readAllRows(topic);
    expect(paragraphs(view)).toEqual([18, 0, 0, 0]);
  });
});

async function renderEmojiTitle(title: string, discourseEmojiUrls: Record<string, string>) {
  const topic = linuxDoTopic({ title, contentHtml: '<p>正文</p>' });
  const screen = await render(<ContentListFixture topic={topic} discourseEmojiUrls={discourseEmojiUrls} />);
  await act(async () => mockReadingList.onLoad());
  return screen;
}

function renderEmojiToggle(kind: string, title: string) {
  const topic = linuxDoTopic({
    contentHtml:
      kind === 'details'
        ? `<details><summary>${title}</summary><p>展开正文</p></details>`
        : `<blockquote data-forum-callout="true" data-forum-callout-type="warning" data-forum-callout-fold="collapsed"><div class="forum-callout-title forum-callout-tone-warning">${title}</div><div class="forum-callout-content"><p>展开正文</p></div></blockquote>`
  });
  return render(<ContentListFixture topic={topic} />);
}
describe('topic rich-text selection', () => {
  it('copies an all-image title without Android text anchors', async () => {
    const title = ':bili_057::bili_057:';
    const screen = await renderEmojiTitle(title, { bili_057: 'https://linux.do/bili.png' });
    const header = screen.getByTestId('topic-opening-title');
    expect(header).toHaveProp('accessibilityLabel', title);
    expect(within(header).getAllByLabelText(':bili_057:')).toHaveLength(2);
    const toast = jest.spyOn(ToastAndroid, 'show').mockImplementation(() => undefined);
    try {
      jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(false);
      await fireEvent(header, 'longPress');
      expect(Clipboard.setStringAsync).toHaveBeenCalledWith(title);
      expect(toast).toHaveBeenLastCalledWith('复制失败', ToastAndroid.SHORT);
      await fireEvent(header, 'longPress');
      expect(toast).toHaveBeenLastCalledWith('标题已复制', ToastAndroid.SHORT);
    } finally {
      toast.mockRestore();
    }
  });

  it('copies leading and trailing title emoji separately from the opening post across image fallbacks', async () => {
    const title = ':bili_057:中文🙂:heart:';
    const screen = await renderEmojiTitle(title, {
      bili_057: 'https://linux.do/bili.png',
      heart: 'https://linux.do/heart.png'
    });
    const header = () => screen.getByTestId('topic-opening-title');
    expect(header()).toHaveProp('accessibilityLabel', title);
    const copy = () => {
      const rows = selectionSurfaceProps(screen).rows as (TopicSelectionItem & { nativeId: string })[];
      const selection = rows.find((row) => row.nativeId === header().props.nativeID);
      expect(selection?.documentId).toBe('title');
      expect(selectionText(screen)).toContain('正文');
      return forumContentRowPlainText(selection!);
    };
    expect(copy()).toBe(title);
    expect(header().props.selectable).toBe(false);
    await fireEvent(within(header()).getByLabelText(':heart:'), 'error');
    expect(copy()).toBe(title);
    await fireEvent(within(header()).getByLabelText(':bili_057:'), 'error');
    expect(header()).toHaveTextContent(title);
    expect(header().props.selectable).toBe(true);
    expect(header().props.nativeID).toBeUndefined();
  });

  it('keeps mounted opening text and submits its photo once through paging, the menu and a like', async () => {
    const photo = 'https://images.invalid/opening.png';
    const opening = linuxDoTopic({
      id: '42',
      commentId: 101,
      contentHtml: `<p>主楼正文</p><p><img src="${photo}" width="320" height="180"></p>`,
      replyCount: 1
    });
    const reactToPost = jest.fn(
      async (_postId: number) => ({ receipt: 'confirmed', sync: 'applied', page: 'current' }) as const
    );
    const tree = (topic: typeof opening) => (
      <ContentListFixture
        withMenu
        topic={topic}
        actions={{
          decisionFor: ({ action, target }) =>
            action === 'like' && target?.commentId === 101
              ? { allowed: true, reason: 'allowed' }
              : { allowed: false, reason: 'login-required' },
          reactToPost
        }}
      />
    );
    const screen = await render(tree(opening));
    await showAllReadingRows();
    await displayReadingImage(photo, 320, 180);
    const body = screen.getByText('主楼正文');
    const image = screen.getByTestId('topic-image-frame');
    const paged = { ...opening, replies: [linuxDoReply(2, '<p>追加评论</p>')] };
    await screen.rerender(tree(paged));
    expect(screen.getByText('追加评论')).toBeVisible();
    await fireEvent.press(screen.getByLabelText('更多操作'));
    expect(screen.getByLabelText('刷新全文')).toBeTruthy();
    await fireEvent.press(screen.getByLabelText('关闭更多操作'));
    await fireEvent.press(screen.getByLabelText('点赞'));
    expect(reactToPost).toHaveBeenCalledWith(101);
    await screen.rerender(tree({ ...paged, liked: true }));
    expect(screen.getByLabelText('取消赞')).toBeTruthy();
    expect(screen.getByText('主楼正文') === body).toBe(true);
    expect(screen.getByTestId('topic-image-frame') === image).toBe(true);
    expect(mockReadingImageMounts.get(photo)).toBe(1);
  });

  it('ends an opening quote on its last visible row as a nested table opens and closes', async () => {
    const topic = linuxDoTopic({
      contentHtml:
        '<aside class="quote" data-post="9" data-topic="42" data-username="reader">' +
        '<div class="title">reader:</div><blockquote>引用预览</blockquote></aside>'
    });
    const quoted = linuxDoReply(
      9,
      '<details><summary>引用明细</summary><table><tr><td>引用表格</td></tr></table></details>',
      {},
      'quoted-reply'
    );
    const screen = await readAllRows(topic, { quotedReplies: { 'linuxdo:42:9': quoted } });
    await fireEvent.press(within(screen.getByTestId('topic-quote-42-9')).getByLabelText('展开'));
    const summary = () => screen.getByLabelText('引用明细');
    const layout = (node: ReturnType<typeof summary>) => {
      let inset = 0;
      for (let parent = node.parent; parent; parent = parent.parent) {
        const style = flatStyle(parent);
        if (!style) continue;
        if (style.width === 320 && style.paddingHorizontal)
          return {
            bottom: style.paddingBottom ?? style.paddingVertical,
            innerWidth: style.width - 2 * (style.paddingHorizontal + inset)
          };
        inset += (style.paddingHorizontal ?? 0) + (style.borderWidth ?? 0);
      }
      throw new Error('Missing quote frame');
    };
    const spacing = layout(summary()).bottom;
    expect(spacing).toBeGreaterThan(0);
    await fireEvent.press(summary());
    const table = screen.getByTestId('topic-html-table-frame');
    expect(flatStyle(table).width).toBe(layout(table).innerWidth);
    expect(layout(summary()).bottom).toBe(0);
    expect(layout(table).bottom).toBe(spacing);
    await fireEvent.press(summary());
    expect(screen.queryByText('引用表格')).toBeNull();
    expect(layout(summary()).bottom).toBe(spacing);
  });

  it('reuses opening selection rows when paging replies until a loaded floor fills the expanded quote', async () => {
    const topic: TopicDetail = {
      ...selectionTopic,
      id: '42',
      source: 'linuxdo',
      url: 'https://linux.do/t/topic/42',
      contentHtml:
        '<p>opening body</p><aside class="quote" data-post="3" data-topic="42" data-username="reader">' +
        '<div class="title">reader:</div><blockquote>quote preview</blockquote></aside>'
    };
    const reply = (floor: number): Reply => ({
      author: 'reader',
      floor,
      createdAt: topic.createdAt,
      contentHtml: `<p>full reply ${floor}</p>`
    });
    const tree = (replies: Reply[], width = 320) => (
      <ContentListFixture contentWidth={width} topic={prepareTopicContent({ ...topic, replies, replyCount: 2 })} />
    );
    const screen = await render(tree([]));
    await fireEvent.press(within(screen.getByTestId('topic-quote-42-3')).getByLabelText('展开'));
    const preview = selectionSurfaceProps(screen);
    expect(selectionText(screen)).toContain('quote preview');

    const second = reply(2);
    await screen.rerender(tree([second]));
    expect(screen.getByText('full reply 2')).toBeTruthy();
    expect(selectionSurfaceProps(screen).rows === preview.rows).toBe(true);
    expect(selectionSurfaceProps(screen).revision).toBe(preview.revision);

    const both = [second, reply(3)];
    await screen.rerender(tree(both));
    const expanded = selectionSurfaceProps(screen);
    expect(expanded.rows).not.toBe(preview.rows);
    expect(expanded.revision).not.toBe(preview.revision);
    expect(selectionText(screen)).toContain('full reply 3');
    expect(selectionText(screen)).not.toContain('quote preview');
    await screen.rerender(tree(both, 420));
    expect(selectionSurfaceProps(screen).rows[0].nativeId).not.toBe(expanded.rows[0].nativeId);
    expect(selectionSurfaceProps(screen).revision).not.toBe(expanded.revision);
  });

  it('keeps unchanged reply text context stable as the visible window moves', async () => {
    const textCommits = jest.fn<(selectable: boolean | undefined) => void>();
    const Strong: CustomTextualRenderer = (props) => {
      const { defaultTextProps } = useSharedProps();
      React.useEffect(() => textCommits(defaultTextProps.selectable));
      const { InternalRenderer, ...rest } = props;
      return <InternalRenderer {...rest} />;
    };
    const topic = linuxDoTopic({
      contentHtml: '',
      replies: [2, 3, 4].map((floor) =>
        linuxDoReply(floor, `<p><strong>reply ${floor}</strong></p>`, { commentId: floor })
      ),
      replyCount: 3
    });
    const view = await render(<ContentListFixture topic={topic} renderers={{ strong: Strong }} />);
    expect(view.getByText('reply 2')).toBeTruthy();
    expect(textCommits.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(textCommits).toHaveBeenCalledWith(false);
    textCommits.mockClear();
    for (const floor of [2, 3, 4, 3]) await reportVisibleFloors([floor]);
    expect(textCommits).not.toHaveBeenCalled();
    expect(view.getByText('reply 4')).toBeTruthy();
  });

  it('keeps a Callout heading a single toggle and opens links only from the body', async () => {
    const href = 'https://example.org/body';
    const topic = linuxDoTopic({
      contentHtml:
        '<blockquote data-forum-callout="true" data-forum-callout-type="warning" data-forum-callout-fold="expanded">' +
        '<div class="forum-callout-title"><a href="https://example.org/heading">标题链接</a></div>' +
        `<div class="forum-callout-content"><p><a href="${href}">正文链接</a></p></div></blockquote>`
    });
    const onOpenExternalUrl = jest.fn();
    const view = await readAllRows(topic, { onOpenExternalUrl });
    const header = view.getByRole('button', { name: '标题链接' });
    expect(within(header).queryByRole('link')).toBeNull();
    const stopPropagation = jest.fn();
    await fireEvent.press(view.getByText('正文链接'), { stopPropagation });
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(onOpenExternalUrl.mock.calls).toEqual([[href]]);
    expect(view.getByText('正文链接')).toBeVisible();
    await fireEvent.press(within(header).getByText('标题链接'));
    expect(view.queryByText('正文链接')).toBeNull();
    expect(onOpenExternalUrl).toHaveBeenCalledTimes(1);
  });

  it('routes a link card and consumes the press once', async () => {
    const href = 'https://example.org/article';
    const topic = linuxDoTopic({
      contentHtml: `<${FORUM_LINK_CARD_TAG} href="${href}" title="文章预览"></${FORUM_LINK_CARD_TAG}>`
    });
    const onOpenExternalUrl = jest.fn();
    const view = await readAllRows(topic, { onOpenExternalUrl });
    const stopPropagation = jest.fn();
    await fireEvent.press(view.getByRole('link', { name: '文章预览' }), { stopPropagation });
    expect(onOpenExternalUrl.mock.calls).toEqual([[href]]);
    expect(stopPropagation).toHaveBeenCalledTimes(1);
  });

  it('opens the authored destination when a large sticker in a text paragraph is pressed', async () => {
    const href = 'https://example.org/original-sticker';
    const topic = prepareTopicContent({
      ...selectionTopic,
      source: 'nodeseek',
      url: 'https://www.nodeseek.com/post-42-1',
      contentHtml: `<p>before <a href="${href}"><img class="sticker" width="100" height="100" src="https://www.nodeseek.com/static/image/sticker/ac/01.png" alt="大贴纸"></a> after</p>`
    });
    const onOpenExternalUrl = jest.fn();
    const view = await render(
      <ContentListFixture topic={topic} contentWidth={360} onOpenExternalUrl={onOpenExternalUrl} />
    );
    await fireEvent.press(within(view.getByTestId('forum-sticker-row')).getByRole('link'));
    expect(onOpenExternalUrl).toHaveBeenCalledWith(href);
  });

  it.each(['packet', 'image'] as const)(
    'renders the LINUX DO cover in its own session when linking to the %s',
    async (target) => {
      const packet = `https://hb.lafi.sh/${encodeURIComponent('🧧')}/${encodeURIComponent('🍎'.repeat(13) + '☕')}`;
      const cover = `${packet}/${encodeURIComponent('🖼️')}.svg`;
      const onOpenExternalUrl = jest.fn();
      const onOpenImagePreview = jest.fn();
      const href = target === 'packet' ? packet : cover;
      const topic = linuxDoTopic({ contentHtml: packetCoverHtml(href, cover) });
      const surface = (active: boolean, revision = 0, username = 'reader') => (
        <LinuxDoPacketViewer.Provider value={{ active, username, scope: 'test', revision }}>
          <ContentListFixture
            topic={topic}
            contentWidth={360}
            onOpenExternalUrl={onOpenExternalUrl}
            onOpenImagePreview={onOpenImagePreview}
          />
        </LinuxDoPacketViewer.Provider>
      );
      const view = await render(surface(true));
      await showAllReadingRows();
      const coverView = () => view.getByTestId('linuxdo-packet-cover');
      expect(coverView()).toHaveProp('cacheMode', 'LOAD_NO_CACHE');
      if (target === 'packet') {
        const first = coverView();
        await fireEvent(first, 'message', { nativeEvent: { data: 'error' } });
        expect(coverView()).not.toBe(first);
        await fireEvent(coverView(), 'message', { nativeEvent: { data: 'error' } });
        await fireEvent.press(view.getByRole('button', { name: '图片加载失败，点按重试' }));
        await fireEvent(coverView(), 'message', { nativeEvent: { data: 'error' } });
        expect(view.queryByTestId('linuxdo-packet-cover')).toBeNull();
        await view.rerender(surface(true, 1));
        const displayed = coverView();
        expect(StyleSheet.flatten(displayed.props.containerStyle)?.opacity ?? 1).toBe(1);
        await fireEvent(displayed, 'message', { nativeEvent: { data: 'displayed' } });
        await view.rerender(surface(true, 2));
        expect(coverView() === displayed).toBe(true);
        expect(displayed.props.postMessageMock).toHaveBeenCalledWith('refresh');
        await view.rerender(surface(false, 2));
        expect(view.queryByTestId('linuxdo-packet-cover')).toBeNull();
        await view.rerender(surface(true, 2));
        const resumed = coverView();
        await view.rerender(surface(true, 2, 'another'));
        expect(coverView()).not.toBe(resumed);
      }
      expect(view.getByTestId('topic-image-frame')).toHaveStyle({ width: 300, height: 400 });
      expect(mockReadingImages.has(cover)).toBe(false);
      await fireEvent.press(view.getByRole('link', { name: '红包封面' }));
      const [opened, other] =
        target === 'packet' ? [onOpenExternalUrl, onOpenImagePreview] : [onOpenImagePreview, onOpenExternalUrl];
      expect(opened).toHaveBeenCalledTimes(1);
      expect(opened.mock.calls[0][0]).toBe(href);
      expect(other).not.toHaveBeenCalled();
    }
  );

  it.each(['page', 'image'] as const)('opens the %s target of a linked cover at its authored size', async (kind) => {
    const cover = 'https://images.example/cover.svg';
    const href = kind === 'page' ? 'https://packet.example/open' : cover;
    const onOpenExternalUrl = jest.fn();
    const onOpenImagePreview = jest.fn();
    const topic = linuxDoTopic({ contentHtml: packetCoverHtml(href, cover) });
    const view = await readAllRows(topic, { contentWidth: 360, onOpenExternalUrl, onOpenImagePreview });
    await displayReadingImage(cover, 420, 560);
    expect(view.getByTestId('topic-image-frame')).toHaveStyle({ width: 300, height: 400 });
    expect(view.getByTestId('a')).toHaveProp('accessibilityLabel', '红包封面');
    await fireEvent.press(view.getByRole('link', { name: '红包封面' }));
    const [opened, other] =
      kind === 'page' ? [onOpenExternalUrl, onOpenImagePreview] : [onOpenImagePreview, onOpenExternalUrl];
    if (kind === 'image') expect(opened).toHaveBeenCalledWith(href, undefined, undefined, undefined, href);
    else expect(opened).toHaveBeenCalledWith(href);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
  });

  it.each(['block', 'phrasing'] as const)(
    'rejects a two-finger drag owned by a %s image link and preserves the next single-finger image tap',
    async (kind) => {
      const imageUrl = 'https://images.invalid/linked.png';
      const onOpenImagePreview: ImagePreviewSpy = jest.fn();
      const linkedImage = `<a href="${imageUrl}"><img src="${imageUrl}" alt="linked image" width="120" height="240"></a>`;
      const topic = linuxDoTopic({
        contentHtml: sanitizedLinuxDo(kind === 'phrasing' ? `<p>before ${linkedImage} after</p>` : linkedImage)
      });
      const view = await readAllRows(topic, { onOpenImagePreview });
      const anchor = view.getByTestId('a');
      const image = within(anchor).getByLabelText('linked image');
      const { target, touch } = createImageTouch();
      expect(anchor).not.toBe(image);
      expect(anchor.props.accessibilityRole).toBe('link');
      expect(anchor.props.onResponderGrant).toEqual(expect.any(Function));
      expect(image.props.onResponderGrant).toEqual(expect.any(Function));
      await fireEvent(anchor, 'responderGrant', touch(110, 1));
      // The child receives touch starts, while the outer link owns the native responder.
      // Deliver only installed host handlers; fireEvent would also find props dropped by a composite.
      await act(async () => {
        image.props.onTouchStart?.(touch(110, 1));
        anchor.props.onTouchStart?.(touch(110, 1));
        image.props.onTouchStart?.(touch(110, 2));
        anchor.props.onTouchStart?.(touch(110, 2));
      });
      await fireEvent(anchor, 'responderMove', touch(50, 2));
      await act(async () => anchor.props.onTouchMove?.(touch(50, 2)));
      await fireEvent(anchor, 'touchEnd', touch(50, 1));
      await fireEvent(anchor, 'responderMove', touch(40, 1));
      await act(async () => anchor.props.onTouchMove?.(touch(40, 1)));
      await fireEvent(anchor, 'touchEnd', touch(40, 0));
      await fireEvent(anchor, 'responderRelease', touch(40, 0));
      expect(onOpenImagePreview).not.toHaveBeenCalled();

      await fireEvent(anchor, 'click', { currentTarget: target, target, nativeEvent: {} });
      expect(onOpenImagePreview).toHaveBeenCalledTimes(1);
      expect(onOpenImagePreview).toHaveBeenLastCalledWith(imageUrl);

      await fireEvent(image, 'responderGrant', touch(80, 1));
      await act(async () => {
        image.props.onTouchStart?.(touch(80, 1));
        anchor.props.onTouchStart?.(touch(80, 1));
      });
      await fireEvent(image, 'responderRelease', touch(80, 0));
      await fireEvent(image, 'touchEnd', touch(80, 0));
      expect(onOpenImagePreview).toHaveBeenCalledTimes(2);
      expectImagePreviewCall(onOpenImagePreview, imageUrl, undefined, true);

      await fireEvent(anchor, 'responderGrant', touch(80, 1));
      await act(async () => anchor.props.onTouchStart?.(touch(80, 1)));
      await fireEvent(anchor, 'responderRelease', touch(80, 0));
      expect(onOpenImagePreview).toHaveBeenCalledTimes(3);
      expect(onOpenImagePreview).toHaveBeenLastCalledWith(imageUrl);
    }
  );

  it('isolates the current slide when a recycled reply renders the same gallery', async () => {
    const onOpenImagePreview: ImagePreviewSpy = jest.fn();
    const html = carouselHtml(
      Array.from(
        { length: 10 },
        (_, index) =>
          `<img src="https://images.invalid/slide-${index}.png" alt="slide ${index}" width="230" height="500">`
      )
    );
    const tree = (floor: number) => {
      const topic = linuxDoTopic({
        id: 'recycled-gallery-topic',
        contentHtml: '<p>opening</p>',
        replyCount: 2,
        replies: [linuxDoReply(floor, html, { author: `reader-${floor}` })]
      });
      return <ContentListFixture topic={topic} contentWidth={320} onOpenImagePreview={onOpenImagePreview} />;
    };
    mockRecycledGallerySlot = true;
    const view = await render(tree(2));
    try {
      await showAllReadingRows();
      for (let page = 0; page < 4; page++) await fireEvent.press(view.getByLabelText('下一张图片'));
      expect(view.getByText('5 / 10')).toBeTruthy();

      await view.rerender(tree(3));
      await showAllReadingRows({ load: false });
      expect(view.getByText('1 / 10')).toBeTruthy();
      expect(mockReadingImages.get('https://images.invalid/slide-0.png')?.originalUpgradeEnabled).toBe(true);
      expect(mockReadingImages.get('https://images.invalid/slide-1.png')?.originalUpgradeEnabled).toBe(false);
      await fireEvent.press(view.getByLabelText('下一张图片'));
      expect(view.getByText('2 / 10')).toBeTruthy();

      await view.rerender(tree(2));
      await showAllReadingRows({ load: false });
      expect(view.getByText('5 / 10')).toBeTruthy();
      await fireEvent.press(view.getByLabelText('slide 4'));
      expectImagePreviewCall(onOpenImagePreview, 'https://images.invalid/slide-4.png', undefined, true);
      await view.rerender(tree(3));
      await showAllReadingRows({ load: false });
      expect(view.getByText('2 / 10')).toBeTruthy();
      await fireEvent.press(view.getByLabelText('slide 1'));
      expectImagePreviewCall(onOpenImagePreview, 'https://images.invalid/slide-1.png', undefined, true);
    } finally {
      await view.unmount();
      mockRecycledGallerySlot = false;
    }
  });

  it('rejects a two-finger drag on a gallery image and accepts the next single-finger tap', async () => {
    const onOpenImagePreview: ImagePreviewSpy = jest.fn();
    const html = carouselHtml([
      '<img src="https://images.invalid/touch-1.png" alt="touch gallery image" width="320" height="240">',
      '<img src="https://images.invalid/touch-2.png" width="320" height="240">'
    ]);
    const view = await readAllRows(roleContentTopic('reply', html), { onOpenImagePreview });
    const image = view.getByLabelText('touch gallery image');
    const { touch } = createImageTouch();
    await fireEvent(image, 'responderGrant', touch(240, 1));
    await fireEvent(image, 'touchStart', touch(240, 1));
    await fireEvent(image, 'touchStart', touch(240, 2));
    await fireEvent(image, 'touchMove', touch(80, 2));
    await fireEvent(image, 'responderMove', touch(80, 2));
    await fireEvent(image, 'touchEnd', touch(80, 1));
    await fireEvent(image, 'responderMove', touch(70, 1));
    await fireEvent(image, 'touchEnd', touch(70, 0));
    // The real Pressability release emits onPress even though the carousel rejected this pan.
    await fireEvent(image, 'responderRelease', touch(70, 0));
    expect(onOpenImagePreview).not.toHaveBeenCalled();

    await fireEvent(image, 'responderGrant', touch(160, 1));
    await fireEvent(image, 'touchStart', touch(160, 1));
    await fireEvent(image, 'responderRelease', touch(160, 0));
    await fireEvent(image, 'touchEnd', touch(160, 0));
    expect(onOpenImagePreview).toHaveBeenCalledTimes(1);
    expectImagePreviewCall(onOpenImagePreview, 'https://images.invalid/touch-1.png');
  });

  it.each([
    { role: 'reply', outcome: 'snap-back' },
    { role: 'opening', outcome: 'cancel' },
    { role: 'reply', outcome: 'next' }
  ] as const)(
    'pauses SVG playback through a horizontal gallery drag in $role ($outcome)',
    async ({ role, outcome }) => {
      jest.useFakeTimers();
      const previous = AppState.currentState;
      AppState.currentState = 'active';
      try {
        const uri = 'https://images.invalid/animated-slide.svg';
        const html = carouselHtml([
          `<img src="${uri}" width="200" height="100">`,
          '<img src="https://images.invalid/next-slide.png" width="200" height="100">'
        ]);
        const screen = await render(<ContentListFixture topic={roleContentTopic(role, html)} />);
        await showAllReadingRows({ load: false });
        const image = mockReadingImages.get(uri)!;
        const svgAnimation =
          '<svg xmlns="http://www.w3.org/2000/svg"><rect width="200" height="100"><animate attributeName="opacity" from="0" to="1" dur="1s" repeatCount="indefinite"/></rect></svg>';
        await act(async () => {
          image.onLoad?.({
            cacheType: 'disk',
            source: { width: 200, height: 100, url: uri, mediaType: 'image/svg+xml', svgAnimation }
          });
          image.onDisplay?.();
        });
        const settle = () =>
          act(async () => {
            await jest.advanceTimersByTimeAsync(400);
          });
        const player = () => screen.queryByTestId('compatible-svg-document-view');
        await settle();
        expect(player()).toBeTruthy();
        const gesture = createGestureController<PanGestureHandlerEventPayload>('rnrc-gesture-handler');
        const translationX = outcome === 'next' ? -256 : -32;
        await act(async () => {
          gesture.begin({ translationX: 0, translationY: 0 });
          gesture.activate({ translationX: -11, translationY: 0 });
          gesture.update({ translationX, translationY: 0 });
          await jest.advanceTimersByTimeAsync(0);
        });
        expect(player()).toBeNull();
        await settle();
        expect(player()).toBeNull();
        await act(async () => {
          const event = { translationX, translationY: 0, velocityX: outcome === 'next' ? -320 : 0, velocityY: 0 };
          if (outcome === 'cancel') gesture.cancel(event);
          else gesture.end(event);
        });
        await settle();
        if (outcome === 'next') {
          expect(mockReadingImages.get('https://images.invalid/next-slide.png')?.originalUpgradeEnabled).toBe(true);
          expect(player()).toBeNull();
        } else {
          expect(player()).toBeTruthy();
        }
        await screen.unmount();
      } finally {
        AppState.currentState = previous;
        jest.useRealTimers();
      }
    }
  );

  it('cancels selection only once a horizontal gallery gesture starts scrolling', async () => {
    const html = carouselHtml([
      '<img src="https://images.invalid/gesture-1.png" width="200" height="100">',
      '<img src="https://images.invalid/gesture-2.png" width="200" height="100">'
    ]);
    const view = await render(
      <BackBoundary>
        <ContentListFixture topic={roleContentTopic('opening', html, '<p>selectable opening</p>')} />
      </BackBoundary>
    );
    try {
      await emitSelectionActive(selectionSurfaceProps(view));
      expect(mockPreventRemove).toBe(true);
      mockCancelNativeSelection.mockClear();

      const pan = getByGestureTestId('rnrc-gesture-handler');
      expect(pan.config.maxPointers).toBe(1);
      expect(pan.config.activeOffsetXStart).toBeLessThan(0);
      expect(pan.config.activeOffsetXEnd).toBeGreaterThan(0);
      expect(pan.config.failOffsetYStart).toBeLessThan(0);
      expect(pan.config.failOffsetYEnd).toBeGreaterThan(0);
      const gesture = createGestureController<PanGestureHandlerEventPayload>('rnrc-gesture-handler');
      // RNGH injects recognized states here; native threshold arbitration needs device coverage.
      await act(async () => {
        gesture.begin({ translationX: 0, translationY: 0 });
        gesture.fail({ translationX: 0, translationY: 11 });
      });
      expect(mockCancelNativeSelection).not.toHaveBeenCalled();
      expect(mockPreventRemove).toBe(true);
      await act(async () => {
        gesture.begin({ translationX: 0, translationY: 0 });
        gesture.activate({ translationX: 11, translationY: 0 });
      });
      expect(mockCancelNativeSelection).not.toHaveBeenCalled();
      await act(async () => gesture.update({ translationX: 12, translationY: 0 }));
      expect(mockCancelNativeSelection).toHaveBeenCalledTimes(1);
      expect(mockPreventRemove).toBe(false);
      await act(async () => {
        gesture.update({ translationX: 20, translationY: 0 });
        gesture.end({ translationX: 20, translationY: 0, velocityX: 0, velocityY: 0 });
      });
      expect(mockCancelNativeSelection).toHaveBeenCalledTimes(1);
    } finally {
      await view.unmount();
      mockCancelNativeSelection.mockClear();
    }
  });

  it('bounds the lightbox and opens the selected original after resize, wraparound and recycling', async () => {
    const onOpenImagePreview: ImagePreviewSpy = jest.fn();
    const html = carouselHtml(
      Array.from({ length: 10 }, (_, index) => {
        const image = `<img src="https://images.invalid/slide-${index}.png" alt="gallery slide ${index}" width="230" height="500">`;
        return `<a class="lightbox" href="https://images.invalid/full-${index}.png">${image}</a>`;
      })
    );
    const topic = roleContentTopic('opening', html);
    const tree = (contentWidth = 320) => (
      <ContentListFixture topic={topic} contentWidth={contentWidth} onOpenImagePreview={onOpenImagePreview} />
    );
    const view = await render(tree());
    await showAllReadingRows();
    const gallery = within(view.getByTestId('topic-image-gallery'));
    expect(gallery.getByText('1 / 10')).toBeTruthy();
    expect(gallery.getAllByTestId('topic-image-frame', { includeHiddenElements: true })).toHaveLength(3);
    const firstSize = flatStyle(gallery.getByTestId('topic-image-frame'));
    expect(firstSize.height).toBeLessThanOrEqual(400);
    expect(firstSize.width / firstSize.height).toBeCloseTo(230 / 500);
    const firstImageUri = 'https://images.invalid/slide-0.png';
    const firstImageMounts = mockReadingImageMounts.get(firstImageUri);
    expect(firstImageMounts).toBeGreaterThan(0);
    await view.rerender(tree(280.4));
    const viewportSize = flatStyle(gallery.getByTestId('topic-image-gallery-carousel'));
    await fireEvent(view.getByTestId('topic-image-gallery-carousel'), 'layout', {
      nativeEvent: { layout: { x: 0, y: 0, width: viewportSize.width, height: viewportSize.height } }
    });
    expect(mockReadingImageMounts.get(firstImageUri)).toBe(firstImageMounts);
    await fireEvent.press(gallery.getByLabelText('上一张图片'));
    expect(gallery.getByText('10 / 10')).toBeTruthy();
    await fireEvent.press(gallery.getByLabelText('下一张图片'));
    expect(gallery.getByText('1 / 10')).toBeTruthy();
    const pageStyle = flatStyle(gallery.getByTestId('__CAROUSEL_ITEM_0__'));
    expect(viewportSize.width % 1).not.toBe(0);
    expect(pageStyle.width).toBe(viewportSize.width);
    for (let page = 0; page < 4; page++) await fireEvent.press(gallery.getByLabelText('下一张图片'));
    expect(gallery.getByText('5 / 10')).toBeTruthy();
    await act(async () => mockReadingList.showCells(false));
    expect(view.queryByTestId('topic-image-gallery')).toBeNull();
    await act(async () => mockReadingList.showCells(true));
    const restoredGallery = within(view.getByTestId('topic-image-gallery'));
    expect(restoredGallery.getByText('5 / 10')).toBeTruthy();
    expect(restoredGallery.getAllByTestId('topic-image-frame', { includeHiddenElements: true })).toHaveLength(3);
    expect(restoredGallery.queryByLabelText('gallery slide 0', { includeHiddenElements: true })).toBeNull();
    await fireEvent.press(restoredGallery.getByLabelText('gallery slide 4'));
    expectImagePreviewCall(
      onOpenImagePreview,
      'https://images.invalid/slide-4.png',
      'https://images.invalid/full-4.png'
    );
  });

  it('keeps the current slide, counter and preview together after a gallery shrinks and grows in place', async () => {
    const onOpenImagePreview: ImagePreviewSpy = jest.fn();
    const slides = Array.from(
      { length: 10 },
      (_, index) =>
        `<img src="https://images.invalid/resized-${index}.png" alt="resized slide ${index}" width="230" height="500">`
    );
    const tree = (length: number) => (
      <ContentListFixture
        topic={roleContentTopic('opening', carouselHtml(slides.slice(0, length)))}
        onOpenImagePreview={onOpenImagePreview}
      />
    );
    const view = await render(tree(10));
    const layoutGallery = async () => {
      const carousel = view.getByTestId('topic-image-gallery-carousel');
      const { width, height } = flatStyle(carousel);
      await fireEvent(carousel, 'layout', { nativeEvent: { layout: { x: 0, y: 0, width, height } } });
    };
    try {
      await showAllReadingRows();
      await layoutGallery();
      for (let page = 0; page < 4; page++) await fireEvent.press(view.getByLabelText('下一张图片'));
      expect(view.getByText('5 / 10')).toBeTruthy();
      for (const length of [3, 10]) {
        await view.rerender(tree(length));
        await showAllReadingRows({ load: false });
        await layoutGallery();
        expect(view.getByText(`3 / ${length}`)).toBeTruthy();
        expect(mockReadingImages.get('https://images.invalid/resized-2.png')?.originalUpgradeEnabled).toBe(true);
        expect(mockReadingImages.get('https://images.invalid/resized-1.png')?.originalUpgradeEnabled).toBe(false);
        onOpenImagePreview.mockClear();
        await fireEvent.press(view.getByLabelText('resized slide 2'));
        expect(onOpenImagePreview).toHaveBeenCalledTimes(1);
        expectImagePreviewCall(onOpenImagePreview, 'https://images.invalid/resized-2.png');
      }
      await fireEvent.press(view.getByLabelText('下一张图片'));
      expect(view.getByText('4 / 10')).toBeTruthy();
    } finally {
      await view.unmount();
    }
  });

  it('keeps prose and a clickable image in order between separate terminal sections', async () => {
    const onOpenImagePreview: ImagePreviewSpy = jest.fn();
    const imageUrl = 'https://img.example/terminal-proof.png';
    const topic = prepareTopicContent({
      ...selectionTopic,
      contentHtml: sanitizeContentHtml(
        '<p>💻 CPU</p><div class="forum-terminal-code">first terminal output</div>' +
          `<p>explanation before image</p><p><img src="${imageUrl}" alt="terminal proof" width="200" height="100"></p>` +
          '<p>explanation after image</p><p>🌐 Network</p><div class="forum-terminal-code">second terminal output</div>',
        selectionTopic.url
      )
    });
    const screen = await readAllRows(topic, { onOpenImagePreview });
    const image = screen.getByLabelText('terminal proof');
    const expected = [
      screen.getByText('first terminal output'),
      screen.getByText('explanation before image'),
      image,
      screen.getByText('explanation after image'),
      screen.getByText('second terminal output')
    ];
    const rendered = screen.container.queryAll((node) => expected.includes(node));
    expect(rendered.map((node) => expected.indexOf(node))).toEqual([0, 1, 2, 3, 4]);
    await fireEvent.press(image);
    expectImagePreviewCall(onOpenImagePreview, imageUrl);
  });

  it('drops a pending local vote when the same topic is rebound to another account', async () => {
    const topic = prepareTopicContent({
      ...selectionTopic,
      contentHtml: '<p>选择一个选项</p>',
      polls: [
        {
          id: 'sample',
          options: [
            { id: 'a', label: '甲' },
            { id: 'b', label: '乙' }
          ]
        }
      ]
    });
    const tree = (owner: string) => (
      <ContentListFixture
        actions={{ decisionFor: () => ({ allowed: true, reason: 'allowed' }) }}
        mediaSessionIdentity={owner}
        topic={topic}
      />
    );
    const view = await render(tree('nodeseek:1'));
    await fireEvent.press(view.getByRole('radio', { name: '甲' }));
    expect(view.getByRole('radio', { name: '甲' }).props.accessibilityState.checked).toBe(true);
    await view.rerender(tree('nodeseek:2'));
    expect(view.getByRole('radio', { name: '甲' }).props.accessibilityState.checked).toBe(false);
  });

  it('keeps Stardust status and payment guards while using the latest actions', async () => {
    const topic = prepareTopicContent({
      ...selectionTopic,
      source: 'nodeseek',
      url: 'https://www.nodeseek.com/post-42-1',
      contentHtml:
        '<forum-nodeseek-stardust member-id="42" ref-id="100" amount="5" data-one-time="false"></forum-nodeseek-stardust>'
    });
    const actions = {
      actionBusy: false,
      decisionFor: () => ({ allowed: true, reason: 'allowed' as const }),
      loadNodeSeekStardustStatus: jest.fn(async () => ({
        participantCount: 2,
        paymentCount: 2,
        totalAmount: 10,
        paid: false,
        closed: false
      })),
      payNodeSeekStardust: jest.fn(async () => 'unknown' as const)
    };
    const tree = (
      nextActions: Partial<React.ComponentProps<typeof TopicContentList>['actions']> = actions,
      active = true
    ) => <ContentListFixture active={active} topic={topic} actions={nextActions} />;
    const view = await render(tree());
    const card = view.getByTestId('nodeseek-stardust-card');
    expect(actions.loadNodeSeekStardustStatus).toHaveBeenCalledTimes(1);
    for (const active of [false, true]) {
      await view.rerender(tree({ ...actions, actionBusy: true }, active));
      expect(view.getByTestId('nodeseek-stardust-card') === card).toBe(true);
      if (active) expect(view.getByRole('button', { name: '支付 5 Stardust' })).toBeDisabled();
    }
    expect(actions.loadNodeSeekStardustStatus).toHaveBeenCalledTimes(1);
    expect(view.getByText('2 人已付 · 2 笔付款 · 累计 10 Stardust')).toBeTruthy();
    await view.rerender(tree({ ...actions, decisionFor: () => ({ allowed: false, reason: 'login-required' }) }));
    expect(view.getByRole('button', { name: '支付 5 Stardust' })).toBeDisabled();
    const latestPay = jest.fn(async () => 'unknown' as const);
    await view.rerender(tree({ ...actions, payNodeSeekStardust: latestPay }));
    await fireEvent.press(view.getByRole('button', { name: '支付 5 Stardust' }));
    expect(latestPay).toHaveBeenCalledTimes(1);
    expect(actions.payNodeSeekStardust).not.toHaveBeenCalled();
    expect(view.getByRole('button', { name: '结果待确认' })).toBeDisabled();
    await view.rerender(tree());
    expect(view.getByRole('button', { name: '结果待确认' })).toBeDisabled();
    await fireEvent.press(view.getByRole('button', { name: '结果待确认' }));
    expect(actions.payNodeSeekStardust).not.toHaveBeenCalled();
  });

  it('shows the opening policy after the article and keeps acceptance tied to server state', async () => {
    const policy = {
      postId: '121',
      version: '1',
      accepted: false,
      revoked: false,
      canAccept: true,
      canRevoke: false,
      acceptLabel: '我已知晓此更新内容',
      revokeLabel: '等我再仔细阅读一番'
    };
    const topic = linuxDoTopic({ contentHtml: '<p>本次更新内容</p>', policy });
    const setPolicyAcceptance = jest.fn(async (_policy: typeof policy, _accepted: boolean) => {});
    const actions = { decisionFor: () => ({ allowed: true, reason: 'allowed' as const }), setPolicyAcceptance };
    const tree = (submitted: boolean) => (
      <ContentListFixture
        topic={topic}
        actions={{
          ...actions,
          policySubmissions: submitted ? { '121': { postId: '121', version: '1', accepted: true } } : {}
        }}
      />
    );
    const view = await render(tree(false));
    const article = view.getByText('本次更新内容');
    const panel = view.getByTestId('discourse-policy-121');
    expect(
      view.container.queryAll((node) => node === article || node === panel).map((node) => node === article)
    ).toEqual([true, false]);
    await fireEvent.press(view.getByRole('button', { name: policy.acceptLabel }));
    expect(setPolicyAcceptance).toHaveBeenCalledWith(policy, true);
    await view.rerender(tree(true));
    expect(view.getByRole('button', { name: policy.acceptLabel })).toBeDisabled();
    expect(view.getByText('尚未确认阅读当前版本')).toBeTruthy();
    await view.rerender(
      <ContentListFixture
        topic={topic}
        actions={{ setPolicyAcceptance, decisionFor: () => ({ allowed: false, reason: 'unsupported' }) }}
      />
    );
    const unavailable = view.getByRole('button', { name: policy.acceptLabel });
    expect(unavailable).toBeDisabled();
    await fireEvent.press(unavailable);
    expect(setPolicyAcceptance).toHaveBeenCalledTimes(1);
  });

  it('keeps table hosts mounted across lifecycle and unrelated reading settings updates', async () => {
    const topic = prepareTopicContent({
      ...selectionTopic,
      contentHtml: '<table><tr><th>项目</th><th>内容</th></tr><tr><td>表格</td><td>保持位置</td></tr></table>'
    });
    const initialStyle = { settings: resolveReaderStyleSettings(selectionReaderData.settings), theme: selectionTheme };
    const tree = (active: boolean, style = initialStyle, contentWidth = 320) => (
      <ReaderStyleProvider value={style}>
        <ContentListFixture active={active} contentWidth={contentWidth} settings={style.settings} topic={topic} />
      </ReaderStyleProvider>
    );
    const view = await render(tree(true));
    const scroll = view.getByTestId('topic-html-table-scroll');
    const cell = view.getByText('保持位置');
    for (const active of [true, false, true]) {
      await view.rerender(tree(active));
      expect(view.getByTestId('topic-html-table-scroll') === scroll).toBe(true);
      expect(view.getByText('保持位置') === cell).toBe(true);
    }
    for (const [settings, contentWidth] of [
      [{ ...selectionReaderData.settings, listDensity: 'compact' }, 320],
      [{ ...selectionReaderData.settings, contentWidth: 'wide' }, 400]
    ] satisfies [typeof selectionReaderData.settings, number][]) {
      await view.rerender(
        tree(true, { settings: resolveReaderStyleSettings(settings), theme: selectionTheme }, contentWidth)
      );
      expect(view.getByTestId('topic-html-table-scroll') === scroll).toBe(true);
      expect(view.getByText('保持位置') === cell).toBe(true);
    }
  });

  it.each([false, true])('owns a rejected native selection cancellation after unmount=%s', async (unmount) => {
    const recordedEvents = captureDiagnosticEvents();
    const item = openingSelectionItem('<p>private selection</p>', 'private-row', 'linuxdo');
    let rejectCancellation!: (error: Error) => void;
    const cancellation = new Promise<void>((_resolve, reject) => {
      rejectCancellation = reject;
    });
    // Keep a broken owner from leaking into other tests; the oracle requires its own failure diagnostic.
    const observedRejection = cancellation.catch((error: unknown) => error);
    let view: Awaited<ReturnType<typeof render>> | undefined;
    try {
      view = await render(
        <SelectionSurfaceFixture backBoundary items={[item]} listRef={{ current: null }} sessionKey="private-session">
          <Text>selection content</Text>
        </SelectionSurfaceFixture>
      );
      const surface = selectionSurfaceProps(view);
      await emitSelectionActive(surface);
      expect(mockPreventRemove).toBe(true);
      mockCancelNativeSelection.mockClear();
      mockCancelNativeSelection.mockImplementationOnce(() => cancellation);
      await act(async () => mockHandleBack());
      expect(mockCancelNativeSelection).toHaveBeenCalledTimes(1);
      expect(mockPreventRemove).toBe(false);
      if (unmount) {
        await view.unmount();
        view = undefined;
      } else {
        await emitSelectionActive(surface);
        expect(mockPreventRemove).toBe(true);
      }
      const error = Object.assign(
        new Error(
          "Call to function 'ForumContentSelectionView.cancelSelection' has been rejected.\n→ Caused by: Unable to find the class expo.modules.forumcontentselection.ForumContentSelectionView view with tag 123\nPRIVATE_SELECTION_COMMAND"
        ),
        { code: 'ERR_L' }
      );
      await act(async () => {
        rejectCancellation(error);
        expect(await observedRejection).toBe(error);
      });
      expect(mockCancelNativeSelection).toHaveBeenCalledTimes(1);
      expect(recordedEvents).toContainEqual(
        expect.objectContaining({
          operation: 'selection-error',
          phase: 'finish',
          selectionError: 'cancel-command',
          exceptionKind: 'selection-view-missing',
          outcome: 'failure'
        })
      );
      expect(JSON.stringify(recordedEvents)).not.toMatch(
        /PRIVATE_SELECTION_COMMAND|private-row|private-session|private selection/
      );
      if (view) {
        expect(view.getByText('selection content')).toBeTruthy();
        expect(mockPreventRemove).toBe(true);
      }
    } finally {
      await view?.unmount();
      mockCancelNativeSelection.mockReset().mockImplementation(() => Promise.resolve());
      setDiagnosticWriter(null);
    }
  });

  it('records current native selection errors and ignores stale documents without exposing selection contents', async () => {
    const recordedEvents = captureDiagnosticEvents();
    try {
      const item = openingSelectionItem('<p>private selected text</p>', 'private-row');
      const screen = await render(
        <SelectionSurfaceFixture items={[item]} sessionKey="private-session">
          <View />
        </SelectionSurfaceFixture>
      );
      const surface = screen.getByTestId('topic-selection-surface');
      await fireEvent(surface, 'selectionError', {
        nativeEvent: { code: 'copy-mapping-mismatch', revision: 'old-document' }
      });
      for (const code of ['cancel-command', 'module-unavailable', 'unknown-native-error']) {
        await fireEvent(surface, 'selectionError', { nativeEvent: { code, revision: surface.props.revision } });
      }
      expect(recordedEvents).toHaveLength(0);
      await fireEvent(surface, 'selectionError', {
        nativeEvent: {
          code: 'copy-mapping-mismatch',
          revision: surface.props.revision,
          rowKey: 'private-row',
          text: 'private selected text'
        }
      });
      await fireEvent(surface, 'selectionError', {
        nativeEvent: { code: 'copy-mapping-mismatch', revision: surface.props.revision }
      });
      expect(recordedEvents.filter((event) => event.phase === 'finish')).toEqual([
        expect.objectContaining({
          operation: 'selection-error',
          selectionError: 'copy-mapping-mismatch',
          outcome: 'failure'
        })
      ]);
      expect(JSON.stringify(recordedEvents)).not.toMatch(/private selected text|private-row|private-session/);
    } finally {
      setDiagnosticWriter(null);
    }
  });
  it('reports only current native selection to the route without rerendering body consumers', async () => {
    const item = openingSelectionItem('<p>正文</p>');
    const renders = jest.fn();
    const children = <SelectionTextProbe onRender={renders} />;
    const tree = (active: boolean, token = item.selectionToken) => (
      <SelectionSurfaceFixture
        active={active}
        backBoundary
        items={[{ ...item, selectionToken: token }]}
        listRef={{ current: null }}
        sessionKey="selection-events"
      >
        {children}
      </SelectionSurfaceFixture>
    );
    const view = await render(tree(true));
    const old = selectionSurfaceProps(view);
    mockSelectionEventRebuilds.mockClear();
    await view.rerender(tree(true));
    expect(mockSelectionEventRebuilds).not.toHaveBeenCalled();
    expect(selectionSurfaceProps(view).horizontalTargets).toBe(old.horizontalTargets);
    await emitSelectionActive(old);
    expect(mockPreventRemove).toBe(true);
    expect(renders).toHaveBeenCalledTimes(1);
    await act(async () => mockHandleBack());
    expect(mockPreventRemove).toBe(false);
    expect(renders).toHaveBeenCalledTimes(1);
    await view.rerender(tree(false));
    await emitSelectionActive(old);
    expect(mockPreventRemove).toBe(false);
    await view.rerender(tree(true));
    const current = selectionSurfaceProps(view);
    expect(current.revision).not.toBe(old.revision);
    await emitSelectionActive(old);
    expect(mockPreventRemove).toBe(false);
    await emitSelectionActive(current);
    expect(mockPreventRemove).toBe(true);
    await view.rerender(tree(true, `${item.selectionToken} `));
    expect(mockPreventRemove).toBe(false);
    await view.rerender(tree(true));
    await emitSelectionActive(current);
    expect(mockPreventRemove).toBe(false);
    await emitSelectionActive(selectionSurfaceProps(view));
    expect(mockPreventRemove).toBe(true);
  });
  it('passes the actual nested tab width to HTML, media and continuous code', async () => {
    const rows = compiledForumContent({
      source: 'nodeseek',
      role: 'opening',
      html: '<forum-terminal-report><forum-terminal-tab title="Images"><blockquote><ul><li><p><img src="https://img.example/width.png"></p><pre>full code</pre></li></ul></blockquote></forum-terminal-tab></forum-terminal-report>'
    }).rows;
    const mediaRow = rows.find((row) => row.type === 'richText');
    const codeRow = rows.find((row) => row.type === 'codeBlock');
    if (!mediaRow || mediaRow.type !== 'richText' || !codeRow || codeRow.type !== 'codeBlock')
      throw new Error('Expected tab media and code');
    function ImageWidth() {
      return <Text testID="width-probe">{`${useContentWidth()}:${useForumContentWidth()}`}</Text>;
    }
    const view = await render(
      <TRenderEngineProvider>
        <RenderHTMLConfigProvider renderers={{ img: ImageWidth }}>
          <TopicContentBlock contentWidth={320} row={mediaRow} />
          <TopicContentBlock contentWidth={320} row={codeRow} />
        </RenderHTMLConfigProvider>
      </TRenderEngineProvider>
    );
    const expected = 320 - 16 - StyleSheet.hairlineWidth * 2 - 18 - 28;
    expect(view.getByTestId('width-probe').props.children).toBe(`${expected}:${expected}`);
    expect(flatStyle(view.getByTestId('topic-code-frame')).minWidth).toBe(expected);
    expect(view.getByText('full code')).toBeTruthy();
  });
  it('renders NodeSeek native s markup with a visible strike', async () => {
    const row = compileRichRow('<p><s>**<em>555555</em></s></p>', 'nodeseek', 'reply');
    const screen = await render(<StyledHtml html={row.html} />);
    expect(screen.getByText('555555')).toHaveStyle({ textDecorationLine: 'line-through' });
  });

  it('renders legacy font hierarchy and submits the matching trailing-break token in one row', async () => {
    const row = compileRichRow('<p><font size="6">论坛总规则</font><br><br><br></p>', 'yaohuo');
    const item: TopicSelectionItem = {
      documentId: 'opening',
      rowKey: 'opening:legacy-font',
      selectionToken: row.selectionToken
    };
    const screen = await render(
      <SelectionSurfaceFixture items={[item]} sessionKey="yaohuo:5248:320:1:standard">
        <SelectionRow item={item}>
          <StyledHtml
            customHTMLElementModels={createHtmlCustomElementModels(selectionReaderData.settings.lineHeight)}
            emSize={16}
            enableUserAgentStyles
            html={row.html}
          />
        </SelectionRow>
      </SelectionSurfaceFixture>
    );

    expect(screen.getByText('论坛总规则')).toHaveStyle({ fontSize: 32, lineHeight: 48 });
    expect(JSON.parse(row.selectionToken).owners[0]?.text).toBe('论坛总规则\n\n');
    expect(selectionSurfaceProps(screen).rows[0]).toMatchObject({
      rowKey: item.rowKey,
      selectionToken: row.selectionToken
    });
  });

  it('coordinates one opening-post selection across rich text, media, table, and code rows', async () => {
    const { rows } = compiledForumContent({
      html:
        '<p>开头😀<img class="emoji" width="20" height="20" src="https://img.example/emoji.png" alt="笑"></p>' +
        '<p><img width="640" height="360" src="https://img.example/standalone.png" alt="独立图"></p>' +
        '<h3>配置</h3>' +
        '<table><tbody><tr><th>CPU</th><th>规格</th></tr><tr><td>核心</td><td>1 核</td></tr></tbody></table>' +
        '<forum-sticker-row><forum-sticker src="https://img.example/sticker.webp" title="贴纸">ignored</forum-sticker></forum-sticker-row>' +
        '<pre>const face = "😀";\n</pre>' +
        '<p>尾声</p>',
      role: 'opening',
      source: 'nodeseek'
    });

    expect(rows.map((row) => row.type)).toEqual(['richText', 'table', 'richText', 'codeBlock', 'richText']);
    expect(rows.every((row) => row.part === 'only')).toBe(true);

    const items: TopicSelectionItem[] = rows.map((row, index) => ({
      documentId: 'opening',
      rowKey: `opening:${row.type}:${index}`,
      selectionToken: row.selectionToken
    }));
    const scrollToOffset = jest.fn();

    const screen = await render(
      <SelectionSurfaceFixture items={items} listRef={mockScrollListRef(120, scrollToOffset)}>
        <View>
          <SelectionCoordinatorProbe />
          {rows.map((row, index) => (
            <SelectionRow key={`${row.semanticId}:${row.segmentIndex}`} item={items[index]!}>
              {'html' in row ? (
                <ProductionRichTextRow html={row.html} />
              ) : row.type === 'codeBlock' ? (
                <TopicContentBlock contentWidth={320} row={row} />
              ) : null}
            </SelectionRow>
          ))}
        </View>
      </SelectionSurfaceFixture>
    );
    const surface = screen.getByTestId('topic-selection-surface');
    const nativeRows = surface.props.rows as {
      documentId: string;
      nativeId: string;
      rowKey: string;
      selectionToken: string;
    }[];

    expect(nativeRows.map(({ documentId }) => documentId)).toEqual(Array(rows.length).fill('opening'));
    expect(nativeRows.map(({ rowKey }) => rowKey)).toEqual(items.map(({ rowKey }) => rowKey));
    expect(nativeRows.map(({ selectionToken }) => selectionToken)).toEqual(rows.map((row) => row.selectionToken));
    nativeRows.forEach((nativeRow) => {
      expect(screen.getByTestId(`selection-row-${nativeRow.rowKey}`).props.nativeID).toBe(nativeRow.nativeId);
    });
    expect(surface).toHaveStyle({ flex: 1 });
    expect(surface.props.accessible).toBe(false);
    expect(screen.getByTestId('selection-coordinator-probe').props.accessibilityState.selected).toBe(true);
    expect(screen.getByTestId('topic-selection-content')).toHaveStyle({ flex: 1 });
    expect(screen.getByTestId('topic-selection-content').props.accessible).toBe(false);
    expect(screen.getByTestId('topic-inline-image')).toBeTruthy();
    expect(screen.getByTestId('topic-image-frame')).toBeTruthy();
    expect(screen.getByText('const face = "😀";').parent?.props.selectable).toBe(false);
    const identity = { revision: surface.props.revision, dragId: 2 };
    surface.props.onSelectionDragChange({ nativeEvent: { ...identity, active: true } });
    const frame = { ...identity, delta: -28 };
    surface.props.onAutoScroll({ nativeEvent: { delta: -28 } });
    surface.props.onAutoScroll({ nativeEvent: { ...frame, revision: 'previous' } });
    surface.props.onAutoScroll({ nativeEvent: { ...frame, dragId: 1 } });
    expect(scrollToOffset).not.toHaveBeenCalled();
    surface.props.onAutoScroll({ nativeEvent: frame });
    expect(scrollToOffset).toHaveBeenCalledWith({ animated: false, offset: 92 });
    surface.props.onSelectionDragChange({ nativeEvent: { ...identity, active: false } });
    surface.props.onAutoScroll({ nativeEvent: frame });
    expect(scrollToOffset).toHaveBeenCalledTimes(1);
  });

  it('exposes the same emoji names to screen readers and selection in the body', async () => {
    const topic = linuxDoTopic({
      contentHtml:
        '<p>前<img class="emoji" src="https://img.example/a.png">' +
        '<img class="emoji" title=":sob:" src="https://img.example/b.png">' +
        '<img class="emoji" alt="微笑" title="备用" src="https://img.example/c.png">后</p>'
    });
    const screen = await readAllRows(topic);
    const labels = ['表情', ':sob:', '微笑'];
    expect(selectionText(screen)).toContain('前表情:sob:微笑后');
    for (const name of labels) expect(screen.getByRole('image', { name })).toBeTruthy();
  });

  it.each(['details', 'callout'])(
    'uses the same readable fallback for unlabelled emoji in the %s toggle and selection',
    async (kind) => {
      const title =
        '前<img class="emoji" src="https://img.example/a.png"><img class="emoji" title=":sob:" src="https://img.example/b.png">后';
      const screen = await renderEmojiToggle(kind, title);
      expect(screen.getAllByTestId('topic-inline-image-attachment')).toHaveLength(2);
      const heading = screen.getByLabelText('前表情:sob:后');
      expect(selectionText(screen)).toContain('前表情:sob:后');
      expect(selectionText(screen)).not.toContain('展开正文');
      await fireEvent.press(heading);
      expect(selectionText(screen)).toContain('展开正文');
    }
  );

  it('keeps opening selection and text after an inline image in compact bundled typography', async () => {
    const reply = linuxDoReply(1, '<p>reply body</p><pre>reply code</pre>', {
      author: 'reply-author',
      commentId: 222,
      createdAt: selectionTopic.createdAt,
      signatureHtml: '<p>reply signature</p>'
    });
    const accepted = linuxDoReply(
      42,
      '<p>accepted body</p><pre>accepted code</pre>',
      { author: 'accepted-author', createdAt: selectionTopic.createdAt },
      'quoted-reply'
    );
    const quoted = linuxDoReply(
      9,
      '<p>expanded quote body</p>',
      { author: 'quoted-author', createdAt: selectionTopic.createdAt },
      'quoted-reply'
    );
    const topic = linuxDoTopic({
      url: 'https://linux.do/t/topic/selection-topic',
      acceptedAnswerFloor: 42,
      solved: true,
      replies: [reply],
      replyCount: 1,
      contentHtml:
        '<p>opening body<img src="https://img.example/inline.png" alt="行内图" width="20" height="20">图后正文</p>' +
        '<table><tr><td>opening cell</td></tr></table><pre>opening code</pre>' +
        '<details open><summary>opening details</summary><p>details body</p></details>' +
        '<details><summary>collapsed details</summary><p>collapsed details body</p></details>' +
        '<aside class="quote" data-post="9" data-topic="quoted-topic" data-username="quoted-author"><div class="title">quoted-author:</div><blockquote>quote preview</blockquote></aside>' +
        '<forum-terminal-report><forum-terminal-tab title="Visible"><div class="forum-terminal-code">visible terminal body</div></forum-terminal-tab>' +
        '<forum-terminal-tab title="Hidden"><div class="forum-terminal-code">hidden terminal body</div></forum-terminal-tab></forum-terminal-report>'
    });
    const compactSettings: ReaderSettings = {
      ...selectionReaderData.settings,
      fontFamily: 'app',
      fontScale: 1.4,
      lineHeight: 'compact',
      uiFontFamily: 'system',
      uiFontScale: 0.85
    };
    const tree = (settings: ReaderSettings) => (
      <ReaderStyleProvider value={{ settings: resolveReaderStyleSettings(settings), theme: selectionTheme }}>
        <ContentListFixture
          settings={settings}
          topic={topic}
          quotedReplies={{ 'linuxdo:selection-topic:42': accepted, 'linuxdo:quoted-topic:9': quoted }}
        />
      </ReaderStyleProvider>
    );
    const screen = await render(tree(compactSettings));
    await fireEvent.press(screen.getByLabelText('查看完整解决方案，第 42 楼'));
    await fireEvent.press(within(screen.getByTestId('topic-quote-quoted-topic-9')).getByLabelText('展开'));
    const nativeRows = selectionSurfaceProps(screen).rows as { nativeId: string; selectionToken: string }[];
    const manifest = selectionText(screen);
    for (const visible of [
      'opening body',
      '图后正文',
      'opening cell',
      'opening code',
      'details body',
      'visible terminal body',
      'expanded quote body'
    ]) {
      expect(manifest).toContain(visible);
    }
    for (const excluded of [
      'collapsed details body',
      'hidden terminal body',
      'reply body',
      'reply code',
      'reply signature',
      'accepted body',
      'accepted code'
    ]) {
      expect(manifest).not.toContain(excluded);
    }
    const nativeMarkers = screen.container.queryAll((node) => node.props.nativeID?.startsWith('topic-selection-'));
    expect(nativeMarkers.map((node) => node.props.nativeID).sort()).toEqual(
      nativeRows.map((row) => row.nativeId).sort()
    );
    for (const marker of nativeMarkers) {
      expect(marker.props.collapsable).toBe(false);
    }
    expect(screen.getByText('opening code').parent?.props.selectable).toBe(false);
    expect(screen.getByText('accepted code').parent?.props.selectable).toBe(false);
    expect(screen.getByText('reply code').parent?.props.selectable).toBe(false);
    expect(screen.getByText('reply signature')).toBeTruthy();
    expect(screen.getByTestId('topic-inline-image-attachment')).toBeTruthy();
    expect(screen.getByText(/图后正文/)).toHaveStyle({
      fontFamily: READER_APP_FONT_FAMILY,
      fontSize: 22,
      lineHeight: 31
    });
    await fireEvent.press(screen.getByText('Hidden'));
    const changed = selectionText(screen);
    expect(changed).toContain('hidden terminal body');
    expect(changed).not.toContain('visible terminal body');
    await fireEvent.press(screen.getByText('Visible'));
    expect(selectionSurfaceProps(screen).rows).toEqual(nativeRows);
    const revision = selectionSurfaceProps(screen).revision;
    const largerInterface: ReaderSettings = { ...compactSettings, uiFontFamily: 'app', uiFontScale: 1.4 };
    await screen.rerender(tree(largerInterface));
    expect(selectionSurfaceProps(screen).revision).toBe(revision);
    await screen.rerender(tree({ ...largerInterface, fontScale: 1.2 }));
    expect(selectionSurfaceProps(screen).revision).not.toBe(revision);
  });

  it('binds recycled cells only to rows in the current selection document', async () => {
    const old = openingSelectionItem('<p>旧片段</p>', 'opening:old');
    const next = openingSelectionItem('<p>新片段</p>', 'opening:new');
    const tree = (item: TopicSelectionItem) => (
      <SelectionSurfaceFixture items={[item]}>
        <View>
          <SelectionRow item={old}>
            <View />
          </SelectionRow>
          <SelectionRow item={next}>
            <View />
          </SelectionRow>
        </View>
      </SelectionSurfaceFixture>
    );
    const screen = await render(tree(old));
    const nativeId = (item: TopicSelectionItem) => screen.getByTestId(`selection-row-${item.rowKey}`).props.nativeID;
    expect(nativeId(old)).toBe(selectionSurfaceProps(screen).rows[0].nativeId);
    expect(nativeId(next)).toBeUndefined();
    await screen.rerender(tree(next));
    expect(nativeId(old)).toBeUndefined();
    expect(nativeId(next)).toBe(selectionSurfaceProps(screen).rows[0].nativeId);
  });

  it('fails closed before mounting repeated rows into the native coordinator', async () => {
    const repeated = openingSelectionItem('<p>正文</p>', 'opening:duplicate');
    const screen = await render(
      <SelectionSurfaceFixture items={[repeated, repeated]}>
        <View testID="duplicate-snapshot-content">
          <SelectionCoordinatorProbe />
        </View>
      </SelectionSurfaceFixture>
    );

    const surface = selectionSurfaceProps(screen);
    expect(surface.enabled).toBe(false);
    expect(surface.rows).toEqual([]);
    expect(screen.getByTestId('selection-coordinator-probe').props.accessibilityState.selected).toBe(false);
    expect(screen.getByTestId('duplicate-snapshot-content')).toBeTruthy();
  });

  it('does not broadcast selection-token changes to stable row consumers', async () => {
    const item = openingSelectionItem('<p>正文</p>');
    const nonOpeningRender = jest.fn();
    const openingRender = jest.fn();
    const listRef = mockScrollListRef();
    const children = (
      <View>
        <SelectionTextProbe onRender={nonOpeningRender} />
        <SelectionRow item={item}>
          <SelectionTextProbe onRender={openingRender} />
        </SelectionRow>
      </View>
    );
    const screen = await render(
      <SelectionSurfaceFixture items={[item]} listRef={listRef}>
        {children}
      </SelectionSurfaceFixture>
    );

    expect(nonOpeningRender).toHaveBeenLastCalledWith(false);
    expect(openingRender).toHaveBeenLastCalledWith(true);
    expectCalledOnce({ nonOpeningRender, openingRender });

    await screen.rerender(
      <SelectionSurfaceFixture items={[{ ...item, selectionToken: `${item.selectionToken} ` }]} listRef={listRef}>
        {children}
      </SelectionSurfaceFixture>
    );

    expectCalledOnce({ nonOpeningRender, openingRender });
  });

  it('passes existing content through without a native wrapper on non-Android platforms', async () => {
    const originalPlatform = Platform.OS;
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
    try {
      const item = openingSelectionItem('<p>正文</p>');
      const screen = await render(
        <SelectionSurfaceFixture items={[item]}>
          <SelectionRow item={item}>
            <View testID="platform-fallback-content" />
          </SelectionRow>
        </SelectionSurfaceFixture>
      );

      expect(screen.queryByTestId('topic-selection-surface')).toBeNull();
      expect(screen.getByTestId('platform-fallback-content')).toBeTruthy();
      expect(screen.getByTestId('selection-row-opening:body').props.nativeID).toBeUndefined();
    } finally {
      Object.defineProperty(Platform, 'OS', { configurable: true, value: originalPlatform });
    }
  });

  it('passes existing content through when the Android native selection module is unavailable', async () => {
    let UnavailableSelectionSurface: typeof TopicSelectionSurface | undefined;
    const expo = require('expo-modules-core') as typeof import('expo-modules-core');
    jest.mocked(expo.requireNativeViewManager).mockImplementationOnce(() => {
      throw new Error('ForumContentSelection unavailable');
    });
    jest.isolateModules(() => {
      jest.doMock('react', () => React);
      UnavailableSelectionSurface = require('@/features/topic/selection/TopicSelectionSurface').TopicSelectionSurface;
    });
    jest.dontMock('react');
    if (!UnavailableSelectionSurface) throw new Error('Expected the fallback selection surface.');

    const screen = await render(
      <SelectionSurfaceFixture items={[openingSelectionItem('<p>正文</p>')]} Surface={UnavailableSelectionSurface}>
        <View testID="module-fallback-content" />
      </SelectionSurfaceFixture>
    );

    expect(screen.queryByTestId('topic-selection-surface')).toBeNull();
    expect(screen.getByTestId('module-fallback-content')).toBeTruthy();
  });
});

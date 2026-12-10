import { nativeHostMocks } from '../nativeHostMocks';
import { projectTestAccountSessions } from '../../helpers/accountSessions';
import { composerHostMessages } from '../composerHostMessages';
import { describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { Image, StyleSheet } from 'react-native';
import { NavigationContext, NavigationRouteContext } from '@react-navigation/native';
import { StartupPageLayoutProvider } from '@/ui/navigation/startupPageLayout';
import { createSiteSessionStates } from '@/domain/session/siteSessionState';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import { formatDateTime } from '@/domain/forum/presentation';
import { createEmptyReaderData, type ReaderSettings } from '@/domain/reader/readerData';
import type { ForumNotification, NotificationDetail } from '@/domain/notifications/models';
import type { NotificationState } from '@/platform/notifications/notificationStore';
import { NotificationDetailScreen as NotificationDetailScreenView } from '@/features/notifications/NotificationDetailScreen';
import { NotificationSettingsScreen } from '@/features/notifications/NotificationSettingsScreen';
import { NotificationsScreen } from '@/features/notifications/NotificationScreens';
import { act, fireEvent, render, waitFor, within } from '../render';
import { resolveReaderStyleSettings, createTheme, lineHeightMultiplier } from '@/ui/theme/tokens';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { ForumSessionEpochProvider } from '@/platform/media/mediaSessionEpoch';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import * as notificationPresentation from '@/features/notifications/notificationPresentation';
import * as notificationStyles from '@/features/notifications/styles';
import * as forumHtmlStyles from '@/ui/content/forumHtmlStyles';

jest.mock('@/ui/media/ImagePreviewModal', () => {
  const ReactModule = require('react') as typeof React;
  const { Pressable, Text, View } = require('react-native') as typeof import('react-native');
  return {
    ImagePreviewModal: ({
      preview,
      onClose,
      onSelect
    }: React.ComponentProps<typeof import('@/ui/media/ImagePreviewModal').ImagePreviewModal>) =>
      preview
        ? ReactModule.createElement(
            View,
            { testID: 'message-image-preview' },
            ReactModule.createElement(Text, { testID: 'message-preview-data' }, JSON.stringify(preview)),
            ReactModule.createElement(Pressable, { accessibilityLabel: '关闭图片预览', onPress: onClose }),
            ReactModule.createElement(Pressable, { accessibilityLabel: '预览切到第一张', onPress: () => onSelect(0) })
          )
        : null
  };
});

// Metro uses the source entry and React 19's JSX runtime. The CommonJS entry
// uses createElement, which still applies defaultProps and hides missing styles.
jest.mock('react-native-render-html', () => jest.requireActual('react-native-render-html/src'));

const ignoreExternalUrl = () => undefined;

function NotificationDetailScreen({
  onOpenExternalUrl = ignoreExternalUrl,
  ...props
}: Omit<React.ComponentProps<typeof NotificationDetailScreenView>, 'onOpenExternalUrl'> & {
  onOpenExternalUrl?: (url: string) => void;
}) {
  return <NotificationDetailScreenView {...props} onOpenExternalUrl={onOpenExternalUrl} />;
}

jest.mock('lucide-react-native', () => {
  const Icon = () => null;
  return {
    ChevronDown: Icon,
    ChevronRight: Icon,
    CodeXml: Icon,
    ImagePlus: Icon,
    Maximize2: Icon,
    Minimize2: Icon,
    Redo2: Icon,
    SquarePen: Icon,
    TextCursorInput: Icon,
    Undo2: Icon,
    X: Icon
  };
});

let mockSafeAreaBottom = 0;
let mockSafeAreaTop = 0;
let mockNotificationFlashListExtraData: unknown;
let mockNotificationFlashListData: unknown;
let mockNotificationFlashListInstance: object;
let mockNotificationNestedScrollEnabled: boolean | undefined;
const mockNotificationScrollToOffset = jest.fn();

jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<typeof import('react-native-safe-area-context')>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ bottom: mockSafeAreaBottom, left: 0, right: 0, top: mockSafeAreaTop })
}));

jest.mock('@shopify/flash-list', () => {
  const ReactModule = require('react') as typeof React;
  const { Pressable, View } = require('react-native') as typeof import('react-native');
  return {
    FlashList: ({
      ref,
      data = [],
      extraData,
      keyExtractor,
      ListEmptyComponent,
      ListFooterComponent,
      ListHeaderComponent,
      nestedScrollEnabled,
      onEndReached,
      refreshControl,
      renderItem,
      testID
    }: {
      ref?: React.Ref<{ scrollToOffset: typeof mockNotificationScrollToOffset }>;
      data?: unknown[];
      extraData?: unknown;
      keyExtractor?: (item: unknown, index: number) => string;
      ListEmptyComponent?: React.ReactNode;
      ListFooterComponent?: React.ReactNode;
      ListHeaderComponent?: React.ReactNode;
      nestedScrollEnabled?: boolean;
      onEndReached?: () => void;
      refreshControl?: React.ReactNode;
      renderItem?: (info: { item: unknown; index: number }) => React.ReactNode;
      testID?: string;
    }) => {
      const [instance] = ReactModule.useState({});
      mockNotificationFlashListInstance = instance;
      ReactModule.useImperativeHandle(ref, () => ({ scrollToOffset: mockNotificationScrollToOffset }));
      mockNotificationFlashListExtraData = extraData;
      mockNotificationFlashListData = data;
      mockNotificationNestedScrollEnabled = nestedScrollEnabled;
      const refreshHandler = ReactModule.isValidElement<{ onRefresh?: () => void }>(refreshControl)
        ? refreshControl.props.onRefresh
        : undefined;
      return ReactModule.createElement(
        View,
        { testID },
        ListHeaderComponent,
        refreshControl,
        ...data.map((item: unknown, index: number) =>
          ReactModule.createElement(View, { key: keyExtractor?.(item, index) || index }, renderItem?.({ item, index }))
        ),
        data.length ? null : ListEmptyComponent,
        ListFooterComponent,
        refreshHandler
          ? ReactModule.createElement(Pressable, { testID: 'notification-list-refresh', onPress: refreshHandler })
          : null,
        onEndReached
          ? ReactModule.createElement(Pressable, { testID: 'notification-list-end-reached', onPress: onEndReached })
          : null
      );
    }
  };
});

const notification: ForumNotification = {
  source: 'nodeseek',
  id: 'reply:1',
  kind: 'reply',
  actor: { name: '张三' },
  title: '一个主题',
  preview: '回复预览',
  createdAt: null,
  unread: true,
  target: { type: 'information' }
};

function listProps(unknownSite?: NotificationSource, isVerifying = false) {
  const sessions = projectTestAccountSessions(createSiteSessionStates());
  if (unknownSite) sessions[unknownSite] = { ...sessions[unknownSite], identityTrust: 'unknown', isVerifying };
  return {
    activeSources: ['nodeseek', 'linuxdo', 'yaohuo'] as const,
    enabledSources: ['nodeseek', 'linuxdo', 'yaohuo'] as const,
    errors: {},
    fetchingMore: false,
    hasMore: false,
    items: [notification],
    loading: false,
    markAllBusy: false,
    refreshing: false,
    sessions,
    source: 'all' as const,
    unreadOnly: false,
    onChangeSource: jest.fn(),
    onChangeUnreadOnly: jest.fn(),
    onItemPress: jest.fn(),
    onLoadMore: jest.fn(),
    onMarkAll: jest.fn(),
    onRefresh: jest.fn(),
    onRetryAccountStatus: jest.fn(),
    onLoginSource: jest.fn(),
    onRetrySource: jest.fn()
  };
}

function notificationState(globalEnabled = true): NotificationState {
  const sourceState = { intentEnabled: false, baselineReady: false, deliveredIds: [] };
  return {
    version: 1,
    globalEnabled,
    hasOptedIn: globalEnabled,
    androidPermissionRequestStarted: globalEnabled,
    sources: {
      nodeseek: { ...sourceState },
      linuxdo: { ...sourceState },
      yaohuo: { ...sourceState }
    }
  };
}

describe('notification screens', () => {
  it('reports visible private floors on layout and stops measuring when stationary or covered', async () => {
    jest.useFakeTimers();
    const onPrivateVisiblePosts = jest.fn<(floors: readonly number[]) => void>();
    const props = {
      contentWidth: 360,
      detail: {
        notification: { ...notification, kind: 'private-message' as const },
        title: '私信',
        messages: [{ id: 'read-2', postNumber: 2, author: 'alice', createdAt: null, contentText: '正文' }]
      },
      loading: false,
      onOpenTopic: jest.fn(),
      onRetry: jest.fn(),
      onPrivateVisiblePosts
    };
    try {
      const view = await render(<NotificationDetailScreen {...props} privateReadActive={false} />);
      await fireEvent(view.getByTestId('notification-detail-scroll'), 'layout', {
        nativeEvent: { layout: { y: 0, height: 100 } }
      });
      await fireEvent(view.getByTestId('notification-message-read-2'), 'layout', {
        nativeEvent: { layout: { y: 50, height: 100 } }
      });
      await act(() => jest.advanceTimersByTime(30));
      expect(onPrivateVisiblePosts).not.toHaveBeenCalled();
      await view.rerender(<NotificationDetailScreen {...props} />);
      await act(() => jest.advanceTimersByTime(30));
      expect(onPrivateVisiblePosts).toHaveBeenLastCalledWith([2]);
      onPrivateVisiblePosts.mockClear();
      await act(() => jest.advanceTimersByTime(3000));
      expect(onPrivateVisiblePosts).not.toHaveBeenCalled();
      await view.rerender(<NotificationDetailScreen {...props} replyVisible />);
      expect(onPrivateVisiblePosts).toHaveBeenLastCalledWith([]);
      onPrivateVisiblePosts.mockClear();
      await act(() => jest.advanceTimersByTime(3000));
      expect(onPrivateVisiblePosts).not.toHaveBeenCalled();
      await view.rerender(<NotificationDetailScreen {...props} />);
      await act(() => jest.advanceTimersByTime(30));
      expect(onPrivateVisiblePosts).toHaveBeenLastCalledWith([2]);
      await view.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('shares presentation styles across HTML messages and recalculates when the theme changes', async () => {
    const screenStyles = jest.spyOn(notificationStyles, 'createNotificationStyles');
    const htmlStyles = jest.spyOn(forumHtmlStyles, 'buildHtmlRenderingStyles');
    const messages = Array.from({ length: 6 }, (_, index) => ({
      id: String(index),
      author: 'alice',
      createdAt: null,
      contentHtml: `<p>消息 ${index}</p>`,
      mine: false
    }));
    const detail: NotificationDetail = {
      notification: { ...notification, kind: 'private-message' },
      title: '私信',
      messages
    };
    const screen = (
      <NotificationDetailScreen
        contentWidth={360}
        detail={detail}
        loading={false}
        onOpenTopic={jest.fn()}
        onRetry={jest.fn()}
      />
    );
    const settings = resolveReaderStyleSettings(createEmptyReaderData().settings);
    const scene = (dark: boolean) => (
      <ReaderStyleProvider value={{ settings, theme: createTheme({ theme: dark ? 'dark' : 'light' }) }}>
        {screen}
      </ReaderStyleProvider>
    );
    try {
      const view = await render(scene(false));
      expect(view.queryAllByText('归属未知')).toHaveLength(0);
      expect({ screen: screenStyles.mock.calls.length, html: htmlStyles.mock.calls.length }).toEqual({
        screen: 1,
        html: 1
      });
      await view.rerender(scene(true));
      expect({ screen: screenStyles.mock.calls.length, html: htmlStyles.mock.calls.length }).toEqual({
        screen: 2,
        html: 2
      });
      expect(view.getByText('消息 5')).toBeTruthy();
    } finally {
      screenStyles.mockRestore();
      htmlStyles.mockRestore();
    }
  });
  it('keeps conversation message work idle while the draft and reply status change', async () => {
    const formatTime = jest.spyOn(notificationPresentation, 'formatNotificationTime');
    let messageIdReads = 0;
    const messages: NonNullable<NotificationDetail['messages']> = Array.from({ length: 80 }, (_, index) => ({
      get id() {
        messageIdReads++;
        return `message-${index}`;
      },
      author: `author-${index}`,
      contentText: `message body ${index}`,
      createdAt: '2026-08-03T10:00:00Z',
      mine: false
    }));
    const detail: NotificationDetail = {
      notification: { ...notification, kind: 'private-message' },
      title: '长会话',
      messages,
      reply: { format: 'plain-text' }
    };
    const props = {
      contentWidth: 360,
      detail,
      loading: false,
      onOpenTopic: jest.fn(),
      onRetry: jest.fn()
    };
    try {
      const view = await render(<NotificationDetailScreen {...props} />);
      expect(formatTime).toHaveBeenCalledTimes(messages.length);
      formatTime.mockClear();
      messageIdReads = 0;
      for (let index = 0; index < 8; index++) {
        await view.rerender(
          <NotificationDetailScreen {...props} replyContent={`草稿 ${index}`} replyStatus={`状态 ${index}`} />
        );
      }
      expect({ formatted: formatTime.mock.calls.length, messageIdReads }).toEqual({ formatted: 0, messageIdReads: 0 });
      expect(view.getByText('message body 79')).toBeTruthy();
      expect(view.getByLabelText('继续编辑私信草稿')).toBeTruthy();

      const changedMessages = messages.map((message, index) =>
        index === 0 ? { ...message, contentText: 'updated body' } : message
      );
      changedMessages.push({
        id: 'new-message',
        author: 'new author',
        contentText: 'new body',
        createdAt: null,
        mine: false
      });
      await view.rerender(
        <NotificationDetailScreen {...props} detail={{ ...detail, messages: changedMessages }} replyContent="草稿 7" />
      );
      expect(view.queryByText('message body 0')).toBeNull();
      expect(view.getByText('updated body')).toBeTruthy();
      expect(view.getByText('new body')).toBeTruthy();
    } finally {
      formatTime.mockRestore();
    }
  });

  it('renders a NodeSeek system message summary without repeating raw Markdown', async () => {
    const preview = '您的帖子『[标题](https://www.nodeseek.com/post-1-1)』被星辰点赞';
    const item: ForumNotification = {
      ...notification,
      kind: 'private-message',
      actor: { name: '系统通知' },
      title: '系统通知',
      preview
    };
    const view = await render(<NotificationsScreen {...listProps()} items={[item]} />);
    expect(view.getByText('您的帖子『标题』被星辰点赞')).toBeTruthy();
    expect(view.queryByText(preview)).toBeNull();
  });

  it('keeps unchanged message rows idle while pagination settles and updates only changed messages', async () => {
    const title = jest.spyOn(notificationPresentation, 'notificationTitleText');
    try {
      const props = listProps();
      const items = Array.from({ length: 20 }, (_, index) => ({ ...notification, id: `reply:${index}` }));
      const view = await render(<NotificationsScreen {...props} items={items} hasMore />);
      title.mockClear();
      await view.rerender(<NotificationsScreen {...props} items={items} hasMore fetchingMore />);
      await view.rerender(<NotificationsScreen {...props} items={items} hasMore />);
      expect(title).not.toHaveBeenCalled();

      const changed = { ...items[3], title: '已更新的主题' };
      const updated = items.map((item, index) => (index === 3 ? changed : item));
      await view.rerender(<NotificationsScreen {...props} items={updated} hasMore />);
      expect(title).toHaveBeenCalledTimes(1);
      expect(view.getByText('已更新的主题')).toBeTruthy();
      const onItemPress = jest.fn();
      title.mockClear();
      await view.rerender(<NotificationsScreen {...props} items={updated} onItemPress={onItemPress} />);
      expect(title).not.toHaveBeenCalled();
      await fireEvent.press(view.getByText('已更新的主题'));
      expect(onItemPress).toHaveBeenCalledWith(changed);
    } finally {
      title.mockRestore();
    }
  });

  const imageDetail = {
    notification: { ...notification, kind: 'private-message' as const },
    title: '私信图片',
    messages: [
      {
        id: 'photo',
        author: 'Bob',
        createdAt: null,
        mine: false,
        contentHtml:
          '<p><img src="https://www.nodeseek.com/photo-thumb.png" data-original="https://www.nodeseek.com/photo-original.png" width="300" height="200" alt="第一张" referrerpolicy="no-referrer"></p>'
      },
      {
        id: 'sticker',
        author: 'Bob',
        createdAt: null,
        mine: false,
        contentHtml:
          '<p><img class="sticker" src="https://www.nodeseek.com/static/image/sticker/ac/04.png" alt="ac04" width="64" height="64"></p><p>文字<img class="emoji" src="https://linux.do/images/emoji/twemoji/smile.png" alt=":smile:" width="20" height="20"></p><p><a href="https://example.com/page">外部链接</a><a href="https://linux.do/t/topic/123/4">主题链接</a></p>'
      }
    ]
  };

  it('updates reused conversation bubbles for appearance, width, media identity and current actions', async () => {
    const lightSettings = resolveReaderStyleSettings(createEmptyReaderData().settings);
    let appearance = { settings: lightSettings, theme: createTheme(lightSettings) };
    let sessionEpochs = initialForumSessionEpochs;
    const detail: NotificationDetail = {
      ...imageDetail,
      messages: [
        ...imageDetail.messages,
        { id: 'plain', author: 'Alice', createdAt: null, contentText: 'plain body', mine: false }
      ],
      reply: { format: 'plain-text' }
    };
    const oldOpenExternalUrl = jest.fn();
    const oldOpenTopic = jest.fn();
    let props: React.ComponentProps<typeof NotificationDetailScreen> = {
      contentWidth: 360,
      detail,
      loading: false,
      onOpenExternalUrl: oldOpenExternalUrl,
      onOpenTopic: oldOpenTopic,
      onRetry: jest.fn()
    };
    const tree = () => (
      <ReaderStyleProvider value={appearance}>
        <ForumSessionEpochProvider sessionEpochs={sessionEpochs}>
          <NotificationDetailScreen {...props} />
        </ForumSessionEpochProvider>
      </ReaderStyleProvider>
    );
    const view = await render(tree());
    expect(StyleSheet.flatten(view.getByLabelText('第一张').props.style).width).toBe(259);
    props = { ...props, contentWidth: 240 };
    await view.rerender(tree());
    expect(StyleSheet.flatten(view.getByLabelText('第一张').props.style).width).toBe(173);

    const darkSettings: ReaderSettings = { ...lightSettings, theme: 'dark', fontScale: 1.25 };
    appearance = { settings: resolveReaderStyleSettings(darkSettings), theme: createTheme(darkSettings) };
    await view.rerender(tree());
    expect(StyleSheet.flatten(view.getByText('plain body').props.style)).toMatchObject({
      color: appearance.theme.ink,
      fontSize: Math.round(14 * darkSettings.fontScale)
    });
    const firstIdentity = view.getByLabelText('第一张').props.source[0].headers['X-WZ-Forum-Media-Identity'];
    sessionEpochs = { ...initialForumSessionEpochs, nodeseek: 1 };
    await view.rerender(tree());
    expect(view.getByLabelText('第一张').props.source[0].headers['X-WZ-Forum-Media-Identity']).not.toBe(firstIdentity);
    props = { ...props, detail: { ...detail, notification: { ...detail.notification, source: 'linuxdo' } } };
    await view.rerender(tree());
    expect(view.getByLabelText('第一张').props.source[0].headers['X-WZ-Forum-Media-Source']).toBe('linuxdo');

    const onOpenExternalUrl = jest.fn();
    const onOpenTopic = jest.fn();
    const onOpenReply = jest.fn();
    props = { ...props, onOpenExternalUrl, onOpenTopic, onOpenReply };
    await view.rerender(tree());
    await fireEvent.press(view.getByText('外部链接'));
    expect(onOpenExternalUrl).toHaveBeenCalledWith('https://example.com/page');
    await fireEvent.press(view.getByText('主题链接'));
    expect(onOpenTopic).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'linuxdo', id: '123' }),
      expect.anything()
    );
    await fireEvent.press(view.getByRole('button', { name: '回复私信' }));
    expect(onOpenReply).toHaveBeenCalledTimes(1);
    expect(oldOpenExternalUrl).not.toHaveBeenCalled();
    expect(oldOpenTopic).not.toHaveBeenCalled();
  });

  it('displays message bitmaps from their real load when native size probing rejects the image scheme', async () => {
    jest.spyOn(Image, 'getSize').mockImplementation((_uri, _success, failure) => {
      failure?.(new Error('Unsupported uri scheme for encoded image fetch!'));
    });
    const detail = {
      ...imageDetail,
      messages: [
        {
          id: 'embedded',
          author: 'Bob',
          createdAt: null,
          mine: false,
          contentHtml: '<img src="data:image/png;base64,aW1hZ2U=" alt="嵌入图片">'
        }
      ]
    };
    const view = await render(
      <NotificationDetailScreen
        contentWidth={360}
        detail={detail}
        loading={false}
        onOpenTopic={jest.fn()}
        onRetry={jest.fn()}
      />
    );
    expect(view.queryByTestId('image-error')).toBeNull();
    await fireEvent(view.getByLabelText('嵌入图片'), 'load', { nativeEvent: { source: { width: 960, height: 640 } } });
    expect(StyleSheet.flatten(view.getByLabelText('嵌入图片').props.style)).toMatchObject({
      width: 259,
      height: (259 * 640) / 960
    });
    await fireEvent.press(view.getByLabelText('预览图片：嵌入图片'));
    expect(view.getByTestId('message-image-preview')).toBeTruthy();
  });

  it('preserves small photos, bounds portrait height without cropping, and keeps failed photos previewable', async () => {
    const view = await render(
      <NotificationDetailScreen
        contentWidth={360}
        detail={{
          ...imageDetail,
          messages: [
            {
              id: 'dimensions',
              author: 'Bob',
              createdAt: null,
              mine: false,
              contentHtml:
                '<img src="https://example.com/small.png" width="48" height="32" alt="小图片"><img src="https://example.com/portrait.png" width="640" height="960" alt="竖图片">'
            }
          ]
        }}
        loading={false}
        onOpenTopic={jest.fn()}
        onRetry={jest.fn()}
      />
    );
    await fireEvent(view.getByLabelText('小图片'), 'load', { nativeEvent: { source: { width: 960, height: 640 } } });
    expect(StyleSheet.flatten(view.getByLabelText('小图片').props.style)).toMatchObject({ width: 48, height: 32 });
    await fireEvent(view.getByLabelText('竖图片'), 'load', { nativeEvent: { source: { width: 640, height: 960 } } });
    const portraitSize = StyleSheet.flatten(view.getByLabelText('竖图片').props.style);
    expect(portraitSize.height).toBe(320);
    expect(portraitSize.width / portraitSize.height).toBeCloseTo(640 / 960);
    await fireEvent(view.getByLabelText('竖图片'), 'error', { nativeEvent: { error: 'decode failed' } });
    expect(view.getByText('图片加载失败：竖图片')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('预览图片：竖图片'));
    expect(JSON.parse(view.getByTestId('message-preview-data').props.children).index).toBe(1);
  });

  it('suspends pending and new automatic scrolling while a photo preview is open and resumes the existing follow state', async () => {
    const frames: FrameRequestCallback[] = [];
    const animation = jest.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const scrollToEnd = jest.spyOn(nativeHostMocks.scrollView, 'scrollToEnd').mockImplementation(() => undefined);
    const flushFrames = async () => {
      const pending = frames.splice(0);
      await act(() => {
        pending.forEach((callback) => callback(0));
      });
    };
    try {
      const view = await render(
        <NotificationDetailScreen
          contentWidth={360}
          detail={imageDetail}
          loading={false}
          onOpenTopic={jest.fn()}
          onRetry={jest.fn()}
        />
      );
      const scroll = view.getByTestId('notification-detail-scroll');
      await fireEvent(scroll, 'contentSizeChange', 360, 1200);
      await fireEvent.press(view.getByLabelText('预览图片：第一张'));
      await flushFrames();
      expect(scrollToEnd).not.toHaveBeenCalled();
      await fireEvent(scroll, 'contentSizeChange', 360, 1300);
      await flushFrames();
      expect(scrollToEnd).not.toHaveBeenCalled();
      await fireEvent.press(view.getByLabelText('关闭图片预览'));
      expect(scrollToEnd).not.toHaveBeenCalled();
      await fireEvent(scroll, 'contentSizeChange', 360, 1400);
      await flushFrames();
      expect(scrollToEnd).toHaveBeenCalledWith({ animated: false });
    } finally {
      animation.mockRestore();
      scrollToEnd.mockRestore();
    }
  });

  it('opens private-message photos and stickers in one native preview gallery without moving the conversation', async () => {
    const onOpenExternalUrl = jest.fn();
    const onOpenTopic = jest.fn();
    const scrollToEnd = jest.spyOn(nativeHostMocks.scrollView, 'scrollToEnd').mockImplementation(() => undefined);
    try {
      const view = await render(
        <NotificationDetailScreen
          contentWidth={360}
          detail={imageDetail}
          loading={false}
          onOpenExternalUrl={onOpenExternalUrl}
          onOpenTopic={onOpenTopic}
          onRetry={jest.fn()}
        />
      );
      const scroll = view.getByTestId('notification-detail-scroll');
      const imageHeaders = view.getByLabelText('第一张').props.source[0].headers;
      expect(imageHeaders).toMatchObject({
        'X-WZ-Forum-Media-Source': 'nodeseek',
        'X-WZ-Forum-Media-Identity': expect.stringContaining('nodeseek:')
      });
      expect(imageHeaders?.Referer).toBeUndefined();
      await fireEvent(scroll, 'scrollBeginDrag');
      await fireEvent.press(view.getByLabelText('预览图片：第一张'));
      const first = JSON.parse(view.getByTestId('message-preview-data').props.children);
      expect(first).toMatchObject({
        contentSource: 'nodeseek',
        index: 0,
        referrer: { documentUrl: 'https://www.nodeseek.com' }
      });
      expect(first.items).toHaveLength(2);
      expect(first.items[0]).toMatchObject({
        originalUri: 'https://www.nodeseek.com/photo-original.png',
        referrerPolicy: 'no-referrer'
      });
      await fireEvent.press(view.getByLabelText('关闭图片预览'));
      expect(view.queryByTestId('message-image-preview')).toBeNull();
      await fireEvent.press(view.getByLabelText('预览图片：ac04'));
      expect(JSON.parse(view.getByTestId('message-preview-data').props.children).index).toBe(1);
      await fireEvent.press(view.getByLabelText('预览切到第一张'));
      expect(JSON.parse(view.getByTestId('message-preview-data').props.children).index).toBe(0);
      await fireEvent.press(view.getByLabelText('关闭图片预览'));
      await fireEvent.press(view.getByLabelText(':smile:'));
      expect(view.queryByTestId('message-image-preview')).toBeNull();
      await fireEvent.press(view.getByText('外部链接'));
      expect(onOpenExternalUrl).toHaveBeenCalledTimes(1);
      expect(onOpenExternalUrl).toHaveBeenCalledWith('https://example.com/page');
      await fireEvent.press(view.getByText('主题链接'));
      expect(onOpenTopic).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'linuxdo', id: '123' }),
        expect.anything()
      );
      expect(scrollToEnd).not.toHaveBeenCalled();
      expect(view.getByTestId('notification-detail-scroll')).toBe(scroll);
    } finally {
      scrollToEnd.mockRestore();
    }
  });

  it.each(['data-original', 'lightbox'] as const)(
    'opens the tapped private-message original when two photos share one thumbnail: %s',
    async (kind) => {
      const display = 'https://www.nodeseek.com/shared-thumb.png';
      const first = 'https://www.nodeseek.com/first-full.png';
      const second = 'https://www.nodeseek.com/second-full.png';
      const firstOriginal = kind === 'lightbox' ? second : '/first-full.png';
      const firstImage = `<img src="${display}" data-original="${firstOriginal}" width="300" height="200" alt="第一张">`;
      const firstHtml =
        kind === 'lightbox' ? `<a class="lightbox" href="/first-full.png">${firstImage}</a>` : firstImage;
      const detail: NotificationDetail = {
        ...imageDetail,
        messages: [
          { ...imageDetail.messages[0], contentHtml: `<p>${firstHtml}</p>` },
          {
            ...imageDetail.messages[1],
            contentHtml: `<p><img src="${display}" data-original="${second}" width="300" height="200" alt="第二张"></p>`
          }
        ]
      };
      const view = await render(
        <NotificationDetailScreen
          contentWidth={360}
          detail={detail}
          loading={false}
          onOpenTopic={jest.fn()}
          onRetry={jest.fn()}
        />
      );
      await fireEvent.press(view.getByLabelText('预览图片：第一张'));
      const firstPreview = JSON.parse(view.getByTestId('message-preview-data').props.children);
      expect(firstPreview.items.map((item: { originalUri: string }) => item.originalUri)).toEqual([first, second]);
      expect(firstPreview.items[firstPreview.index]).toMatchObject({ displayUri: display, originalUri: first });
      await fireEvent.press(view.getByLabelText('关闭图片预览'));
      await fireEvent.press(view.getByLabelText('预览图片：第二张'));
      const secondPreview = JSON.parse(view.getByTestId('message-preview-data').props.children);
      expect(secondPreview.items[secondPreview.index]).toMatchObject({ displayUri: display, originalUri: second });
    }
  );

  it.each(['blur', 'identity', 'unavailable', 'conversation'] as const)(
    'closes private image previews on %s changes',
    async (change) => {
      const tree = (changed: boolean) => (
        <ForumSessionEpochProvider
          sessionEpochs={{ ...initialForumSessionEpochs, nodeseek: changed && change === 'identity' ? 1 : 0 }}
        >
          <NotificationDetailScreen
            contentWidth={360}
            detail={
              changed && change === 'unavailable'
                ? undefined
                : changed && change === 'conversation'
                  ? { ...imageDetail, notification: { ...imageDetail.notification, id: 'next' } }
                  : imageDetail
            }
            routeActive={!(changed && change === 'blur')}
            loading={false}
            onOpenTopic={jest.fn()}
            onRetry={jest.fn()}
          />
        </ForumSessionEpochProvider>
      );
      const view = await render(tree(false));
      await fireEvent.press(view.getByLabelText('预览图片：第一张'));
      expect(view.getByTestId('message-image-preview')).toBeTruthy();
      await view.rerender(tree(true));
      expect(view.queryByTestId('message-image-preview')).toBeNull();
    }
  );

  it('shows a source history limit without inventing a next page', async () => {
    const view = await render(
      <NotificationsScreen
        {...listProps()}
        source="linuxdo"
        historyNotices={{ linuxdo: '仅显示近期私信' }}
        hasMore={false}
      />
    );
    expect(view.getByText('仅显示近期私信')).toBeTruthy();
    expect(view.queryByRole('button', { name: '继续加载消息' })).toBeNull();
    expect(view.queryByTestId('notification-list-end-reached')).toBeNull();
  });

  it('explains independent source pagination without treating a failed site as complete', async () => {
    const onLoadMore = jest.fn();
    const props = {
      ...listProps(),
      pagination: { nodeseek: 'more', linuxdo: 'complete', yaohuo: 'complete' } as const,
      errors: { yaohuo: { kind: 'ordinary', message: '连接中断' } } as const,
      hasMore: true,
      onLoadMore
    };
    const view = await render(<NotificationsScreen {...props} />);
    expect(view.getByText('NodeSeek · 还有更多消息')).toBeTruthy();
    expect(view.getByText('linux.do · 已到当前末尾')).toBeTruthy();
    expect(view.getByText('妖火 · 读取中断，可重试')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '继续加载消息' }));
    expect(onLoadMore).toHaveBeenCalledTimes(1);
    await view.rerender(<NotificationsScreen {...props} hasMore={false} />);
    expect(view.queryByRole('button', { name: '继续加载消息' })).toBeNull();
    expect(view.getByRole('button', { name: '重试 妖火' })).toBeTruthy();
    await view.rerender(
      <NotificationsScreen
        {...props}
        hasMore={false}
        errors={{}}
        pagination={{ nodeseek: 'complete', linuxdo: 'complete', yaohuo: 'complete' }}
      />
    );
    expect(view.queryByText('NodeSeek · 还有更多消息')).toBeNull();
    expect(view.queryByText('linux.do · 已到当前末尾')).toBeNull();
  });

  it('keeps an empty filtered page in place while only its pagination control loads', async () => {
    const props = { ...listProps(), source: 'nodeseek' as const, items: [], unreadOnly: true };
    const view = await render(<NotificationsScreen {...props} loading />);
    expect(view.getByRole('status', { name: '加载中' })).toBeTruthy();
    await view.rerender(<NotificationsScreen {...props} hasMore />);
    expect(view.getByText('当前页没有匹配消息')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '继续加载消息' }));
    expect(props.onLoadMore).toHaveBeenCalledTimes(1);
    await view.rerender(<NotificationsScreen {...props} hasMore fetchingMore />);
    expect(view.getByText('当前页没有匹配消息')).toBeTruthy();
    expect(view.queryByRole('status', { name: '加载中' })).toBeNull();
    expect(view.getByRole('button', { name: '继续加载消息', busy: true })).toBeDisabled();
    await view.rerender(<NotificationsScreen {...props} />);
    expect(view.getByText('暂无未读消息')).toBeTruthy();
    expect(view.queryByRole('button', { name: '继续加载消息' })).toBeNull();
  });

  it('offers the chat directory when linux.do has no chat notifications and renders conversations as such', async () => {
    const onChangeCategory = jest.fn();
    const props = {
      ...listProps(),
      source: 'linuxdo' as const,
      categories: [
        { id: 'all', label: '所有通知' },
        { id: 'chat', label: '聊天通知' },
        { id: 'chat-conversations', label: '聊天室' }
      ],
      onChangeCategory
    };
    const view = await render(<NotificationsScreen {...props} categoryId="chat" items={[]} />);
    await fireEvent.press(view.getByRole('button', { name: '查看聊天室' }));
    expect(onChangeCategory).toHaveBeenCalledWith('chat-conversations');

    const chat: ForumNotification = {
      ...notification,
      id: 'chat-channel:71',
      source: 'linuxdo',
      kind: 'chat',
      actor: { name: 'Bob' },
      title: 'Bob',
      preview: '最近一条消息',
      unread: false,
      target: { type: 'chat-channel', channelType: 'direct', channelId: '71' }
    };
    await view.rerender(<NotificationsScreen {...props} categoryId="chat-conversations" items={[chat]} />);
    expect(view.getByText('最近一条消息')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: 'linux.do，已读，Bob，私聊' }));
    expect(props.onItemPress).toHaveBeenCalledWith(chat);
    expect(view.queryByRole('button', { name: /全部标记为已读/ })).toBeNull();
  });

  it('keeps the list mounted while filters reset its position and manual refresh suppresses pagination', async () => {
    const props = listProps();
    const view = await render(<NotificationsScreen {...props} hasMore />);
    const instance = mockNotificationFlashListInstance;
    mockNotificationScrollToOffset.mockClear();
    await view.rerender(<NotificationsScreen {...props} hasMore refreshing />);
    expect(view.queryByTestId('notification-list-end-reached')).toBeNull();
    expect(mockNotificationScrollToOffset).not.toHaveBeenCalled();
    await view.rerender(<NotificationsScreen {...props} hasMore unreadOnly />);
    expect(mockNotificationFlashListInstance).toBe(instance);
    expect(mockNotificationScrollToOffset).toHaveBeenCalledWith({ offset: 0, animated: false });
    expect(view.getByTestId('notification-list-end-reached')).toBeTruthy();
    for (const filter of [{ source: 'nodeseek' as const }, { source: 'nodeseek' as const, categoryId: 'messages' }]) {
      mockNotificationScrollToOffset.mockClear();
      await view.rerender(<NotificationsScreen {...props} {...filter} hasMore unreadOnly />);
      expect(mockNotificationFlashListInstance).toBe(instance);
      expect(mockNotificationScrollToOffset).toHaveBeenCalledWith({ offset: 0, animated: false });
    }
  });

  it('opens the selected Yaohuo bubble once without scrolling to the end of its conversation', async () => {
    const scrollTo = jest.spyOn(nativeHostMocks.scrollView, 'scrollTo').mockImplementation(() => undefined);
    const scrollToEnd = jest.spyOn(nativeHostMocks.scrollView, 'scrollToEnd').mockImplementation(() => undefined);
    const messages = [
      { id: 'chat:40', author: '我', contentText: '更早的消息', createdAt: null, mine: true },
      { id: 'chat:41', author: '张三', contentText: '点中的消息', createdAt: null, mine: false },
      { id: 'chat:42', author: '张三', contentText: '更晚的消息', createdAt: null, mine: false }
    ];
    const detail = {
      notification: { ...notification, source: 'yaohuo' as const, kind: 'private-message' as const },
      title: '妖火私信',
      messages,
      messageAnchorId: 'chat:41'
    };
    try {
      const view = await render(
        <NotificationDetailScreen
          contentWidth={360}
          detail={detail}
          loading={false}
          onOpenTopic={jest.fn()}
          onRetry={jest.fn()}
        />
      );
      const scroll = view.getByTestId('notification-detail-scroll');
      const anchor = view.getByTestId('notification-message-chat:41');
      await fireEvent(scroll, 'contentSizeChange', 360, 1400);
      await fireEvent(anchor, 'layout', { nativeEvent: { layout: { x: 0, y: 500, width: 360, height: 48 } } });
      await waitFor(() => expect(scrollTo).toHaveBeenCalledWith({ y: 488, animated: false }));
      await fireEvent(anchor, 'layout', { nativeEvent: { layout: { x: 0, y: 530, width: 360, height: 48 } } });
      await fireEvent(scroll, 'contentSizeChange', 360, 1450);
      await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      const verticalScrolls = scrollTo.mock.calls.filter(
        ([position]) => position !== null && typeof position === 'object' && 'y' in position
      );
      expect(verticalScrolls).toEqual([[{ y: 488, animated: false }]]);
      expect(scrollToEnd).not.toHaveBeenCalled();
      expect(view.getAllByText(/(?:更早|点中|更晚)的消息/).map((node) => node.props.children)).toEqual([
        '更早的消息',
        '点中的消息',
        '更晚的消息'
      ]);
    } finally {
      scrollTo.mockRestore();
      scrollToEnd.mockRestore();
    }
  });

  it('lets repeated manual scrolling interrupt pending bottom-follow across new messages and return-to-latest actions', async () => {
    const frames: FrameRequestCallback[] = [];
    const animation = jest.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const flushFrames = async () => {
      const pending = frames.splice(0);
      await act(() => pending.forEach((callback) => callback(0)));
    };
    const scrollToEnd = jest.spyOn(nativeHostMocks.scrollView, 'scrollToEnd').mockImplementation(() => undefined);
    const message = { id: '1', author: '张三', contentText: '历史消息', createdAt: null, mine: false };
    const props = {
      contentWidth: 360,
      loading: false,
      onOpenTopic: jest.fn(),
      onRetry: jest.fn(),
      detail: { notification, title: '会话', messages: [message] }
    };
    try {
      const view = await render(<NotificationDetailScreen {...props} />);
      const scroll = view.getByTestId('notification-detail-scroll');
      const position = {
        nativeEvent: {
          contentOffset: { x: 0, y: 0 },
          contentSize: { width: 360, height: 1200 },
          layoutMeasurement: { width: 360, height: 600 }
        }
      };
      const nearBottom = {
        nativeEvent: { ...position.nativeEvent, contentOffset: { x: 0, y: 520 } }
      };
      await fireEvent.scroll(scroll, position);
      await fireEvent(scroll, 'contentSizeChange', 360, 1200);
      await flushFrames();
      expect(scrollToEnd).toHaveBeenCalledTimes(1);
      expect(scrollToEnd).toHaveBeenLastCalledWith({ animated: false });
      scrollToEnd.mockClear();

      await fireEvent(scroll, 'contentSizeChange', 360, 1200);
      await fireEvent(scroll, 'scrollBeginDrag');
      await fireEvent.scroll(scroll, nearBottom);
      await flushFrames();
      expect(scrollToEnd).not.toHaveBeenCalled();

      await fireEvent(scroll, 'contentSizeChange', 360, 1200);
      await flushFrames();
      expect(scrollToEnd).toHaveBeenCalledTimes(1);
      await fireEvent.scroll(scroll, position);
      await fireEvent(scroll, 'contentSizeChange', 360, 1200);
      await flushFrames();
      expect(scrollToEnd).toHaveBeenCalledTimes(1);

      const returnToLatest = view.getByRole('button', { name: '回到最新消息' }).props.onClick;
      await fireEvent(scroll, 'scroll', {
        nativeEvent: {
          ...position.nativeEvent,
          contentSize: {
            width: 360,
            get height() {
              returnToLatest({ nativeEvent: {} });
              return 1200;
            }
          }
        }
      });
      scrollToEnd.mockClear();
      await fireEvent.scroll(scroll, nearBottom);
      await fireEvent(scroll, 'contentSizeChange', 360, 1200);
      await flushFrames();
      expect(scrollToEnd).not.toHaveBeenCalled();
      expect(view.getByRole('button', { name: '回到最新消息' })).toBeTruthy();
      await fireEvent.press(view.getByRole('button', { name: '回到最新消息' }));
      scrollToEnd.mockClear();
      await fireEvent.scroll(scroll, position);
      await fireEvent(scroll, 'contentSizeChange', 360, 1200);
      await flushFrames();
      expect(scrollToEnd).toHaveBeenCalledTimes(1);
      expect(scrollToEnd).toHaveBeenLastCalledWith({ animated: false });
      scrollToEnd.mockClear();

      await fireEvent.scroll(scroll, position);
      await fireEvent(scroll, 'contentSizeChange', 360, 1200);
      // A real drag takes ownership even if the previous content layout queued a follow frame.
      await fireEvent(scroll, 'scrollBeginDrag');
      await fireEvent.scroll(scroll, position);
      await flushFrames();
      expect(scrollToEnd).not.toHaveBeenCalled();
      await view.rerender(
        <NotificationDetailScreen
          {...props}
          detail={{ ...props.detail, messages: [message, { ...message, id: '2', contentText: '新消息' }] }}
        />
      );
      await fireEvent(view.getByTestId('notification-detail-scroll'), 'contentSizeChange', 360, 1300);
      await flushFrames();
      expect(scrollToEnd).not.toHaveBeenCalled();
      await fireEvent.press(view.getByRole('button', { name: '回到最新消息' }));
      expect(scrollToEnd).toHaveBeenCalledWith({ animated: true });
      expect(view.queryByRole('button', { name: '回到最新消息' })).toBeNull();

      await fireEvent(scroll, 'contentSizeChange', 360, 1400);
      await fireEvent(scroll, 'scrollBeginDrag');
      await fireEvent.scroll(scroll, position);
      await flushFrames();
      expect(scrollToEnd).toHaveBeenCalledTimes(1);
      expect(view.getByRole('button', { name: '回到最新消息' })).toBeTruthy();
      await fireEvent.press(view.getByRole('button', { name: '回到最新消息' }));
      await fireEvent(scroll, 'contentSizeChange', 360, 1500);
      await flushFrames();
      expect(scrollToEnd.mock.calls.map(([options]) => options)).toEqual([
        { animated: true },
        { animated: true },
        { animated: false }
      ]);
      expect(view.getByTestId('notification-detail-scroll')).toBe(scroll);
      expect(view.getByText('新消息')).toBeTruthy();
    } finally {
      animation.mockRestore();
      scrollToEnd.mockRestore();
    }
  });

  it('loads earlier messages explicitly, preserves readable messages on failure and stops following the bottom', async () => {
    const scrollToEnd = jest.spyOn(nativeHostMocks.scrollView, 'scrollToEnd').mockImplementation(() => undefined);
    const onLoadEarlierMessages = jest.fn();
    const onResetMessageHistory = jest.fn();
    const message = { id: '31', author: '张三', contentText: '已看到的消息', createdAt: null, mine: false };
    const props = {
      contentWidth: 360,
      loading: false,
      onOpenTopic: jest.fn(),
      onRetry: jest.fn(),
      onLoadEarlierMessages,
      onResetMessageHistory,
      detail: { notification, title: '会话', messages: [message], messageHistory: { olderCursor: '31' } }
    };
    try {
      const view = await render(<NotificationDetailScreen {...props} />);
      await fireEvent.press(view.getByRole('button', { name: '加载更早消息' }));
      expect(onLoadEarlierMessages).toHaveBeenCalledTimes(1);
      await view.rerender(<NotificationDetailScreen {...props} historyBusy />);
      expect(view.getByRole('button', { name: '加载更早消息' })).toBeDisabled();
      await view.rerender(<NotificationDetailScreen {...props} historyError="网络暂不可用" />);
      expect(view.getByText('已看到的消息')).toBeTruthy();
      expect(view.getByText('网络暂不可用')).toBeTruthy();
      await fireEvent.press(view.getByRole('button', { name: '重新读取会话' }));
      expect(onResetMessageHistory).toHaveBeenCalledTimes(1);
      await fireEvent.press(view.getByRole('button', { name: '加载更早消息' }));
      expect(onLoadEarlierMessages).toHaveBeenCalledTimes(2);
      await view.rerender(
        <NotificationDetailScreen
          {...props}
          detail={{
            ...props.detail,
            messages: [{ ...message, id: '1', contentText: '更早的消息' }, message],
            messageHistory: { olderCursor: null }
          }}
        />
      );
      await fireEvent(view.getByTestId('notification-detail-scroll'), 'contentSizeChange', 360, 1300);
      expect(scrollToEnd).not.toHaveBeenCalled();
      expect(view.getByText('已到最早消息')).toBeTruthy();
      await view.rerender(
        <NotificationDetailScreen
          {...props}
          detail={{ ...props.detail, messageHistory: { olderCursor: null } }}
          historyError="历史游标重复，请重新读取"
        />
      );
      expect(view.queryByText('已到最早消息')).toBeNull();
      expect(view.getByRole('button', { name: '重新读取会话' })).toBeTruthy();
      expect(view.queryByRole('button', { name: '加载更早消息' })).toBeNull();
      expect(view.getByText('已看到的消息')).toBeTruthy();
    } finally {
      scrollToEnd.mockRestore();
    }
  });

  it('distinguishes a failed empty list from an empty inbox and offers unread recovery', async () => {
    const onChangeUnreadOnly = jest.fn();
    const onRetrySource = jest.fn();
    const view = await render(
      <NotificationsScreen
        {...listProps()}
        items={[]}
        errors={{ nodeseek: { kind: 'ordinary', message: '网络中断' } }}
        onRetrySource={onRetrySource}
      />
    );
    expect(view.getByText('网络中断')).toBeTruthy();
    expect(view.queryByText('消息暂未加载成功')).toBeNull();
    expect(view.queryByText('NodeSeek · 读取中断，可重试')).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '重试 NodeSeek' }));
    expect(onRetrySource).toHaveBeenCalledWith('nodeseek');
    expect(view.queryByText('暂无消息')).toBeNull();
    await view.rerender(
      <NotificationsScreen {...listProps()} items={[]} unreadOnly onChangeUnreadOnly={onChangeUnreadOnly} />
    );
    await fireEvent.press(view.getByRole('button', { name: '查看全部消息' }));
    expect(onChangeUnreadOnly).toHaveBeenCalledWith(false);
  });

  it('announces restoring the message list as progress and keeps a storage failure actionable', async () => {
    const props = { ...listProps(), storageReady: false, onRetryInitialization: jest.fn() };
    const view = await render(<NotificationsScreen {...props} />);
    expect(view.getByRole('status', { name: '正在恢复通知' }).props.accessibilityState.busy).toBe(true);
    await view.rerender(<NotificationsScreen {...props} initializationError="本机读取失败" />);
    expect(view.queryByRole('status')).toBeNull();
    expect(view.getByText('本机读取失败')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '重试通知初始化' }));
    expect(props.onRetryInitialization).toHaveBeenCalledTimes(1);
  });

  it('reports the active message page layout while notification storage recovers', async () => {
    const report = jest.fn();
    const navigation = { isFocused: () => true } as React.ComponentProps<typeof NavigationContext.Provider>['value'];
    const screen = await render(
      <NavigationContext.Provider value={navigation}>
        <NavigationRouteContext.Provider value={{ key: 'notifications-current', name: 'notifications' }}>
          <StartupPageLayoutProvider value={report}>
            <NotificationsScreen {...listProps()} storageReady={false} />
          </StartupPageLayoutProvider>
        </NavigationRouteContext.Provider>
      </NavigationContext.Provider>
    );
    await fireEvent(screen.getByRole('status'), 'layout', {
      nativeEvent: { layout: { x: 0, y: 0, width: 360, height: 600 } }
    });
    expect(report).toHaveBeenCalledWith('notifications-current');
  });

  it('keeps account confirmation distinct from login actions', async () => {
    const view = await render(
      <NotificationsScreen {...listProps('nodeseek')} activeSources={[]} items={[]} source="nodeseek" />
    );
    expect(view.getAllByRole('button', { name: '重试账号核对' })).toHaveLength(1);
    expect(view.queryByRole('button', { name: '去登录 NodeSeek' })).toBeNull();
    await view.rerender(
      <NotificationsScreen {...listProps('nodeseek', true)} activeSources={[]} items={[]} source="nodeseek" />
    );
    expect(view.queryByRole('button', { name: '去登录 NodeSeek' })).toBeNull();
  });

  it('retains a loaded conversation and exposes refresh failure and the saved draft', async () => {
    const onRetry = jest.fn();
    const onOpenReply = jest.fn();
    const view = await render(
      <NotificationDetailScreen
        contentWidth={360}
        detail={{
          notification,
          title: '会话',
          messages: [{ id: 'm1', author: '张三', contentText: '已有消息', createdAt: null, mine: false }],
          reply: { format: 'plain-text' }
        }}
        loading={false}
        error="会话刷新失败"
        replyContent="还没写完的回复"
        onOpenReply={onOpenReply}
        onOpenTopic={jest.fn()}
        onRetry={onRetry}
      />
    );
    expect(view.getByText('已有消息')).toBeTruthy();
    expect(view.getByText('会话刷新失败')).toBeTruthy();
    expect(
      within(view.getByTestId('notification-detail-scroll')).queryByRole('button', { name: '重试读取消息' })
    ).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '重试读取消息' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(view.getByText('草稿')).toBeTruthy();
    expect(view.getByText('还没写完的回复')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '继续编辑私信草稿' }));
    expect(onOpenReply).toHaveBeenCalledTimes(1);
  });

  it.each([
    { uploading: true, status: '上传中' },
    { uploading: false, status: '发送中' }
  ])('shows $status in the collapsed private reply launcher', async ({ uploading, status }) => {
    const view = await render(
      <NotificationDetailScreen
        contentWidth={360}
        detail={{
          notification,
          title: '会话',
          messages: [],
          reply: { format: 'plain-text' }
        }}
        loading={false}
        replyBusy
        replyUploading={uploading}
        replyContent="还没写完的回复"
        onOpenTopic={jest.fn()}
        onRetry={jest.fn()}
      />
    );
    expect(view.getByText(status)).toBeTruthy();
  });

  it('reuses visible items across loading changes and equivalent source membership', async () => {
    const props = listProps();
    const view = await render(<NotificationsScreen {...props} />);
    const visible = mockNotificationFlashListData;
    await view.rerender(
      <NotificationsScreen {...props} refreshing activeSources={['yaohuo', 'linuxdo', 'nodeseek']} />
    );
    expect(mockNotificationFlashListData).toBe(visible);
    await view.rerender(<NotificationsScreen {...props} activeSources={['linuxdo']} />);
    expect(mockNotificationFlashListData).toEqual([]);
  });
  it('invalidates the mounted message list when reader appearance changes', async () => {
    const darkSettings = resolveReaderStyleSettings<ReaderSettings>({
      ...createEmptyReaderData().settings,
      theme: 'dark'
    });
    const lightSettings = { ...darkSettings, theme: 'light' as const };
    const themedScreen = (settings: typeof darkSettings) => (
      <ReaderStyleProvider value={{ settings, theme: createTheme(settings) }}>
        <NotificationsScreen {...listProps()} />
      </ReaderStyleProvider>
    );
    const view = await render(themedScreen(darkSettings));

    expect(mockNotificationFlashListExtraData).toBe(darkSettings);
    await view.rerender(themedScreen(lightSettings));
    expect(mockNotificationFlashListExtraData).toBe(lightSettings);
  });

  it('uses the enabled content-source order for tabs and hides disabled-source rows and errors', async () => {
    const view = await render(
      <NotificationsScreen
        {...listProps()}
        activeSources={['linuxdo', 'nodeseek']}
        enabledSources={['linuxdo', 'nodeseek']}
        errors={{
          linuxdo: { kind: 'ordinary', message: '暂不可用' },
          yaohuo: { kind: 'ordinary', message: '不应展示' }
        }}
      />
    );

    const sourceTabs = view
      .getAllByRole('button')
      .map((element) => element.props.testID as string | undefined)
      .filter((testID): testID is string => Boolean(testID?.startsWith('notification-source-')));
    expect(sourceTabs).toEqual([
      'notification-source-all',
      'notification-source-linuxdo',
      'notification-source-nodeseek'
    ]);
    expect(view.getByText('暂不可用')).toBeTruthy();
    expect(view.queryByText('妖火：不应展示')).toBeNull();
    expect(view.queryByTestId('notification-source-yaohuo')).toBeNull();
  });

  it('shows content-source management guidance and no cached rows when every source is disabled', async () => {
    const view = await render(
      <NotificationsScreen {...listProps()} activeSources={[]} enabledSources={[]} errors={{}} source="all" />
    );

    expect(view.getByText('尚未启用内容源')).toBeTruthy();
    expect(view.getByTestId('notification-source-all')).toBeTruthy();
    expect(view.queryByTestId('notification-source-nodeseek')).toBeNull();
    expect(view.queryByLabelText('NodeSeek，未读，张三，回复了你，一个主题')).toBeNull();
  });

  it('groups signed-out sites with their login actions and omits unusable list controls', async () => {
    const props = listProps();
    const view = await render(<NotificationsScreen {...props} items={[]} activeSources={[]} />);
    expect(view.getByRole('header', { name: '登录后查看消息' })).toBeTruthy();
    expect(view.queryByLabelText('只看未读')).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '去登录 NodeSeek' }));
    expect(props.onLoginSource).toHaveBeenCalledWith('nodeseek');
    await view.rerender(
      <NotificationsScreen
        {...props}
        items={[]}
        source="nodeseek"
        errors={{ nodeseek: { kind: 'ordinary', message: '连接超时' } }}
      />
    );
    expect(view.getByRole('header', { name: '消息加载失败' })).toBeTruthy();
    expect(view.queryByText('暂无消息')).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '重试 NodeSeek' }));
    expect(props.onRetrySource).toHaveBeenCalledWith('nodeseek');
  });

  it('renders one compact retry action for each failed source', async () => {
    const onItemPress = jest.fn();
    const onRetrySource = jest.fn();
    const view = await render(
      <NotificationsScreen
        {...listProps()}
        errors={{
          linuxdo: { kind: 'ordinary', message: '暂不可用' },
          yaohuo: { kind: 'ordinary', message: '读取失败' }
        }}
        onItemPress={onItemPress}
        onRetrySource={onRetrySource}
      />
    );

    await fireEvent.press(view.getByLabelText('NodeSeek，未读，张三，回复了你，一个主题'));
    expect(onItemPress).toHaveBeenCalledWith(notification);
    expect(view.getByText('暂不可用')).toBeTruthy();
    expect(view.getByText('读取失败')).toBeTruthy();
    expect(view.getByTestId('notification-outcome-partial-all')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '重试 linux.do' }));
    expect(onRetrySource).toHaveBeenCalledWith('linuxdo');
    expect(view.queryByText('重试暂不可用的站点')).toBeNull();
  });

  it('keeps retry reachable without scrolling back after single-site pagination fails', async () => {
    const props = { ...listProps(), source: 'nodeseek' as const };
    const view = await render(<NotificationsScreen {...props} hasMore fetchingMore />);
    await view.rerender(
      <NotificationsScreen {...props} errors={{ nodeseek: { kind: 'ordinary', message: '读取下一页失败' } }} />
    );

    const list = within(view.getByTestId('notification-outcome-partial-nodeseek'));
    expect(list.getByLabelText('NodeSeek，未读，张三，回复了你，一个主题')).toBeTruthy();
    expect(list.queryByRole('button', { name: '重试 NodeSeek' })).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '重试 NodeSeek' }));
    expect(props.onRetrySource).toHaveBeenCalledWith('nodeseek');
  });

  it('shows mark-all only where the source protocol supports it', async () => {
    const categories = [{ id: 'inbox', label: '全部' }];
    const view = await render(
      <NotificationsScreen {...listProps()} categories={categories} categoryId="inbox" source="nodeseek" />
    );
    expect(view.getByLabelText('将 NodeSeek 全部标记为已读')).toBeTruthy();

    await view.rerender(
      <NotificationsScreen {...listProps()} categories={categories} categoryId="inbox" source="yaohuo" />
    );
    expect(view.queryByText('全部已读')).toBeNull();
    expect(view.queryByTestId('notification-mark-all')).toBeNull();
  });

  it('keeps the category strip in place while a selected source loads its categories', async () => {
    const props = listProps();
    const view = await render(<NotificationsScreen {...props} source="nodeseek" categories={[]} loading />);
    const strip = view.getByTestId('notification-category-strip');
    const categories = [{ id: 'all', label: '所有通知' }];
    await view.rerender(<NotificationsScreen {...props} source="nodeseek" categories={categories} categoryId="all" />);
    expect(view.getByTestId('notification-category-strip')).toBe(strip);
    expect(view.getByTestId('notification-category-all')).toBeTruthy();
    await view.rerender(<NotificationsScreen {...props} source="linuxdo" categories={[]} loading />);
    expect(view.getByTestId('notification-category-strip')).toBe(strip);
    expect(view.queryByTestId('notification-category-all')).toBeNull();
    await view.rerender(<NotificationsScreen {...props} source="all" />);
    expect(view.queryByTestId('notification-category-strip')).toBeNull();
  });

  it('renders adapter-owned categories only for a selected source', async () => {
    const onChangeCategory = jest.fn();
    const categories = [
      { id: 'all', label: '全部' },
      { id: 'mentions', label: '@我' },
      { id: 'replies', label: '回复主题' },
      { id: 'messages', label: '私信' }
    ];
    const view = await render(
      <NotificationsScreen
        {...listProps()}
        categories={categories}
        categoryId="all"
        source="nodeseek"
        onChangeCategory={onChangeCategory}
      />
    );

    expect(view.getByTestId('notification-category-mentions')).toBeTruthy();
    expect(view.getByText('私信')).toBeTruthy();
    await fireEvent.press(view.getByTestId('notification-category-messages'));
    expect(onChangeCategory).toHaveBeenCalledWith('messages');

    await view.rerender(
      <NotificationsScreen
        {...listProps()}
        categories={categories}
        categoryId="messages"
        source="nodeseek"
        onChangeCategory={onChangeCategory}
      />
    );
    expect(view.queryByText('全部已读')).toBeNull();

    await view.rerender(
      <NotificationsScreen
        {...listProps()}
        categories={categories}
        categoryId="all"
        source="all"
        onChangeCategory={onChangeCategory}
      />
    );
    expect(view.queryByTestId('notification-category-mentions')).toBeNull();
  });

  it('forwards source, unread, refresh, and pagination interactions', async () => {
    const onChangeSource = jest.fn();
    const onChangeUnreadOnly = jest.fn();
    const onLoadMore = jest.fn();
    const onRefresh = jest.fn();
    const view = await render(
      <NotificationsScreen
        {...listProps()}
        hasMore
        onChangeSource={onChangeSource}
        onChangeUnreadOnly={onChangeUnreadOnly}
        onLoadMore={onLoadMore}
        onRefresh={onRefresh}
      />
    );

    expect(mockNotificationNestedScrollEnabled).toBe(false);
    await fireEvent.press(view.getByTestId('notification-source-linuxdo'));
    expect(onChangeSource).toHaveBeenCalledWith('linuxdo');
    await fireEvent(view.getByLabelText('只看未读'), 'valueChange', true);
    expect(onChangeUnreadOnly).toHaveBeenCalledWith(true);
    await fireEvent.press(view.getByTestId('notification-list-refresh'));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    await fireEvent.press(view.getByTestId('notification-list-end-reached'));
    expect(onLoadMore).toHaveBeenCalledTimes(1);

    await view.rerender(<NotificationsScreen {...listProps()} hasMore={false} onLoadMore={onLoadMore} />);
    expect(view.queryByTestId('notification-list-end-reached')).toBeNull();
  });

  it('keeps unavailable-source status out of an otherwise useful overview', async () => {
    const props = listProps();
    const view = await render(<NotificationsScreen {...props} activeSources={['nodeseek']} />);

    const message = view.getByLabelText('NodeSeek，未读，张三，回复了你，一个主题');
    expect(message).toBeVisible();
    await fireEvent.press(message);
    expect(props.onItemPress.mock.calls).toEqual([[notification]]);
    expect(view.queryByText(/暂停：/)).toBeNull();
  });

  it('shows a signed-in source as confirming while its identity is pending', async () => {
    const view = await render(
      <NotificationsScreen {...listProps('linuxdo', true)} activeSources={[]} items={[]} source="linuxdo" />
    );

    expect(view.getByText('账号确认中')).toBeTruthy();
    expect(view.getByText('正在确认linux.do账号身份；完成后会自动加载消息。')).toBeTruthy();
    expect(view.queryByText(/请先登录/)).toBeNull();
    expect(view.queryByLabelText('重试账号核对')).toBeNull();
  });

  it('presents a terminal unknown message source as retryable instead of logged out', async () => {
    const onRetryAccountStatus = jest.fn();
    const view = await render(
      <NotificationsScreen
        {...listProps('yaohuo')}
        activeSources={[]}
        items={[]}
        source="yaohuo"
        onRetryAccountStatus={onRetryAccountStatus}
      />
    );

    expect(view.getByText('账号状态暂不可确认')).toBeTruthy();
    expect(view.getByText('本次账号核对失败；消息请求已暂停，可在账号中心重试核对。')).toBeTruthy();
    expect(view.queryByText('请先登录 妖火，并确认账号身份。')).toBeNull();
    await fireEvent.press(view.getByLabelText('重试账号核对'));
    expect(onRetryAccountStatus).toHaveBeenCalledTimes(1);
  });

  it('never renders cached private rows for a pending source', async () => {
    const view = await render(
      <NotificationsScreen {...listProps('nodeseek', true)} activeSources={[]} source="nodeseek" />
    );

    expect(view.getByText('账号确认中')).toBeTruthy();
    expect(view.queryByLabelText('NodeSeek，未读，张三，回复了你，一个主题')).toBeNull();
  });

  it('keeps the full-topic escape hatch when notification detail fails', async () => {
    const onOpenTopic = jest.fn();
    const onRetry = jest.fn();
    const view = await render(
      <NotificationDetailScreen
        canOpenTopic
        contentWidth={360}
        error="帖子内容未找到"
        loading={false}
        onOpenTopic={onOpenTopic}
        onRetry={onRetry}
      />
    );

    expect(view.getByText('帖子内容未找到')).toBeTruthy();
    await fireEvent.press(view.getByText('查看完整主题'), { nativeEvent: { pageX: 120, pageY: 300 } });
    expect(onOpenTopic).toHaveBeenCalledWith();
    expect(onOpenTopic).toHaveBeenCalledTimes(1);
    expect(view.getByText('重试')).toBeTruthy();
  });

  it('renders detail content and keeps read failure visible without blocking the topic', async () => {
    const onOpenTopic = jest.fn();
    const view = await render(
      <NotificationDetailScreen
        canOpenTopic
        contentWidth={360}
        detail={{ notification, title: '消息详情', contentText: '这里是完整正文' }}
        loading={false}
        markMessage="原站未确认已读，请稍后重试"
        onOpenTopic={onOpenTopic}
        onRetry={jest.fn()}
      />
    );

    expect(view.getByText('这里是完整正文')).toBeTruthy();
    expect(view.getByText('原站未确认已读，请稍后重试')).toBeTruthy();
    await fireEvent.press(view.getByText('前往主题回复'));
    expect(onOpenTopic).toHaveBeenCalledTimes(1);
  });

  it('gives rich notification links the app accent affordance', async () => {
    const view = await render(
      <NotificationDetailScreen
        contentWidth={360}
        detail={{
          notification: { ...notification, kind: 'system' },
          title: '消息详情',
          contentHtml: '<p>正文 <a href="https://example.com/topic">查看链接</a></p>'
        }}
        loading={false}
        onOpenTopic={jest.fn()}
        onRetry={jest.fn()}
      />
    );

    expect(StyleSheet.flatten(view.getByText('查看链接').props.style).color).toBe(
      createTheme(createEmptyReaderData().settings).primary
    );
  });

  it('keeps a Topic audio fallback link in notification detail without adding player controls', async () => {
    const onOpenExternalUrl = jest.fn();
    const view = await render(
      <NotificationDetailScreen
        contentWidth={360}
        detail={{
          notification: { ...notification, kind: 'system' },
          title: '消息详情',
          contentHtml:
            '<forum-audio src="https://media.example/topic.mp3"><a href="https://media.example/topic.mp3">打开音频</a></forum-audio>'
        }}
        loading={false}
        onOpenExternalUrl={onOpenExternalUrl}
        onOpenTopic={jest.fn()}
        onRetry={jest.fn()}
      />
    );

    expect(view.queryByLabelText('播放音频')).toBeNull();
    await fireEvent.press(view.getByRole('link', { name: '打开音频' }));
    expect(onOpenExternalUrl).toHaveBeenCalledWith('https://media.example/topic.mp3');
  });

  it('keeps Yaohuo topic links in-app and preserves the full-reply page', async () => {
    const onOpenExternalUrl = jest.fn();
    const onOpenTopic = jest.fn();
    const view = await render(
      <NotificationDetailScreen
        contentWidth={360}
        detail={{
          notification: {
            ...notification,
            source: 'yaohuo',
            kind: 'private-message',
            target: {
              type: 'message-detail',
              messageId: '41',
              url: 'https://www.yaohuo.me/bbs/messagelist_view.aspx?id=41'
            }
          },
          title: '妖火私信',
          contentHtml:
            '<a href="https://www.yaohuo.me/bbs-321.html">查看主题帖</a> | <a href="https://www.yaohuo.me/bbs/book_re.aspx?classid=177&amp;id=321&amp;tofloor=90&amp;fromuserid=1000">查看完整回复</a>'
        }}
        loading={false}
        onOpenExternalUrl={onOpenExternalUrl}
        onOpenTopic={onOpenTopic}
        onRetry={jest.fn()}
      />
    );

    await fireEvent.press(view.getByRole('link', { name: '查看主题帖' }));
    await fireEvent.press(view.getByRole('link', { name: '查看完整回复' }));

    expect(onOpenExternalUrl).not.toHaveBeenCalled();
    expect(onOpenTopic).toHaveBeenNthCalledWith(1, expect.objectContaining({ id: '321', source: 'yaohuo' }));
    expect(onOpenTopic).toHaveBeenNthCalledWith(2, expect.objectContaining({ id: '321', source: 'yaohuo' }), {
      kind: 'reply',
      target: { floor: 90 }
    });
  });

  it('distinguishes topic replies from notifications that are read-only at the source', async () => {
    const view = await render(
      <NotificationDetailScreen
        canOpenTopic
        contentWidth={360}
        detail={{ notification: { ...notification, kind: 'mention' }, title: '消息详情', contentText: '正文' }}
        loading={false}
        onOpenTopic={jest.fn()}
        onRetry={jest.fn()}
      />
    );

    expect(view.getByText('前往主题回复')).toBeTruthy();
    await view.rerender(
      <NotificationDetailScreen
        contentWidth={360}
        detail={{
          notification: {
            ...notification,
            kind: 'system',
            target: { type: 'information' }
          },
          title: '系统消息',
          contentText: '正文'
        }}
        loading={false}
        onOpenTopic={jest.fn()}
        onRetry={jest.fn()}
      />
    );
    expect(view.getByText('系统通知由原站提供为只读。')).toBeTruthy();
  });

  it('keeps fixed detail actions above the bottom safe area', async () => {
    mockSafeAreaBottom = 24;
    const view = await render(
      <NotificationDetailScreen
        contentWidth={360}
        detail={{
          notification: { ...notification, kind: 'private-message' },
          title: '与 Bob 的私信',
          messages: [],
          reply: { format: 'markdown' }
        }}
        loading={false}
        onOpenTopic={jest.fn()}
        onRetry={jest.fn()}
      />
    );

    expect(StyleSheet.flatten(view.getByTestId('notification-reply-dock').props.style).paddingBottom).toBe(33);
    await view.rerender(
      <NotificationDetailScreen
        canOpenTopic
        contentWidth={360}
        detail={{ notification, title: '消息详情', contentText: '正文' }}
        loading={false}
        onOpenTopic={jest.fn()}
        onRetry={jest.fn()}
      />
    );
    expect(StyleSheet.flatten(view.getByTestId('notification-topic-action-dock').props.style).paddingBottom).toBe(33);
    mockSafeAreaBottom = 0;
  });

  it('keeps the fixed message editor flexible with its fullscreen and submit actions accessible', async () => {
    mockSafeAreaBottom = 24;
    mockSafeAreaTop = 24;
    const view = await render(
      <NotificationDetailScreen
        contentWidth={360}
        detail={{
          notification: { ...notification, kind: 'private-message' },
          title: '与 Bob 的私信',
          messages: [],
          reply: { format: 'markdown' }
        }}
        loading={false}
        replyBusy={false}
        replyContent=""
        replyVisible
        onOpenTopic={jest.fn()}
        onOpenReply={jest.fn()}
        onReplyClose={jest.fn()}
        onReplyContentChange={jest.fn()}
        onRetry={jest.fn()}
        onSubmitReply={jest.fn()}
      />
    );

    expect(view.getByTestId('composer-bottom-sheet')).toHaveProp('pointerEvents', 'auto');
    expect(StyleSheet.flatten(view.getByTestId('composer-bottom-sheet-content').props.style).flex).toBe(1);
    expect(view.getByLabelText('全屏')).toBeTruthy();
    expect(view.getByLabelText('发送回复')).toBeTruthy();
    mockSafeAreaBottom = 0;
    mockSafeAreaTop = 0;
  });

  it.each(['linuxdo', 'nodeseek'] as const)(
    'does not show sending during a %s private reply upload',
    async (source) => {
      const view = await render(
        <NotificationDetailScreen
          contentWidth={360}
          detail={{
            notification: { ...notification, source, kind: 'private-message' },
            title: '与 Bob 的私信',
            messages: [],
            reply: { format: 'markdown' }
          }}
          loading={false}
          replyBusy
          replyUploading
          replyContent="待发送的私信"
          replyVisible
          onOpenTopic={jest.fn()}
          onRetry={jest.fn()}
        />
      );
      const send = view.getByLabelText('发送回复');
      expect(send).toBeDisabled();
      expect(send.props.accessibilityState.busy).toBe(false);
      expect(view.getByText('发送回复')).toBeTruthy();
    }
  );

  it('accepts chat reply text in a native editor and submits the current draft', async () => {
    const onReplyContentChange = jest.fn();
    const onSubmitReply = jest.fn();
    const detail: NotificationDetail = {
      notification: {
        ...notification,
        source: 'linuxdo',
        id: 'chat-channel:71',
        kind: 'chat',
        target: { type: 'chat-channel', channelType: 'direct', channelId: '71' }
      },
      title: 'Bob',
      messages: [],
      reply: { format: 'plain-text' }
    };
    const props = {
      contentWidth: 360,
      detail,
      loading: false,
      replyVisible: true,
      onOpenTopic: jest.fn(),
      onRetry: jest.fn(),
      onReplyContentChange,
      onSubmitReply
    };
    const view = await render(<NotificationDetailScreen {...props} replyContent="" />);
    expect(view.getByLabelText('发送回复')).toBeDisabled();
    await fireEvent.changeText(view.getByLabelText('聊天回复内容'), '收到 🙂');
    expect(onReplyContentChange).toHaveBeenCalledWith('收到 🙂');
    await view.rerender(<NotificationDetailScreen {...props} replyContent="收到 🙂" />);
    await fireEvent.press(view.getByLabelText('发送回复'));
    expect(onSubmitReply).toHaveBeenCalledTimes(1);
  });

  it('keeps a chat draft read-only while the conversation is being checked', async () => {
    const pendingReplyTarget = {
      id: 'chat-channel:71',
      source: 'linuxdo',
      format: 'plain-text',
      disabledReason: '正在核对当前聊天'
    } as const;
    const props = {
      contentWidth: 360,
      replyContent: '原有草稿',
      replyVisible: true,
      onOpenExternalUrl: jest.fn(),
      onOpenTopic: jest.fn(),
      onRetry: jest.fn(),
      onReplyContentChange: jest.fn(),
      onSubmitReply: jest.fn()
    };
    const view = await render(
      <NotificationDetailScreen
        {...props}
        loading
        pendingReplyTarget={pendingReplyTarget}
        replyError="上次发送失败"
        replyStatus="正在确认发送权限"
        replySessionEpoch={1}
      />
    );
    const input = view.getByLabelText('聊天回复内容');
    expect(input).toHaveProp('editable', false);
    expect(input).toHaveDisplayValue('原有草稿');
    const editor = within(view.getByTestId('composer-bottom-sheet-content'));
    expect(editor.getByText('正在核对当前聊天')).toHaveProp('accessibilityLiveRegion', 'polite');
    expect(editor.getByText('上次发送失败')).toHaveProp('accessibilityLiveRegion', 'polite');
    expect(editor.getByText('正在确认发送权限')).toHaveProp('accessibilityLiveRegion', 'polite');
    const submit = view.getByLabelText('发送回复');
    expect(submit).toBeDisabled();
    await fireEvent.changeText(input, '禁止修改');
    await fireEvent.press(submit);
    expect(props.onReplyContentChange).not.toHaveBeenCalled();
    expect(props.onSubmitReply).not.toHaveBeenCalled();

    await view.rerender(
      <NotificationDetailScreen
        {...props}
        loading={false}
        detail={{
          notification: {
            ...notification,
            source: 'linuxdo',
            id: pendingReplyTarget.id,
            kind: 'chat',
            target: { type: 'chat-channel', channelId: '71' }
          },
          title: 'Bob',
          messages: [],
          reply: { format: 'plain-text' }
        }}
        replySessionEpoch={2}
      />
    );
    expect(view.getByLabelText('聊天回复内容')).toHaveProp('editable', true);
    expect(view.getByLabelText('聊天回复内容')).toHaveDisplayValue('原有草稿');
    await fireEvent.press(view.getByLabelText('发送回复'));
    expect(props.onSubmitReply).toHaveBeenCalledTimes(1);
  });

  it.each([
    { author: 'Alice', label: 'Alice，归属未知', showAttribution: true },
    { author: '发送者未知', label: '发送者未知', showAttribution: false }
  ])('shows neutral chat attribution for $author', async ({ author, label, showAttribution }) => {
    const view = await render(
      <NotificationDetailScreen
        contentWidth={360}
        detail={{
          notification: {
            ...notification,
            source: 'linuxdo',
            kind: 'chat',
            target: { type: 'chat-channel', channelId: '71' }
          },
          title: '聊天室',
          messages: [
            { id: 'other', author: 'Bob', contentText: '对方正文', createdAt: null, mine: false },
            { id: 'unknown', author, contentText: '归属未知的正文', createdAt: null },
            { id: 'own', author: '我', contentText: '本人正文', createdAt: null, mine: true }
          ]
        }}
        loading={false}
        onOpenTopic={jest.fn()}
        onRetry={jest.fn()}
      />
    );
    const unknown = view.getByTestId('notification-message-unknown');
    const other = view.getByTestId('notification-message-other');
    const own = view.getByTestId('notification-message-own');
    const corners = (body: string) => {
      const style = StyleSheet.flatten(view.getByText(body).parent?.props.style);
      return [style.borderBottomLeftRadius ?? style.borderRadius, style.borderBottomRightRadius ?? style.borderRadius];
    };

    expect(unknown).toHaveStyle({ alignItems: 'center' });
    expect(other).toHaveStyle({ alignItems: 'flex-start' });
    expect(own).toHaveStyle({ alignItems: 'flex-end' });
    const [left, right] = corners('归属未知的正文');
    expect(left).toBeGreaterThan(4);
    expect(right).toBe(left);
    expect(corners('对方正文')).toEqual([4, right]);
    expect(corners('本人正文')).toEqual([left, 4]);
    expect(within(unknown).getByText(author)).toBeVisible();
    expect(within(unknown).queryAllByText('归属未知')).toHaveLength(showAttribution ? 1 : 0);
    expect(within(unknown).getByLabelText(label)).toBeVisible();
    expect(within(other).queryByLabelText(/归属未知|发送者未知/)).toBeNull();
    expect(within(own).queryByLabelText(/归属未知|发送者未知/)).toBeNull();
  });

  it('renders ordered conversation bubbles and the site-format reply composer', async () => {
    const scrollToEnd = jest.spyOn(nativeHostMocks.scrollView, 'scrollToEnd').mockImplementation(() => undefined);
    const onOpenReply = jest.fn();
    const onReplyContentChange = jest.fn();
    const onReplyClose = jest.fn();
    const onReplySnapshot = jest.fn();
    const onSubmitReply = jest.fn();
    const detail = {
      notification: { ...notification, kind: 'private-message' as const },
      title: '与 Bob 的私信',
      messages: [
        {
          id: '1',
          author: 'Bob',
          contentHtml: '<p>第一条</p>',
          createdAt: '2026-08-03T10:00:00Z',
          mine: false
        },
        {
          id: '2',
          author: 'Alice',
          contentText: '第二条',
          createdAt: '2026-08-03T10:01:00Z',
          mine: true
        }
      ],
      reply: { format: 'markdown' as const },
      historyNotice: '原站仅提供最近 20 条聊天记录。'
    };
    const props = {
      canOpenTopic: false,
      contentWidth: 360,
      detail,
      loading: false,
      onOpenTopic: jest.fn(),
      onRetry: jest.fn(),
      onOpenReply,
      onReplyClose,
      onReplyContentChange,
      onReplySnapshot,
      onSubmitReply,
      onUploadReplyImage: jest.fn(),
      replyBusy: false,
      replyContent: '保留草稿',
      replyVisible: false
    };
    const view = await render(<NotificationDetailScreen {...props} />);

    expect(view.getByText('Bob')).toBeTruthy();
    expect(view.getByText('第一条')).toBeTruthy();
    expect(view.getByText('Alice')).toBeTruthy();
    expect(view.getByText('第二条')).toBeTruthy();
    expect(view.getAllByText(/第[一二]条/).map((node) => node.props.children)).toEqual(['第一条', '第二条']);
    expect(StyleSheet.flatten(view.getByTestId('notification-message-1').props.style).alignItems).toBe('flex-start');
    expect(StyleSheet.flatten(view.getByTestId('notification-message-2').props.style).alignItems).toBe('flex-end');
    expect(view.getByTestId('notification-detail-scroll').props.maintainVisibleContentPosition).toEqual({
      minIndexForVisible: 2
    });
    expect(view.getByText(formatDateTime('2026-08-03T10:00:00Z'))).toBeTruthy();
    expect(view.getByText(formatDateTime('2026-08-03T10:01:00Z'))).toBeTruthy();
    await fireEvent(view.getByTestId('notification-detail-scroll'), 'contentSizeChange', 360, 640);
    await waitFor(() => expect(scrollToEnd).toHaveBeenCalledWith({ animated: false }));
    expect(view.getByText('原站仅提供最近 20 条聊天记录。')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('继续编辑私信草稿'));
    expect(onOpenReply).toHaveBeenCalledTimes(1);
    expect(view.getByText('草稿')).toBeTruthy();

    await view.rerender(<NotificationDetailScreen {...props} replyVisible />);
    const webView = view.getByTestId('structured-composer-webview');
    expect(view.queryByPlaceholderText('输入回复内容')).toBeNull();
    await fireEvent(webView, 'loadEnd');
    await waitFor(() =>
      expect(
        webView.props.postMessageMock.mock.calls
          .map(([message]: [string]) => JSON.parse(message))
          .some(
            (message: { type: string; payload?: { markdown?: string } }) =>
              message.type === 'INIT' && message.payload?.markdown === '保留草稿'
          )
      ).toBe(true)
    );
    await fireEvent(webView, 'message', {
      nativeEvent: { data: JSON.stringify({ type: 'READY', payload: { revision: 0 } }) }
    });
    await fireEvent(webView, 'message', {
      nativeEvent: {
        data: JSON.stringify({
          type: 'STATE_CHANGED',
          payload: { revision: 0, mode: 'rich', isEmpty: false, canUndo: false, canRedo: false }
        })
      }
    });
    await view.rerender(<NotificationDetailScreen {...props} replyBusy replyVisible />);
    expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(true);
    await view.rerender(<NotificationDetailScreen {...props} replyVisible />);
    await fireEvent(webView, 'message', {
      nativeEvent: {
        data: JSON.stringify({
          type: 'SNAPSHOT',
          payload: {
            snapshot: {
              revision: 1,
              markdown: '新草稿',
              mode: 'rich',
              isEmpty: false,
              validationIssues: [],
              pendingNodeSeekPolls: []
            }
          }
        })
      }
    });
    expect(onReplyContentChange).toHaveBeenCalledWith('新草稿');
    await fireEvent.press(view.getByLabelText('发送回复'));
    const request = [...webView.props.postMessageMock.mock.calls]
      .map(([message]: [string]) => JSON.parse(message))
      .findLast((message) => message.type === 'REQUEST_SNAPSHOT');
    await fireEvent(webView, 'message', {
      nativeEvent: {
        data: JSON.stringify({
          type: 'SNAPSHOT',
          payload: {
            requestId: request.payload.requestId,
            snapshot: {
              revision: 1,
              markdown: '新草稿',
              mode: 'rich',
              isEmpty: false,
              validationIssues: [],
              pendingNodeSeekPolls: []
            }
          }
        })
      }
    });
    await waitFor(() => expect(onSubmitReply).toHaveBeenCalledTimes(1));

    onReplyClose.mockClear();
    onReplySnapshot.mockClear();
    await fireEvent.press(view.getByLabelText('取消'));
    const closeRequest = [...webView.props.postMessageMock.mock.calls]
      .map(([message]: [string]) => JSON.parse(message))
      .findLast((message) => message.type === 'REQUEST_SNAPSHOT');
    await fireEvent(webView, 'message', {
      nativeEvent: {
        data: JSON.stringify({
          type: 'SNAPSHOT',
          payload: {
            requestId: closeRequest.payload.requestId,
            snapshot: {
              revision: 1,
              markdown: '关闭前草稿',
              mode: 'rich',
              isEmpty: false,
              validationIssues: [],
              pendingNodeSeekPolls: []
            }
          }
        })
      }
    });
    await waitFor(() => expect(onReplyClose).toHaveBeenCalledTimes(1));
    expect(onReplySnapshot).toHaveBeenCalledTimes(1);

    await view.unmount();
    const linuxDoView = await render(
      <NotificationDetailScreen
        {...props}
        detail={{ ...detail, notification: { ...detail.notification, source: 'linuxdo' } }}
        discourseEmojiUrls={{ party_parrot: 'https://example.com/party.png' }}
        replyVisible
      />
    );
    const linuxDoWebView = linuxDoView.getByTestId('structured-composer-webview');
    await fireEvent(linuxDoWebView, 'loadEnd');
    await waitFor(() =>
      expect(
        linuxDoWebView.props.postMessageMock.mock.calls
          .map(([message]: [string]) => JSON.parse(message))
          .find((message: { type: string }) => message.type === 'INIT')?.payload.discourseEmoji
      ).toEqual([{ name: 'party_parrot', url: 'https://example.com/party.png' }])
    );

    await linuxDoView.unmount();
    const yaohuoView = await render(
      <NotificationDetailScreen
        {...props}
        detail={{
          ...detail,
          notification: { ...detail.notification, source: 'yaohuo' },
          reply: { format: 'plain-text' }
        }}
        replyVisible
      />
    );
    expect(yaohuoView.getByLabelText('私信回复内容')).toBeTruthy();
    expect(yaohuoView.queryByLabelText('表情')).toBeNull();
    expect(yaohuoView.getByLabelText('图片')).toBeTruthy();
    scrollToEnd.mockRestore();
  });

  it.each(['snapshot', 'error', 'unmount', 'reopen', 'retry', 'confirmed-draft', 'edited-after-failure'] as const)(
    'limits a pending message close to its still mounted opening: %s',
    async (outcome) => {
      const onReplyClose = jest.fn();
      const backAfterClose = jest.fn();
      const closeRequest = React.createRef<() => void>();
      const onReplySnapshot = jest.fn();
      const detail = {
        notification: { ...notification, kind: 'private-message' as const },
        title: '与 Bob 的私信',
        messages: [],
        reply: { format: 'markdown' as const }
      };
      const screen = (visible: boolean) => (
        <NotificationDetailScreen
          contentWidth={360}
          detail={detail}
          loading={false}
          replyContent="保留私信草稿"
          replyVisible={visible}
          routeActive
          onOpenTopic={jest.fn()}
          onReplyClose={onReplyClose}
          replyCloseRequestRef={closeRequest}
          onBackAfterReplyClose={backAfterClose}
          onReplySnapshot={onReplySnapshot}
          onRetry={jest.fn()}
        />
      );
      const view = await render(screen(true));
      const webView = view.getByTestId('structured-composer-webview');
      await fireEvent(webView, 'loadEnd');
      await fireEvent(webView, 'message', {
        nativeEvent: { data: JSON.stringify({ type: 'READY', payload: { documentEpoch: 0, revision: 0 } }) }
      });
      const requests = () => composerHostMessages(view).filter((entry) => entry.type === 'REQUEST_SNAPSHOT');
      const reply = async (requestId: string, fail: boolean) =>
        fireEvent(webView, 'message', {
          nativeEvent: {
            data: JSON.stringify(
              fail
                ? {
                    type: 'ERROR',
                    payload: { documentEpoch: 0, requestId, revision: 0, code: 'too-long', message: '无法取得正文' }
                  }
                : {
                    type: 'SNAPSHOT',
                    payload: {
                      documentEpoch: 0,
                      requestId,
                      snapshot: {
                        revision: outcome === 'edited-after-failure' ? 1 : 0,
                        markdown: outcome === 'edited-after-failure' ? '用户继续输入' : '保留私信草稿',
                        mode: 'rich',
                        isEmpty: false,
                        validationIssues: [],
                        pendingNodeSeekPolls: []
                      }
                    }
                  }
            )
          }
        });
      await fireEvent.press(view.getByLabelText('取消'));
      expect(requests()).toHaveLength(1);
      const oldRequest = requests()[0]!.payload.requestId;
      expect(view.queryByLabelText('取消')).toBeNull();
      if (outcome === 'unmount') {
        await view.unmount();
        await act(async () => Promise.resolve());
        expect(onReplyClose).not.toHaveBeenCalled();
        return;
      }
      if (outcome === 'edited-after-failure') await act(() => closeRequest.current?.());
      if (outcome === 'retry' || outcome === 'confirmed-draft' || outcome === 'edited-after-failure') {
        await reply(oldRequest, true);
        expect(view.getByTestId('structured-composer-webview')).toBe(webView);
        expect(view.getByText('无法取得正文')).toBeTruthy();
        expect(onReplyClose).not.toHaveBeenCalled();
        if (outcome === 'edited-after-failure') {
          await fireEvent(webView, 'message', {
            nativeEvent: {
              data: JSON.stringify({
                type: 'STATE_CHANGED',
                payload: { documentEpoch: 0, revision: 1, mode: 'rich', isEmpty: false, canUndo: true, canRedo: false }
              })
            }
          });
        }
        if (outcome === 'confirmed-draft') {
          await fireEvent.press(view.getByLabelText('按上次草稿收起，最新输入可能丢失'));
          expect(onReplyClose).toHaveBeenCalledTimes(1);
          expect(requests()).toHaveLength(1);
          await view.rerender(screen(false));
          await view.rerender(screen(true));
          expect(view.queryByText('无法取得正文')).toBeNull();
          return;
        }
      } else {
        if (outcome === 'reopen') {
          await fireEvent.press(view.getByLabelText('继续编辑私信草稿'));
        } else {
          await view.rerender(screen(false));
          await view.rerender(screen(true));
        }
        await reply(oldRequest, outcome === 'error');
      }
      expect(onReplySnapshot).not.toHaveBeenCalled();
      expect(onReplyClose).not.toHaveBeenCalled();
      await fireEvent.press(view.getByLabelText('取消'));
      expect(requests()).toHaveLength(2);
      const currentRequest = requests()[1]!.payload.requestId;
      expect(currentRequest).not.toBe(oldRequest);
      await reply(currentRequest, false);
      await waitFor(() => expect(onReplyClose).toHaveBeenCalledTimes(1));
      if (outcome === 'edited-after-failure') {
        await view.rerender(screen(false));
        expect(backAfterClose).not.toHaveBeenCalled();
      }
    }
  );

  it('snapshots exactly once before route blur closes the structured composer', async () => {
    const onCancelReplyUpload = jest.fn();
    const onReplyClose = jest.fn();
    const onReplySnapshot = jest.fn();
    const closeRequest = React.createRef<() => void>();
    const detail = {
      notification: { ...notification, kind: 'private-message' as const },
      title: '与 Bob 的私信',
      messages: [],
      reply: { format: 'markdown' as const }
    };
    const view = await render(
      <NotificationDetailScreen
        contentWidth={360}
        detail={detail}
        loading={false}
        replyContent="路由切换前草稿"
        replyCloseRequestRef={closeRequest}
        onCancelReplyUpload={onCancelReplyUpload}
        replyVisible
        routeActive
        onOpenTopic={jest.fn()}
        onReplyClose={onReplyClose}
        onReplySnapshot={onReplySnapshot}
        onRetry={jest.fn()}
      />
    );
    const webView = view.getByTestId('structured-composer-webview');
    await fireEvent(webView, 'loadEnd');
    await fireEvent(webView, 'message', {
      nativeEvent: { data: JSON.stringify({ type: 'READY', payload: { revision: 0 } }) }
    });

    await fireEvent.press(view.getByLabelText('取消'));
    expect(view.queryByLabelText('取消')).toBeNull();
    expect(view.getByTestId('composer-bottom-sheet', { includeHiddenElements: true })).toHaveProp(
      'pointerEvents',
      'none'
    );
    expect(view.getByTestId('structured-composer-webview', { includeHiddenElements: true })).toBe(webView);
    await act(() => closeRequest.current?.());

    await view.rerender(
      <NotificationDetailScreen
        contentWidth={360}
        detail={detail}
        loading={false}
        replyContent="路由切换前草稿"
        replyVisible
        routeActive={false}
        onOpenTopic={jest.fn()}
        onReplyClose={onReplyClose}
        onReplySnapshot={onReplySnapshot}
        onRetry={jest.fn()}
      />
    );
    const requests = webView.props.postMessageMock.mock.calls
      .map(([message]: [string]) => JSON.parse(message))
      .filter((message: { type: string }) => message.type === 'REQUEST_SNAPSHOT');
    expect(requests).toHaveLength(1);
    expect(onReplyClose).not.toHaveBeenCalled();
    const snapshotCall = webView.props.postMessageMock.mock.calls.findIndex(
      ([raw]: [string]) => JSON.parse(raw).type === 'REQUEST_SNAPSHOT'
    );
    expect(onCancelReplyUpload).toHaveBeenCalledTimes(1);
    expect(onCancelReplyUpload.mock.invocationCallOrder[0]).toBeLessThan(
      webView.props.postMessageMock.mock.invocationCallOrder[snapshotCall]
    );

    await fireEvent(webView, 'message', {
      nativeEvent: {
        data: JSON.stringify({
          type: 'SNAPSHOT',
          payload: {
            requestId: requests[0].payload.requestId,
            snapshot: {
              revision: 1,
              markdown: '路由切换前草稿',
              mode: 'rich',
              isEmpty: false,
              validationIssues: [],
              pendingNodeSeekPolls: []
            }
          }
        })
      }
    });

    await waitFor(() => expect(onReplyClose).toHaveBeenCalledTimes(1));
    expect(onReplySnapshot).toHaveBeenCalledTimes(1);
  });

  it.each(
    (['detail', 'original', 'message'] as const).flatMap((surface) =>
      (['light', 'dark'] as const).map((theme) => ({ surface, theme }))
    )
  )('preserves rich-text formatting in $surface content with $theme appearance', async ({ surface, theme: mode }) => {
    const fontFamily = `WzLocalFont_${'f'.repeat(64)}` as const;
    const settings = {
      ...createEmptyReaderData().settings,
      theme: mode,
      fontScale: mode === 'dark' ? 1.3 : 1,
      lineHeight: mode === 'dark' ? ('loose' as const) : ('standard' as const),
      fontFamily
    };
    const theme = createTheme(settings);
    const html =
      '<h2>小标题</h2><p>正文段落</p><p><strong>强调</strong> <em>斜体</em></p><blockquote>引用文字</blockquote><pre><code>const value = 1;</code></pre><p><span class="bbcode-u">下划线</span></p>' +
      '<p>表情前<img class="emoji" src="https://linux.do/images/emoji/twemoji/face_with_peeking_eye.png" alt=":face_with_peeking_eye:" width="20" height="20">表情后</p>';
    const view = await render(
      <NotificationDetailScreen
        contentWidth={360}
        detail={{
          notification,
          title: '通知',
          ...(surface !== 'message' ? { contentHtml: html } : {}),
          ...(surface !== 'detail'
            ? {
                messages:
                  surface === 'message'
                    ? [{ id: 'formatted', author: '作者', contentHtml: html, createdAt: null, mine: false }]
                    : []
              }
            : {})
        }}
        loading={false}
        onOpenTopic={jest.fn()}
        onRetry={jest.fn()}
      />,
      {
        wrapper: ({ children }) => (
          <ReaderStyleProvider value={{ settings: resolveReaderStyleSettings(settings), theme }}>
            {children}
          </ReaderStyleProvider>
        )
      }
    );
    const style = (text: string) => StyleSheet.flatten(view.getByText(text).props.style);
    const ancestorStyles = (text: string) => {
      const styles = [];
      for (let node = view.getByText(text); node; node = node.parent!) {
        styles.push(StyleSheet.flatten(node.props.style));
      }
      return styles;
    };
    expect(style('小标题').fontSize).toBeGreaterThan(style('正文段落').fontSize);
    expect(style('正文段落')).toMatchObject({
      color: theme.ink,
      fontFamily,
      fontSize: Math.round((surface === 'message' ? 14 : 15) * settings.fontScale),
      lineHeight: Math.round(
        Math.round((surface === 'message' ? 14 : 15) * settings.fontScale) * lineHeightMultiplier(settings.lineHeight)
      )
    });
    expect(['bold', '700']).toContain(style('强调').fontWeight);
    expect(style('斜体').fontStyle).toBe('italic');
    expect(style('下划线').textDecorationLine).toBe('underline');
    expect(style('const value = 1;').fontFamily).toBe('monospace');
    expect(ancestorStyles('正文段落')).toContainEqual(
      expect.objectContaining({ marginBottom: surface === 'message' ? 6 : 18 })
    );
    expect(ancestorStyles('引用文字')).toContainEqual(expect.objectContaining({ borderLeftWidth: 2 }));
    expect(view.getByText('表情前表情后')).toBeTruthy();
    const emoji = view.getByLabelText(':face_with_peeking_eye:');
    expect(StyleSheet.flatten(emoji.props.style)).toMatchObject({
      height: Math.round(20 * settings.fontScale),
      width: Math.round(20 * settings.fontScale) + 4
    });
    await fireEvent(emoji, 'error', { nativeEvent: { error: 'unavailable' } });
    expect(view.getByText('表情前:face_with_peeking_eye:表情后')).toBeTruthy();
  });

  it('renders NodeSeek private-message Markdown and stickers as forum content', async () => {
    const detail = {
      notification: { ...notification, kind: 'private-message' as const },
      title: '与 KongB 的私信',
      messages: [
        {
          id: 'render-fixture',
          author: '我',
          contentHtml:
            '<p><strong>WZ-NS-RENDER</strong> <img class="sticker" src="https://www.nodeseek.com/static/image/sticker/ac/04.png" alt="ac04"></p>',
          createdAt: '2026-08-08T09:29:18Z',
          mine: true
        }
      ],
      reply: { format: 'markdown' as const }
    };

    const view = await render(
      <NotificationDetailScreen
        canOpenTopic={false}
        contentWidth={360}
        detail={detail}
        loading={false}
        onOpenTopic={jest.fn()}
        onRetry={jest.fn()}
      />
    );

    expect(StyleSheet.flatten(view.getByText('WZ-NS-RENDER').props.style).fontWeight).toBe('700');
    expect(view.getByLabelText('ac04')).toBeTruthy();
  });

  it('shows notification settings only for enabled sources in user order', async () => {
    const view = await render(
      <NotificationSettingsScreen
        backgroundEnabled={false}
        backgroundError=""
        busy={false}
        enabledSources={['linuxdo', 'nodeseek']}
        permission="granted"
        sessions={projectTestAccountSessions(createSiteSessionStates())}
        state={notificationState()}
        onOpenSystemSettings={jest.fn()}
        onToggleGlobal={jest.fn()}
        onToggleSource={jest.fn()}
      />
    );

    const sourceToggles = view
      .getAllByRole('switch')
      .map((element) => element.props.accessibilityLabel as string)
      .filter((label) => label !== 'Android 消息通知');
    expect(sourceToggles).toEqual(['linux.do 消息通知', 'NodeSeek 消息通知']);
    expect(view.queryByLabelText('妖火 消息通知')).toBeNull();
  });

  it('forwards every source toggle', async () => {
    const onToggleSource = jest.fn();
    const view = await render(
      <NotificationSettingsScreen
        backgroundEnabled={false}
        backgroundError=""
        busy={false}
        enabledSources={['nodeseek', 'linuxdo', 'yaohuo']}
        permission="granted"
        sessions={projectTestAccountSessions(createSiteSessionStates())}
        state={notificationState()}
        onOpenSystemSettings={jest.fn()}
        onToggleGlobal={jest.fn()}
        onToggleSource={onToggleSource}
      />
    );

    for (const [label, source] of [
      ['NodeSeek', 'nodeseek'],
      ['linux.do', 'linuxdo'],
      ['妖火', 'yaohuo']
    ] as const) {
      await fireEvent(view.getByLabelText(`${label} 消息通知`), 'valueChange', true);
      expect(onToggleSource).toHaveBeenLastCalledWith(source, true);
    }
  });

  it('keeps a signed-in LinuxDo notification source available while its account check runs', async () => {
    const sessions = projectTestAccountSessions(
      createSiteSessionStates({
        linuxdo: {
          site: 'linuxdo',
          status: 'logged-in',
          cookieSummary: [],
          isVerifying: true,
          currentUser: {
            source: 'linuxdo',
            id: '7',
            username: 'temple-user',
            url: 'https://linux.do/u/temple-user'
          }
        }
      })
    );
    const view = await render(
      <NotificationSettingsScreen
        backgroundEnabled={false}
        backgroundError=""
        busy={false}
        enabledSources={['nodeseek', 'linuxdo', 'yaohuo']}
        permission="granted"
        sessions={sessions}
        state={notificationState()}
        onOpenSystemSettings={jest.fn()}
        onToggleGlobal={jest.fn()}
        onToggleSource={jest.fn()}
      />
    );

    expect(view.getByTestId('notification-source-switch-linuxdo').props.disabled).toBe(false);
    expect(view.queryByText('账号状态暂不可确认')).toBeNull();
    expect(view.getAllByText('未登录')).toHaveLength(2);
  });

  it('shows terminal unknown as retryable instead of logged out', async () => {
    const sessions = projectTestAccountSessions(createSiteSessionStates());
    sessions.yaohuo = { ...sessions.yaohuo, identityTrust: 'unknown' };
    const view = await render(
      <NotificationSettingsScreen
        backgroundEnabled={false}
        backgroundError=""
        busy={false}
        enabledSources={['nodeseek', 'linuxdo', 'yaohuo']}
        permission="granted"
        sessions={sessions}
        state={notificationState()}
        onOpenSystemSettings={jest.fn()}
        onToggleGlobal={jest.fn()}
        onToggleSource={jest.fn()}
      />
    );

    expect(view.getByText('账号状态暂不可确认')).toBeTruthy();
    expect(view.getAllByText('未登录')).toHaveLength(2);
  });

  it('keeps denied permission intent visible and offers system settings', async () => {
    const onOpenSystemSettings = jest.fn();
    const view = await render(
      <NotificationSettingsScreen
        backgroundEnabled={false}
        backgroundError=""
        busy={false}
        enabledSources={['nodeseek', 'linuxdo', 'yaohuo']}
        permission="denied"
        sessions={projectTestAccountSessions(createSiteSessionStates())}
        state={notificationState()}
        onOpenSystemSettings={onOpenSystemSettings}
        onToggleGlobal={jest.fn()}
        onToggleSource={jest.fn()}
      />
    );

    expect(view.getByText('系统通知权限未开启')).toBeTruthy();
    expect(view.getByText(/开启应用通知和「消息通知」类别/)).toBeTruthy();
    await fireEvent.press(view.getByText('打开系统设置'));
    expect(onOpenSystemSettings).toHaveBeenCalledTimes(1);
  });

  it('distinguishes system permission read failure from user denial in notification settings', async () => {
    const onRetryInitialization = jest.fn();
    const view = await render(
      <NotificationSettingsScreen
        backgroundEnabled={false}
        backgroundError=""
        busy={false}
        enabledSources={['nodeseek', 'linuxdo', 'yaohuo']}
        permission="unavailable"
        sessions={projectTestAccountSessions(createSiteSessionStates())}
        state={{ ...notificationState(), globalEnabled: true }}
        onOpenSystemSettings={jest.fn()}
        onRetryInitialization={onRetryInitialization}
        onToggleGlobal={jest.fn()}
        onToggleSource={jest.fn()}
      />
    );

    expect(view.getByText('系统通知权限读取失败')).toBeTruthy();
    expect(view.queryByText('系统通知权限未开启')).toBeNull();
    expect(view.queryByText('打开系统设置')).toBeNull();
    await fireEvent.press(view.getByText('重试通知初始化'));
    expect(onRetryInitialization).toHaveBeenCalledTimes(1);
  });

  it('offers continue requesting permission while enabled intent has not started Android permission prompt and switches to system settings once started', async () => {
    const onOpenSystemSettings = jest.fn();
    const onRequestPermission = jest.fn();
    const pendingState = {
      ...notificationState(true),
      globalEnabled: true,
      hasOptedIn: true,
      androidPermissionRequestStarted: false
    } as NotificationState;
    const startedState = {
      ...notificationState(true),
      globalEnabled: true,
      hasOptedIn: true,
      androidPermissionRequestStarted: true
    } as NotificationState;
    const props = {
      backgroundEnabled: false,
      backgroundError: '',
      busy: false,
      enabledSources: ['nodeseek', 'linuxdo', 'yaohuo'] as const,
      permission: 'denied' as const,
      sessions: projectTestAccountSessions(createSiteSessionStates()),
      onOpenSystemSettings,
      onToggleGlobal: jest.fn(),
      onToggleSource: jest.fn()
    };

    const view = await render(
      <NotificationSettingsScreen
        {...props}
        state={pendingState}
        {...({ onRequestPermission } as Record<string, unknown>)}
      />
    );
    expect(view.getByText('系统通知权限未开启')).toBeTruthy();
    expect(view.getByText('继续申请权限')).toBeTruthy();
    expect(view.queryByText('打开系统设置')).toBeNull();
    await fireEvent.press(view.getByText('继续申请权限'));
    expect(onRequestPermission).toHaveBeenCalledTimes(1);
    expect(onOpenSystemSettings).not.toHaveBeenCalled();

    await view.rerender(
      <NotificationSettingsScreen
        {...props}
        state={startedState}
        {...({ onRequestPermission } as Record<string, unknown>)}
      />
    );
    expect(view.queryByText('继续申请权限')).toBeNull();
    expect(view.getByText('打开系统设置')).toBeTruthy();
    await fireEvent.press(view.getByText('打开系统设置'));
    expect(onOpenSystemSettings).toHaveBeenCalledTimes(1);
  });
});

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, within } from '../render';
import React from 'react';
import { FlatList, StyleSheet, type FlatListProps } from 'react-native';
import type { Topic, UserProfile, UserReference } from '@/domain/forum/models';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { UserScreen } from '@/features/user/UserScreen';
import { createTopicListItemStateIndex } from '@/domain/forum/topicListItemState';
import { getV2exUserReplies } from '@/sources/v2ex/account';

const mockListRender = jest.fn<(props: Pick<FlatListProps<unknown>, 'data' | 'ListHeaderComponent'>) => void>();
let mockListOffset = 0;
jest.mock('lucide-react-native', () => {
  const Icon = () => null;
  return { ChevronDown: Icon, ChevronLeft: Icon, ExternalLink: Icon, RefreshCw: Icon, Star: Icon };
});
jest.mock('@/ui/avatar/Avatar', () => require('../avatarSourceFixture'));
jest.mock('@/ui/topic/TopicCard', () => {
  const ReactModule = require('react') as typeof React;
  const { Pressable: NativePressable, Text: NativeText } = require('react-native') as typeof import('react-native');
  return {
    ...jest.requireActual<typeof import('@/ui/topic/TopicCard')>('@/ui/topic/TopicCard'),
    TopicListCard: ({
      onOpenTopic,
      topic,
      testID
    }: {
      onOpenTopic: (topic: Topic) => void;
      topic: Topic;
      testID?: string;
    }) =>
      ReactModule.createElement(
        NativePressable,
        { accessibilityRole: 'button', testID, onPress: () => onOpenTopic(topic) },
        ReactModule.createElement(NativeText, null, topic.title)
      )
  };
});

const readerData = createEmptyReaderData();
const topicStateIndex = createTopicListItemStateIndex(readerData);
const topic: Topic = {
  source: 'linuxdo',
  id: 'topic-1',
  title: '用户主题',
  author: 'alice',
  url: 'https://linux.do/t/topic-1',
  createdAt: '2026-07-14T00:00:00.000Z',
  replyCount: 2
};
const profile: UserProfile = {
  source: 'linuxdo',
  id: 'alice',
  username: 'alice',
  displayName: 'Alice',
  url: 'https://linux.do/u/alice',
  levelLabel: 'LV 2',
  topicCount: 1,
  replyCount: 1,
  topics: [topic],
  hasMoreTopics: true,
  replies: [
    {
      source: 'linuxdo',
      id: 'reply-1',
      topicId: 'reply-topic',
      topicTitle: '回复所在主题',
      topicUrl: 'https://linux.do/t/reply-topic',
      url: 'https://linux.do/t/reply-topic/2',
      author: 'alice',
      authorId: 'reply-author',
      authorAvatar: 'https://example.com/reply-author.png',
      authorUrl: 'https://linux.do/u/alice',
      createdAt: '2026-07-15T06:00:00.000Z',
      displayTimeText: '刚刚',
      floor: 2,
      excerpt: '回复摘要'
    }
  ],
  hasMoreReplies: true
};

function userScreen(overrides: Partial<React.ComponentProps<typeof UserScreen>> = {}) {
  const props: React.ComponentProps<typeof UserScreen> = {
    busy: false,
    error: null,
    followed: false,
    loadingMoreReplies: false,
    loadingMoreTopics: false,
    profile,
    requestedUser: profile,
    topicStateIndex,
    onBack: jest.fn(),
    onLoadMoreActivity: jest.fn(),
    onOpenOriginal: jest.fn(),
    onOpenTopic: jest.fn(),
    onRefresh: jest.fn(),
    onToggleFollow: jest.fn(),
    ...overrides
  };
  return <UserScreen {...props} />;
}

describe('User screen behavior', () => {
  beforeEach(() => {
    mockListRender.mockClear();
    const renderList = FlatList.prototype.render;
    jest.spyOn(FlatList.prototype, 'render').mockImplementation(function (this: FlatList<unknown>) {
      mockListRender(this.props);
      return renderList.call(this);
    });
    jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(({ offset }) => {
      mockListOffset = offset;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(['scrollBeginDrag', 'momentumScrollBegin'])(
    'preserves a new %s after switching activity and completing the initial scroll reset',
    async (event) => {
      jest.useFakeTimers();
      const view = await render(userScreen());
      try {
        await act(async () => jest.advanceTimersByTime(100));
        mockListOffset = 500;
        await fireEvent.press(view.getByLabelText('回复'));
        await act(async () => jest.advanceTimersByTime(20));
        expect(mockListOffset).toBe(0);

        await fireEvent(view.getByTestId('user-screen-loaded'), event);
        mockListOffset = 240;
        await fireEvent(view.getByTestId('user-screen-loaded'), 'contentSizeChange', 360, 1800);
        await act(async () => jest.advanceTimersByTime(100));
        expect(mockListOffset).toBe(240);
      } finally {
        await view.unmount();
        jest.useRealTimers();
      }
    }
  );

  it('lets a new drag supersede a tab reset before its first frame', async () => {
    jest.useFakeTimers();
    const onLoadMoreActivity = jest.fn();
    const view = await render(userScreen({ onLoadMoreActivity }));
    try {
      await act(async () => jest.advanceTimersByTime(100));
      await fireEvent.press(view.getByLabelText('回复'));
      await fireEvent(view.getByTestId('user-screen-loaded'), 'scrollBeginDrag');
      mockListOffset = 240;
      await fireEvent(view.getByTestId('user-screen-loaded'), 'contentSizeChange', 360, 1800);
      await act(async () => jest.advanceTimersByTime(100));
      expect(mockListOffset).toBe(240);
      await fireEvent(view.getByTestId('user-screen-loaded'), 'endReached');
      await fireEvent(view.getByTestId('user-screen-loaded'), 'endReached');
      expect(onLoadMoreActivity.mock.calls).toEqual([['replies']]);
    } finally {
      await view.unmount();
      jest.useRealTimers();
    }
  });

  it('shows a lane failure with its own retry and preserves the other activity', async () => {
    const onRetryTopics = jest.fn();
    const onRefresh = jest.fn();
    const view = await render(
      userScreen({
        profile: { ...profile, topics: undefined },
        topicsError: { kind: 'ordinary', message: '主题读取失败', retryable: true },
        onRetryTopics,
        onRefresh
      })
    );
    expect(view.getByText('主题读取失败')).toBeTruthy();
    expect(view.queryByText('暂无主题')).toBeNull();
    expect(view.queryByRole('button', { name: '加载更多主题' })).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '重试主题' }));
    expect(onRetryTopics).toHaveBeenCalledTimes(1);
    expect(onRefresh).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('回复'));
    expect(view.getByText('回复摘要')).toBeTruthy();
    expect(view.queryByText('主题读取失败')).toBeNull();
  });

  it('shows the optional private message action beside follow with a 48dp target', async () => {
    const onPrivateMessage = jest.fn<() => void>();
    const view = await render(userScreen({ profile: { ...profile, source: 'nodeseek' }, onPrivateMessage }));
    const button = view.getByRole('button', { name: '私信' });
    const buttonStyle = StyleSheet.flatten(button.parent?.props.style);
    expect(buttonStyle.minHeight).toBeGreaterThanOrEqual(48);
    expect(buttonStyle.minWidth).toBeGreaterThanOrEqual(48);
    expect(StyleSheet.flatten(view.getByRole('button', { name: '关注' }).parent?.props.style).minWidth).toBe(
      buttonStyle.minWidth
    );
    await fireEvent.press(button);
    expect(onPrivateMessage).toHaveBeenCalledTimes(1);
    await view.rerender(userScreen());
    expect(view.queryByRole('button', { name: '私信' })).toBeNull();
  });
  it('shows the NodeSeek level in the user profile card', async () => {
    const nodeSeekProfile: UserProfile = {
      ...profile,
      source: 'nodeseek',
      id: '17',
      url: 'https://www.nodeseek.com/space/17',
      levelLabel: 'Lv0',
      topics: [],
      replies: []
    };
    const view = await render(userScreen({ profile: nodeSeekProfile, requestedUser: nodeSeekProfile }));
    expect(view.getByText('Lv0')).toBeTruthy();
  });

  it('reuses activity rows and the profile header until their data changes', async () => {
    const view = await render(userScreen());
    const topicInputs = mockListRender.mock.calls.at(-1)![0];
    await fireEvent.press(view.getByLabelText('回复'));
    const replyInputs = mockListRender.mock.calls.at(-1)![0];
    expect(replyInputs.ListHeaderComponent).toBe(topicInputs.ListHeaderComponent);
    await fireEvent.press(view.getByLabelText('主题'));
    expect(mockListRender.mock.calls.at(-1)![0].data).toBe(topicInputs.data);
    await fireEvent.press(view.getByLabelText('回复'));
    expect(mockListRender.mock.calls.at(-1)![0].data).toBe(replyInputs.data);

    await view.rerender(
      userScreen({
        profile: {
          ...profile,
          replies: [...profile.replies!, { ...profile.replies![0], id: 'reply-2', topicTitle: '新增回复' }]
        }
      })
    );
    expect(view.getByText('新增回复')).toBeTruthy();
    expect(mockListRender.mock.calls.at(-1)![0].data).not.toBe(replyInputs.data);
    await fireEvent.press(view.getByLabelText('主题'));
    expect(mockListRender.mock.calls.at(-1)![0].data).toBe(topicInputs.data);
  });

  it('shows the first profile read in the content and reserves the toolbar indicator for refresh', async () => {
    const onRefresh = jest.fn();
    const view = await render(userScreen({ profile: null, busy: true, onRefresh }));
    expect(view.getByRole('status', { name: '加载中', busy: true })).toBeTruthy();
    expect(view.getByLabelText('刷新').props.accessibilityState).toMatchObject({ busy: false, disabled: true });
    await fireEvent.press(view.getByLabelText('刷新'));
    expect(onRefresh).not.toHaveBeenCalled();
    await view.rerender(userScreen({ busy: true, onRefresh }));
    expect(view.queryByRole('status', { name: '加载中' })).toBeNull();
    expect(view.getByLabelText('刷新').props.accessibilityState).toMatchObject({ busy: true, disabled: true });
  });

  it('refreshes in the toolbar while retaining the selected activity and loaded content', async () => {
    const onRefresh = jest.fn<() => void>();
    const view = await render(userScreen({ onRefresh }));
    await fireEvent.press(view.getByLabelText('回复'));
    await fireEvent.press(view.getByLabelText('刷新'));
    expect(onRefresh).toHaveBeenCalledTimes(1);

    await view.rerender(userScreen({ busy: true, onRefresh }));

    expect(view.queryByText('正在读取用户主页...')).toBeNull();
    expect(view.getByTestId('user-screen-loaded')).toBeTruthy();
    expect(view.getByText('回复所在主题')).toBeTruthy();
    expect(view.getByLabelText('刷新').props.accessibilityState).toMatchObject({ busy: true, disabled: true });
    await fireEvent.press(view.getByLabelText('刷新'));
    expect(onRefresh).toHaveBeenCalledTimes(1);

    await view.rerender(userScreen({ onRefresh }));
    expect(view.getByLabelText('刷新').props.accessibilityState).toMatchObject({ busy: false, disabled: false });
    expect(view.getByText('回复所在主题')).toBeTruthy();
  });

  it('opens the requested activity and restores it only when the user identity changes', async () => {
    const onRefresh = jest.fn<() => void>();
    const view = await render(userScreen({ initialTab: 'replies', onRefresh }));
    expect(view.getByText('回复摘要')).toBeTruthy();
    expect(view.queryByText('用户主题')).toBeNull();

    await fireEvent.press(view.getByLabelText('主题'));
    await fireEvent.press(view.getByLabelText('刷新'));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    await view.rerender(userScreen({ initialTab: 'replies', busy: true, onRefresh }));
    expect(view.getByText('用户主题')).toBeTruthy();
    expect(view.queryByText('回复摘要')).toBeNull();
    await view.rerender(userScreen({ initialTab: 'replies', profile: { ...profile }, onRefresh }));
    expect(view.getByText('用户主题')).toBeTruthy();

    const nextUser = { ...profile, id: 'bob', username: 'bob', displayName: 'Bob' };
    await view.rerender(userScreen({ initialTab: 'replies', profile: nextUser, requestedUser: nextUser, onRefresh }));
    expect(view.getByText('回复摘要')).toBeTruthy();
    expect(view.queryByText('用户主题')).toBeNull();
  });

  it('keeps the selected activity when a username-only route resolves its canonical profile again', async () => {
    const requestedUser = {
      source: 'nodeseek' as const,
      username: 'alice',
      url: 'https://www.nodeseek.com/member?t=alice'
    };
    const canonical = { ...profile, source: 'nodeseek' as const, id: '42' };
    const view = await render(userScreen({ requestedUser, profile: canonical }));
    await fireEvent.press(view.getByLabelText('回复'));
    await view.rerender(userScreen({ requestedUser, profile: null, busy: true }));
    await view.rerender(userScreen({ requestedUser, profile: canonical }));
    expect(view.getByText('回复摘要')).toBeTruthy();
  });

  it('keeps topic and reply pagination busy states independent', async () => {
    const onLoadMoreActivity = jest.fn();
    const view = await render(userScreen({ loadingMoreTopics: true, onLoadMoreActivity }));

    expect(view.getByLabelText('加载中').props.accessibilityState.disabled).toBe(true);
    expect(view.getByLabelText('刷新').props.accessibilityState.busy).toBe(false);
    await fireEvent.press(view.getByLabelText('回复'));
    expect(view.getByLabelText('加载更多回复').props.accessibilityState.disabled).toBe(false);
    await fireEvent.press(view.getByLabelText('加载更多回复'));
    expect(onLoadMoreActivity.mock.calls).toEqual([['replies']]);

    await view.rerender(userScreen({ loadingMoreReplies: true, onLoadMoreActivity }));
    expect(view.getByLabelText('加载中').props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(view.getByLabelText('加载中'));
    expect(onLoadMoreActivity.mock.calls).toEqual([['replies']]);
  });

  it('loads the selected activity once when a user scroll reaches the end', async () => {
    const onLoadMoreActivity = jest.fn();
    const view = await render(userScreen({ onLoadMoreActivity }));
    const list = view.getByTestId('user-screen-loaded');
    const scrollTo = (y: number) =>
      fireEvent.scroll(list, {
        nativeEvent: {
          contentOffset: { x: 0, y },
          contentSize: { width: 360, height: 1800 },
          layoutMeasurement: { width: 360, height: 640 }
        }
      });
    await fireEvent(list, 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 360, height: 640 } } });
    await fireEvent(list, 'contentSizeChange', 360, 1800);
    expect(onLoadMoreActivity).not.toHaveBeenCalled();

    await fireEvent(list, 'scrollBeginDrag');
    await scrollTo(1200);
    await scrollTo(1200);
    expect(onLoadMoreActivity.mock.calls).toEqual([['topics']]);

    await fireEvent.press(view.getByLabelText('回复'));
    await scrollTo(0);
    expect(onLoadMoreActivity.mock.calls).toEqual([['topics']]);
    await fireEvent(list, 'scrollBeginDrag');
    await scrollTo(1200);
    expect(onLoadMoreActivity.mock.calls).toEqual([['topics'], ['replies']]);
  });

  it('keeps the profile avatar bound to the profile source', async () => {
    const view = await render(userScreen());

    expect(view.getByLabelText('avatar source linuxdo')).toBeTruthy();
  });

  it('keeps a failed user source visible and allows refresh', async () => {
    const onRefresh = jest.fn<() => void>();
    const view = await render(
      userScreen({
        error: { kind: 'login-expired', message: 'linux.do 登录已失效，请重新登录。' },
        profile: null,
        onRefresh
      })
    );

    const notice = view.getByText('linux.do 登录已失效，请重新登录。');
    expect(view.getByText('Alice')).toBeTruthy();
    const retry = view.getByLabelText('重试');
    expect(notice.parent?.queryAll((node) => node === retry)).toHaveLength(1);
    await fireEvent.press(retry);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('keeps an unresolved NodeSeek user in the app without exposing follow', async () => {
    const requestedUser: UserReference = {
      source: 'nodeseek',
      username: 'xy',
      displayName: 'xy',
      url: 'https://www.nodeseek.com/member?t=xy'
    };
    const onOpenOriginal = jest.fn<(url: string) => void>();
    const view = await render(
      userScreen({
        busy: true,
        profile: null,
        requestedUser,
        onOpenOriginal
      })
    );

    expect(view.getByText('xy')).toBeTruthy();
    expect(view.queryByLabelText('关注')).toBeNull();
    expect(view.queryByLabelText('已关注')).toBeNull();
    expect(view.queryByText('原站主页')).toBeNull();
    expect(view.getAllByLabelText('原站')).toHaveLength(1);
    expect(view.getByRole('status').props.accessibilityState.busy).toBe(true);
    await fireEvent.press(view.getByLabelText('原站'));
    expect(onOpenOriginal).toHaveBeenCalledWith(requestedUser.url);
  });

  it('distinguishes empty topic and reply tabs for a loaded user', async () => {
    const emptyProfile: UserProfile = {
      ...profile,
      topics: [],
      replies: [],
      hasMoreTopics: false,
      hasMoreReplies: false
    };
    const view = await render(userScreen({ profile: emptyProfile, requestedUser: emptyProfile }));

    expect(view.getByText('暂无主题')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('回复'));
    expect(view.queryByText('暂无主题')).toBeNull();
    expect(view.getByText('暂无回复')).toBeTruthy();
    await view.rerender(userScreen({ profile: emptyProfile, requestedUser: emptyProfile, busy: true }));
    expect(view.getByText('暂无回复')).toBeTruthy();
    expect(view.queryByRole('status')).toBeNull();
  });

  it('keeps topic and reply actions connected to the selected user', async () => {
    const onLoadMoreActivity = jest.fn();
    const onOpenOriginal = jest.fn();
    const onOpenTopic = jest.fn();
    const onToggleFollow = jest.fn();
    const view = await render(
      <UserScreen
        busy={false}
        error={null}
        followed={false}
        loadingMoreReplies={false}
        loadingMoreTopics={false}
        profile={profile}
        requestedUser={profile}
        topicStateIndex={topicStateIndex}
        onBack={jest.fn()}
        onLoadMoreActivity={onLoadMoreActivity}
        onOpenOriginal={onOpenOriginal}
        onOpenTopic={onOpenTopic}
        onRefresh={jest.fn()}
        onToggleFollow={onToggleFollow}
      />
    );

    expect(view.getByTestId('user-screen-loaded')).toBeTruthy();
    expect(view.getByText('Alice')).toBeTruthy();
    expect(view.getByText('用户主题')).toBeTruthy();
    expect(view.getByTestId('user-topic-first')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('加载更多主题'));
    expect(onLoadMoreActivity.mock.calls).toEqual([['topics']]);
    const followActions = view.getAllByLabelText('关注');
    expect(followActions).toHaveLength(1);
    await fireEvent.press(followActions[0]);
    expect(onToggleFollow).toHaveBeenCalledWith(profile);
    await fireEvent.press(view.getByLabelText('原站'));
    expect(onOpenOriginal).toHaveBeenCalledWith(profile.url);

    await fireEvent.press(view.getByLabelText('回复'));
    expect(view.getByText('回复所在主题')).toBeTruthy();
    expect(view.getByText('回复摘要')).toBeTruthy();
    expect(view.getByRole('button', { name: /^回复所在主题.*回复摘要.*alice · #2 · 刚刚/ })).toBeTruthy();
    await fireEvent.press(view.getByText('回复所在主题'));
    expect(onOpenTopic).toHaveBeenCalledWith({
      source: 'linuxdo',
      id: 'reply-topic',
      title: '回复所在主题',
      author: '',
      createdAt: '',
      categoryId: undefined,
      category: undefined,
      url: 'https://linux.do/t/reply-topic'
    });
    await fireEvent.press(view.getByLabelText('加载更多回复'));
    expect(onLoadMoreActivity.mock.calls).toEqual([['topics'], ['replies']]);
  });

  it('keeps the follow action in the same bounds and exposes its selected state', async () => {
    const onToggleFollow = jest.fn();
    const view = await render(userScreen({ onToggleFollow }));
    const before = StyleSheet.flatten(view.getByLabelText('关注').props.style);

    await view.rerender(userScreen({ followed: true, onToggleFollow }));
    const followButton = view.getByLabelText('已关注');
    const after = StyleSheet.flatten(followButton.props.style);
    expect(after.minWidth).toBe(before.minWidth);
    expect(after.minHeight).toBe(before.minHeight);
    expect(followButton.props.accessibilityState.selected).toBe(true);
    await fireEvent.press(followButton);
    expect(onToggleFollow).toHaveBeenCalledWith(profile);
  });

  it('keeps the measured biography and profile mounted across activity switches and refresh', async () => {
    const bioProfile = { ...profile, bio: '第一行简介。第二行简介。第三行简介。' };
    const view = await render(userScreen({ profile: bioProfile }));
    expect(view.queryByLabelText('展开简介')).toBeNull();
    await fireEvent(view.getByTestId('user-bio-measure', { includeHiddenElements: true }), 'textLayout', {
      nativeEvent: { lines: [{}, {}] }
    });
    expect(view.queryByLabelText('展开简介')).toBeNull();
    await fireEvent(view.getByTestId('user-bio-measure', { includeHiddenElements: true }), 'textLayout', {
      nativeEvent: { lines: [{}, {}, {}] }
    });
    expect(view.getByTestId('user-bio-text').props.numberOfLines).toBe(2);
    await fireEvent.press(view.getByLabelText('展开简介'));
    expect(view.getByLabelText('收起简介').props.accessibilityState.expanded).toBe(true);
    const profileHeader = view.getByTestId('user-profile-header');
    const activityList = view.getByTestId('user-screen-loaded');
    await fireEvent.press(view.getByLabelText('回复'));
    expect(view.getByLabelText('收起简介').props.accessibilityState.expanded).toBe(true);
    expect(view.getByTestId('user-profile-header') === profileHeader).toBe(true);
    expect(view.getByTestId('user-screen-loaded') === activityList).toBe(true);
    expect(view.getByTestId('user-bio-text').props.numberOfLines).toBeUndefined();
    await fireEvent.press(view.getByLabelText('主题'));
    expect(view.getByTestId('user-profile-header') === profileHeader).toBe(true);
    expect(view.getByText('用户主题')).toBeTruthy();

    await view.rerender(userScreen({ profile: bioProfile, busy: true }));
    expect(view.getByTestId('user-bio-text').props.numberOfLines).toBeUndefined();
    const anotherUser = { ...bioProfile, id: 'another-user' };
    await view.rerender(userScreen({ profile: anotherUser, requestedUser: anotherUser }));
    expect(view.getByTestId('user-screen-loaded') === activityList).toBe(false);
    expect(view.getByTestId('user-bio-text').props.numberOfLines).toBe(2);
  });

  it('keeps every committed biography collapsed when switching from an expanded user', async () => {
    const alice = { ...profile, bio: 'Alice biography' };
    const bob = { ...profile, id: 'bob', bio: 'Bob biography' };
    const bobLineLimits: (number | undefined)[] = [];
    let tree: Awaited<ReturnType<typeof render>> | undefined;
    const recordCommit = () => {
      const text = tree?.queryByTestId('user-bio-text');
      if (text?.props.children === bob.bio) bobLineLimits.push(text.props.numberOfLines);
    };
    const screen = (user: typeof alice) => (
      <React.Profiler id="user-profile" onRender={recordCommit}>
        {userScreen({ profile: user, requestedUser: user })}
      </React.Profiler>
    );
    tree = await render(screen(alice));
    await fireEvent(tree.getByTestId('user-bio-measure', { includeHiddenElements: true }), 'textLayout', {
      nativeEvent: { lines: [{}, {}, {}] }
    });
    await fireEvent.press(tree.getByLabelText('展开简介'));
    expect(tree.getByTestId('user-bio-text').props.numberOfLines).toBeUndefined();
    await tree.rerender(screen(bob));
    expect(bobLineLimits).toContain(2);
    expect(bobLineLimits).not.toContain(undefined);
  });

  it.each(['nodeseek', 'v2ex', 'linuxdo', 'yaohuo'] as const)(
    'shows zero counts and deduplicates statistics according to %s semantics',
    async (source) => {
      const view = await render(
        userScreen({ profile: { ...profile, source, topicCount: 0, replyCount: 0, postCount: 0 } })
      );
      expect(view.getByLabelText('主题 0')).toBeTruthy();
      expect(view.getByLabelText('回复 0')).toBeTruthy();
      expect(Boolean(view.queryByLabelText('发言 0'))).toBe(source === 'linuxdo' || source === 'yaohuo');
    }
  );

  it('omits absent metadata and a repeated username', async () => {
    const view = await render(
      userScreen({
        profile: {
          ...profile,
          displayName: 'alice',
          topicCount: undefined,
          replyCount: undefined,
          levelLabel: undefined
        }
      })
    );
    expect(view.getByText('alice')).toBeTruthy();
    expect(view.getByText('linux.do')).toBeTruthy();
    expect(within(view.getByTestId('user-profile-header')).queryByText('linux.do · alice')).toBeNull();
    expect(view.queryByLabelText(/^主题 \d/)).toBeNull();
    expect(view.queryByLabelText(/^回复 \d/)).toBeNull();
  });

  it('retains loaded content and restores the refresh action after a failed refresh', async () => {
    const view = await render(userScreen({ busy: true }));
    await view.rerender(userScreen({ error: { kind: 'ordinary', message: '暂时无法刷新，请稍后重试。' } }));
    expect(view.getByText('用户主题')).toBeTruthy();
    expect(view.getByText('暂时无法刷新，请稍后重试。')).toBeTruthy();
    expect(view.getByLabelText('刷新').props.accessibilityState).toMatchObject({ busy: false, disabled: false });
    expect(view.queryByRole('status')).toBeNull();
  });

  it('displays trailing date parsed from live V2EX .dock_area replies without polluted category (#30, P3-VX-1)', async () => {
    const v2exProfile: UserProfile = {
      source: 'v2ex',
      id: 'danbai',
      username: 'danbai',
      displayName: 'danbai',
      url: 'https://www.v2ex.com/member/danbai',
      topics: [],
      replies: []
    };
    const parsed = await getV2exUserReplies(v2exProfile, {
      fetcher: async () =>
        new Response(
          '<div class="dock_area"><table><tr><td class="flex-one-row">' +
            '<span class="gray">回复了 qmjcxm 创建的主题 <span class="chevron">›</span> <a href="/t/1259869#reply20">V2EX 实测主题</a></span>' +
            '<span class="fade">11 月 26 日</span></td></tr></table></div>' +
            '<div class="inner"><div class="reply_content">V2EX 实测回复正文</div></div>'
        )
    });
    const view = await render(
      userScreen({
        profile: { ...v2exProfile, replies: parsed.replies },
        requestedUser: v2exProfile
      })
    );
    await act(async () => {
      fireEvent.press(view.getByText('回复'));
    });
    expect(view.getByText('danbai · 11 月 26 日')).toBeTruthy();
    expect(view.getByText('V2EX 实测主题')).toBeTruthy();
    expect(view.queryByText(/回复了 qmjcxm/)).toBeNull();
  });
});

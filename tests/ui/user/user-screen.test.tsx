import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { pressLabels, act, fireEvent, render } from '../render';
import React from 'react';
import { FlatList } from 'react-native';
import type { Topic, UserReference } from '@/domain/forum/models';
import { userDisplay, type ActivityOverrides, type UserFixture as UserProfile } from './userDisplay';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { UserScreen } from '@/features/user/UserScreen';
import { createTopicListItemStateStore } from '@/domain/forum/topicListItemState';
import { getV2exUserReplies } from '@/sources/v2ex/account';
import { expectNoLabels, expectTexts } from '../checks';
import { createTestTopic } from '../../helpers/topicFixtures';

let mockListOffset = 0;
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
const topicStateIndex = createTopicListItemStateStore(readerData);
const topic: Topic = createTestTopic('linuxdo', 'topic-1', {
  title: '用户主题',
  createdAt: '2026-07-14T00:00:00.000Z',
  replyCount: 2
});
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
  nextTopicsCursor: '2',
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
  nextRepliesCursor: '2'
};

function userScreen({
  profile: value = profile,
  activity,
  ...overrides
}: Omit<Partial<React.ComponentProps<typeof UserScreen>>, 'profile' | 'activity'> & {
  profile?: UserProfile | null;
  activity?: ActivityOverrides;
} = {}) {
  const props: React.ComponentProps<typeof UserScreen> = {
    busy: false,
    error: null,
    followed: false,
    ...userDisplay(value, activity),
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
    jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(({ offset }) => {
      mockListOffset = offset;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('offers one Yaohuo login button in place of retry for a blocked User', async () => {
    const onRetryProfile = jest.fn();
    const view = await render(
      userScreen({
        requestedUser: { source: 'yaohuo', id: '7', username: 'alice', url: 'https://www.yaohuo.me/space-7.html' },
        profile: null,
        error: { kind: 'login-required', message: '登录妖火后查看', loginRequired: true },
        onRetryProfile
      })
    );
    expectTexts(view, '登录妖火后查看');
    expectNoLabels(view, '重试', '重试资料');
    expect(onRetryProfile).not.toHaveBeenCalled();
    await pressLabels(view, '登录妖火');
    expect(onRetryProfile).toHaveBeenCalledTimes(1);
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

  it('shows a lane failure with its own retry and preserves the other activity', async () => {
    const onRetryTopics = jest.fn();
    const onRefresh = jest.fn();
    const view = await render(
      userScreen({
        activity: {
          topics: {
            items: undefined,
            nextCursor: undefined,
            error: { kind: 'ordinary', message: '主题读取失败', retryable: true },
            retry: onRetryTopics
          }
        },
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

  it('opens the requested activity and restores it only when the user identity changes', async () => {
    const onRefresh = jest.fn<() => void>();
    const view = await render(userScreen({ initialTab: 'replies', onRefresh }));
    expect(view.getByText('回复摘要')).toBeTruthy();
    expect(view.queryByText('用户主题')).toBeNull();

    await pressLabels(view, '主题', '刷新');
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
    expectNoLabels(view, '关注', '已关注');
    expect(view.queryByText('原站主页')).toBeNull();
    expect(view.getAllByLabelText('原站')).toHaveLength(1);
    expect(view.getByRole('status').props.accessibilityState.busy).toBe(true);
    await fireEvent.press(view.getByLabelText('原站'));
    expect(onOpenOriginal).toHaveBeenCalledWith(requestedUser.url);
  });

  it('keeps topic and reply actions connected to the selected user', async () => {
    const onLoadMoreActivity = jest.fn();
    const onOpenOriginal = jest.fn();
    const onOpenTopic = jest.fn();
    const onToggleFollow = jest.fn();
    const view = await render(userScreen({ onLoadMoreActivity, onOpenOriginal, onOpenTopic, onToggleFollow }));

    expect(view.getByTestId('user-screen-loaded')).toBeTruthy();
    expectTexts(view, 'Alice', '用户主题');
    await fireEvent.press(view.getByTestId('user-topic-first'));
    expect(onOpenTopic.mock.calls).toEqual([[topic]]);
    await fireEvent.press(view.getByLabelText('加载更多主题'));
    expect(onLoadMoreActivity.mock.calls).toEqual([['topics']]);
    const followActions = view.getAllByLabelText('关注');
    expect(followActions).toHaveLength(1);
    await fireEvent.press(followActions[0]);
    expect(onToggleFollow).toHaveBeenCalledWith(userDisplay(profile).profile);
    await fireEvent.press(view.getByLabelText('原站'));
    expect(onOpenOriginal).toHaveBeenCalledWith(profile.url);

    await fireEvent.press(view.getByLabelText('回复'));
    expectTexts(view, '回复所在主题', '回复摘要');
    expect(view.getByRole('button', { name: /^回复所在主题.*回复摘要.*alice · #2 · 刚刚/ })).toBeTruthy();
    await fireEvent.press(view.getByText('回复所在主题'));
    expect(onOpenTopic).toHaveBeenCalledTimes(2);
    expect(onOpenTopic).toHaveBeenLastCalledWith({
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
        profile: { ...v2exProfile, replies: parsed.items },
        requestedUser: v2exProfile
      })
    );
    await fireEvent.press(view.getByText('回复'));
    expectTexts(view, 'danbai · 11 月 26 日', 'V2EX 实测主题');
    expect(view.queryByText(/回复了 qmjcxm/)).toBeNull();
  });
});

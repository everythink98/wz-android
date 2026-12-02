import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CommonActions, StackActions as RouterStackActions, StackRouter } from '@react-navigation/routers';
import type { Topic, UserReference } from '@/domain/forum/models';

const navigation = vi.hoisted(() => ({
  dispatch: vi.fn(),
  getRootState: vi.fn(),
  navigate: vi.fn(),
  isReady: vi.fn(() => true)
}));

vi.mock('@react-navigation/native', () => ({
  StackActions: {
    popTo: (name: string, params: object) => ({ type: 'POP_TO', payload: { name, params } }),
    push: (name: string, params?: object) => ({ type: 'PUSH', payload: { name, params } })
  },
  createNavigationContainerRef: () => navigation
}));

import { isNativeStackScreen, navigateMainTab, openLibraryRoute, pushTopicRoute, pushUserRoute } from './appNavigation';

const topic: Topic = {
  source: 'linuxdo',
  id: '42',
  title: 'Topic 42',
  author: 'alice',
  url: 'https://linux.do/t/42',
  createdAt: '2026-01-01T00:00:00.000Z',
  replyCount: 0
};
const user: UserReference = { source: 'linuxdo', id: '7', username: 'alice', url: 'https://linux.do/u/alice' };

describe('navigation commands', () => {
  beforeEach(() => {
    navigation.dispatch.mockClear();
    navigation.navigate.mockClear();
    navigation.isReady.mockReturnValue(true);
  });

  it('returns tab destinations through the existing MainTabs route', () => {
    navigateMainTab('search');
    expect(navigation.dispatch).toHaveBeenCalledWith({
      type: 'POP_TO',
      payload: { name: 'MainTabs', params: { screen: 'search' } }
    });
  });

  it('leaves hardware back to every native stack route', () => {
    const tabs = { key: 'tabs', name: 'MainTabs', state: { index: 0, routes: [{ name: 'more' }] } };
    for (const name of [
      'Topic',
      'TopicComposer',
      'User',
      'Library',
      'NotificationDetail',
      'NotificationSettings',
      'ReadingSettings',
      'NetworkSettings',
      'NodeSeekCredits',
      'LinuxDoCredit'
    ]) {
      navigation.getRootState.mockReturnValue({ index: 1, routes: [tabs, { key: name, name }] });
      expect(isNativeStackScreen()).toBe(true);
    }

    for (const name of ['feed', 'search', 'more', 'notifications']) {
      navigation.getRootState.mockReturnValue({
        index: 0,
        routes: [{ ...tabs, state: { index: 0, routes: [{ name }] } }]
      });
      expect(isNativeStackScreen()).toBe(false);
    }
    navigation.getRootState.mockReturnValue(undefined);
    expect(isNativeStackScreen()).toBe(false);
  });

  it('leaves back to the system before the navigation container is mounted', () => {
    navigation.isReady.mockReturnValue(false);
    navigation.getRootState.mockClear();
    expect(isNativeStackScreen()).toBe(false);
    expect(navigation.getRootState).not.toHaveBeenCalled();
  });

  it('pushes each detail route with its canonical data', () => {
    expect(pushTopicRoute({ topic })).toBe(true);
    expect(pushUserRoute(user)).toBe(true);

    expect(navigation.dispatch.mock.calls).toEqual([
      [{ type: 'PUSH', payload: { name: 'Topic', params: { topic } } }],
      [{ type: 'PUSH', payload: { name: 'User', params: { user } } }]
    ]);
  });

  it('opens each Library collection through the existing native route', () => {
    for (const tab of ['favorites', 'users', 'history'] as const) {
      expect(openLibraryRoute(tab)).toBe(true);
    }
    expect(navigation.navigate.mock.calls).toEqual([
      ['Library', { initialTab: 'favorites' }],
      ['Library', { initialTab: 'users' }],
      ['Library', { initialTab: 'history' }]
    ]);
    navigation.isReady.mockReturnValue(false);
    expect(openLibraryRoute('history')).toBe(false);
    expect(navigation.navigate).toHaveBeenCalledTimes(3);
  });

  it('pops MainTabs without stacking another tab host', () => {
    const router = StackRouter({ initialRouteName: 'MainTabs' });
    const options = {
      routeNames: ['MainTabs', 'Topic'],
      routeParamList: { MainTabs: undefined, Topic: undefined },
      routeGetIdList: {},
      routeKeyChanges: [],
      routePreloadList: {}
    };
    const initial = router.getInitialState(options);
    const topicState = router.getStateForAction(initial, CommonActions.navigate('Topic'), options);
    if (!topicState) throw new Error('Topic navigation was not handled');
    const result = router.getStateForAction(
      router.getRehydratedState(topicState, options),
      RouterStackActions.popTo('MainTabs', { screen: 'more' }),
      options
    );
    if (!result) throw new Error('MainTabs pop was not handled');

    expect(result.routes.map((route) => route.name)).toEqual(['MainTabs']);
    expect(result.routes[0]?.params).toEqual({ screen: 'more' });
  });
});

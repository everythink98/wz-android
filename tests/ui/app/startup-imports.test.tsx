import { describe, expect, it, jest } from '@jest/globals';

function expectDeferred(modules: string[], enter: () => void) {
  const loaded: string[] = [];
  try {
    jest.isolateModules(() => {
      for (const name of modules)
        jest.doMock(name, () => {
          loaded.push(name);
          return {};
        });
      enter();
    });
    expect(loaded).toEqual([]);
  } finally {
    for (const name of modules) jest.dontMock(name);
  }
}

describe('startup module evaluation', () => {
  it('keeps non-home pages, sharing, formulas and editor payloads outside the real App entry import chain', () => {
    const modules = [
      '@/features/library/LibraryRoute',
      '@/features/more/MoreRoute',
      '@/features/more/ReadingSettingsRoute',
      '@/features/more/NetworkSettingsRoute',
      '@/features/more/NodeSeekCreditsRoute',
      '@/features/more/LinuxDoCreditRoute',
      '@/features/search/SearchRoute',
      '@/features/topic/TopicRoute',
      '@/features/user/UserRoute',
      '@/features/notifications/NotificationRoute',
      '@/features/notifications/NotificationDetailRoute',
      '@/features/notifications/NotificationSettingsRoute',
      '@/ui/composer/generated/editorDocument.js',
      '@/features/topic/rendering/mathJaxSvg',
      '@/sources/linuxdo/notifications',
      '@/sources/nodeseek/notifications',
      '@/sources/yaohuo/notifications',
      '@/sources/searchRead',
      '@/sources/linuxdo/search',
      '@/sources/linuxdo/level',
      '@/sources/linuxdo/interactionConfig',
      '@/sources/linuxdo/topicCreation',
      '@/sources/linuxdo/topicEditing',
      '@/sources/nodeseek/topicEditing',
      '@/sources/yaohuo/topicEditing',
      '@/sources/yaohuo/accountData',
      '@/sources/v2ex/account',
      '@/sources/yaohuo/user',
      'expo-sharing'
    ];

    try {
      jest.doMock('expo', () => ({ ...jest.requireActual<object>('expo'), registerRootComponent: jest.fn() }));
      jest.doMock('expo-dev-client', () => ({}));
      expectDeferred(modules, () => {
        require('../../../index');
        const constants = require('expo-constants');
        expect(constants.default.executionEnvironment).toBe(constants.ExecutionEnvironment.Bare);
        expect(require('expo').isRunningInExpoGo()).toBe(false);
      });
    } finally {
      jest.dontMock('expo');
      jest.dontMock('expo-dev-client');
    }
  });

  it.each([
    {
      entry: '@/features/notifications/NotificationRoute',
      deferred: [
        '@/features/notifications/NotificationDetailScreen',
        '@/features/notifications/NotificationSettingsScreen',
        '@/features/notifications/useNotificationConversationReply'
      ]
    },
    { entry: '@/features/search/SearchRoute', deferred: ['@/features/search/SearchFilterSheet'] },
    { entry: '@/ui/composer/StructuredReplyComposer', deferred: ['@/ui/composer/generated/editorDocument.js'] },
    { entry: '@/features/topic/rendering/ForumMath', deferred: ['@/features/topic/rendering/mathJaxSvg'] }
  ])('keeps on-demand modules out of $entry', ({ entry, deferred }) => {
    expectDeferred(deferred, () => require(entry));
  });
});

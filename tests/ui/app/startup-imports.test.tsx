import { describe, expect, it, jest } from '@jest/globals';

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
      '@/sources/discourseNotifications',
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
    const loads = modules.map(() => jest.fn(() => ({})));
    jest.isolateModules(() => {
      modules.forEach((name, index) => jest.doMock(name, loads[index]));
      jest.doMock('expo', () => ({ ...jest.requireActual<object>('expo'), registerRootComponent: jest.fn() }));
      jest.doMock('expo-dev-client', () => ({}));
      require('../../../index');
      const constants = require('expo-constants');
      expect(constants.default.executionEnvironment).toBe(constants.ExecutionEnvironment.Bare);
      expect(require('expo').isRunningInExpoGo()).toBe(false);
      expect(modules.filter((_, index) => loads[index].mock.calls.length > 0)).toEqual([]);
    });
    modules.forEach((name) => jest.dontMock(name));
  });

  it('opens the notification list without evaluating its detail, settings, or conversation editor', () => {
    const modules = [
      '@/features/notifications/NotificationDetailScreen',
      '@/features/notifications/NotificationSettingsScreen',
      '@/features/notifications/useNotificationConversationReply'
    ];
    const loads = modules.map(() => jest.fn(() => ({})));
    jest.isolateModules(() => {
      modules.forEach((name, index) => jest.doMock(name, loads[index]));
      require('@/features/notifications/NotificationRoute');
      expect(modules.filter((_, index) => loads[index].mock.calls.length > 0)).toEqual([]);
    });
    modules.forEach((name) => jest.dontMock(name));
  });

  it('does not evaluate the single-site filter sheet when opening the search route module', () => {
    const loadFilter = jest.fn(() => ({}));
    jest.isolateModules(() => {
      jest.doMock('@/features/search/SearchFilterSheet', loadFilter);
      require('@/features/search/SearchRoute');
      expect(loadFilter).not.toHaveBeenCalled();
    });
    jest.dontMock('@/features/search/SearchFilterSheet');
  });

  it('does not evaluate the bundled editor document when importing the editor', () => {
    const loadDocument = jest.fn(() => ({ html: '<html>editor</html>' }));
    jest.isolateModules(() => {
      jest.doMock('@/ui/composer/generated/editorDocument.js', loadDocument);
      require('@/ui/composer/StructuredReplyComposer');
      expect(loadDocument).not.toHaveBeenCalled();
    });
  });

  it('does not register MathJax or its fonts when importing the formula component', () => {
    const loadRenderer = jest.fn(() => ({ renderMathJaxSvg: jest.fn() }));
    jest.isolateModules(() => {
      jest.doMock('@/features/topic/rendering/mathJaxSvg', loadRenderer);
      require('@/features/topic/rendering/ForumMath');
      expect(loadRenderer).not.toHaveBeenCalled();
    });
  });
});

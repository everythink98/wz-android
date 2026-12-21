import { jest } from '@jest/globals';
import { createEmptyReaderData, type ReaderSettings } from '@/domain/reader/readerData';
import type { MoreRouteRuntimeValue } from '@/features/more/MoreRouteRuntime';
import { createTestTopic } from '../../helpers/topicFixtures';

export const disabledTopic = createTestTopic('yaohuo', '42', {
  title: '停用来源主题',
  createdAt: '2026-01-01T00:00:00.000Z',
  replyCount: 0
});

export function disableYaohuo(readerData = createEmptyReaderData()) {
  return {
    ...readerData,
    settings: {
      ...readerData.settings,
      contentSources: readerData.settings.contentSources.map((preference) =>
        preference.source === 'yaohuo' ? { ...preference, enabled: false } : preference
      )
    }
  };
}

export function moreAccountServices() {
  return {
    linuxDoCredit: {
      open: jest.fn(async () => undefined),
      connectSilently: jest.fn(async () => undefined),
      busy: false
    },
    linuxDoLevel: { refresh: jest.fn(), profile: null, error: '', busy: false },
    nodeImageKey: {
      authorize: jest.fn(),
      clear: jest.fn(),
      save: jest.fn(async () => false),
      authorized: false,
      saved: false,
      busy: false
    },
    nodeSeek: { checkIn: jest.fn(), observeBoard: jest.fn(), state: { kind: 'idle' }, busy: false }
  } satisfies Pick<
    MoreRouteRuntimeValue['account']['center'],
    'linuxDoCredit' | 'linuxDoLevel' | 'nodeImageKey' | 'nodeSeek'
  >;
}

export function moreUtilityServices(settings: ReaderSettings, status?: MoreRouteRuntimeValue['reader']['status']) {
  return {
    diagnostics: { getCurrentScreen: () => 'more', metadata: {} },
    notify: jest.fn(),
    notifications: {},
    proxy: {},
    reader: {
      updateSettings: jest.fn(),
      settings,
      ...(status ? { status } : {}),
      importBackup: jest.fn(async () => undefined),
      exportBackup: jest.fn(async () => '{}')
    },
    update: {}
  };
}

import { inactiveReadingDependencies } from '../../helpers/reading';
import { jest } from '@jest/globals';
import { createReadGateway } from '@/sources/readGateway';
import type { Source } from '@/domain/forum/models';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import type { UserRouteRuntimeValue } from '@/features/user/UserRouteRuntime';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { createTopicListItemStateIndex } from '@/domain/forum/topicListItemState';
import { createUserActivityResponse } from '../../fixtures/userActivityEvidence';

export type Handoff = 'settled' | 'open' | 'resuming';

export function userActivityFixture(
  source: Source,
  empty = false,
  activityResponse?: (url: string, handoff: Handoff) => Response | Promise<Response> | undefined
) {
  let failure: 'topics' | 'replies' | undefined;
  let handoff: Handoff = 'settled';
  const responseFor = createUserActivityResponse(source, empty);
  const urls: string[] = [];
  const notify = jest.fn<(message: string) => void>();
  const showNodeSeekVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
  const fetcher = async (url: string) => {
    urls.push(url);
    return activityResponse?.(url, handoff) ?? responseFor(url, failure);
  };
  const gateway = createReadGateway({
    ...inactiveReadingDependencies(),
    onSessionExpired: () => undefined,
    requestAccountRecheck: () => undefined,
    pendingLinuxDoReadRecheck: () => undefined,
    beforeRequest: async () => undefined,
    fetcher,
    anonymousFetcher: fetcher,
    nodeSeekUserAgent: () => 'test-agent',
    getVisibleContentSources: () => [source],
    readSessionRuntimeSnapshot: (site) => ({
      source: site,
      authenticated: true,
      sessionTransitionPending: handoff !== 'settled',
      ...(handoff === 'resuming' ? { foregroundReadDuringHandoff: true } : {}),
      identityKey: `${site}:7`,
      identityTrust: 'confirmed',
      sessionEpoch: 0,
      sourceEnabled: true
    })
  });
  const data = createEmptyReaderData();
  const runtime: UserRouteRuntimeValue = {
    enabledSources: [source],
    account: {
      readGateway: gateway,
      reconcileAccountStatus: async () => undefined,
      openLogin: jest.fn(),
      requestNodeSeekVerification: showNodeSeekVerification,
      showLinuxDoVerification: jest.fn(() => undefined),
      requestYaohuoVerification: jest.fn(() => true),
      showYaohuoLogin: jest.fn()
    },
    nodeSeekMessaging: { identityKey: 'nodeseek:123', available: true },
    notify,
    topicStateIndex: createTopicListItemStateIndex(data),
    reader: { data, dataRef: { current: data }, commit: jest.fn() }
  };
  return {
    runtime,
    gateway,
    notify,
    urls,
    showNodeSeekVerification,
    setHandoff: (next: Handoff) => {
      handoff = next;
    },
    fail: (lane: typeof failure) => {
      failure = lane;
    }
  };
}

import { describe, expect, it } from 'vitest';
import {
  defaultFeedFilters,
  feedFilterItems,
  feedFilterMenuGroupsFor,
  feedReadingFilterItems
} from '@/domain/forum/feedOptions';
import { forumReadOperationIsPublic, resolveForumReadPlan, type ForumReadOperation } from '@/domain/forum/readPlan';
import { DEFAULT_SEARCH_FILTERS, defaultSearchFilterForSource } from '@/domain/forum/searchFilters';
import {
  isFeedFilterSource,
  isNotificationSource,
  isSessionSource,
  isTopicCreationSource,
  notificationSources,
  sessionSources,
  sourceCatalog,
  sourceForForumHost,
  sourceSupportsTopicAction,
  sourceValues,
  type Source,
  type TopicActionCapability
} from '@/domain/forum/sourceCatalog';
import { ALL_CAPABILITY_IDS, APP_CAPABILITY_IDS, RELEASE_CAPABILITY_IDS } from './capabilities.mjs';
import { createSessionRuntimeSnapshot } from '../helpers/accountSessions';

const publicSites = ['v2ex', 'linuxdo', 'nodeseek'] as const;
const PUBLIC_READS: Record<ForumReadOperation, readonly Source[]> = {
  categories: publicSites,
  feed: publicSites,
  search: publicSites,
  topic: publicSites,
  replies: publicSites,
  reply: publicSites,
  emoji: ['linuxdo'],
  'interaction-config': ['linuxdo'],
  'topic-creation-context': [],
  'topic-edit-context': [],
  'user-profile': publicSites,
  'user-resolution': [],
  'search-tags': [],
  'search-users': [],
  'semantic-search': [],
  'account-data': [],
  level: []
};

const writingSites = ['linuxdo', 'nodeseek', 'yaohuo'] as const;
const limitedReads: Partial<Record<ForumReadOperation, readonly Source[]>> = {
  emoji: ['linuxdo'],
  'interaction-config': ['linuxdo'],
  'topic-creation-context': ['linuxdo'],
  'topic-edit-context': writingSites,
  'user-resolution': ['nodeseek'],
  'search-tags': ['linuxdo'],
  'search-users': ['linuxdo'],
  'semantic-search': ['linuxdo'],
  'account-data': writingSites,
  level: ['linuxdo']
};
const TOPIC_ACTIONS: Record<TopicActionCapability, readonly Source[]> = {
  'create-topic': writingSites,
  reply: writingSites,
  like: ['linuxdo', 'nodeseek'],
  boost: ['linuxdo'],
  bookmark: writingSites,
  'edit-topic': writingSites,
  'delete-topic': ['yaohuo'],
  'edit-reply': ['linuxdo', 'nodeseek'],
  'delete-reply': ['linuxdo', 'yaohuo'],
  vote: writingSites,
  'manage-poll': ['nodeseek'],
  upload: writingSites,
  pay: ['nodeseek']
};

it('keeps capability identifiers unique and distinguishes release checks from app features', () => {
  expect(new Set(ALL_CAPABILITY_IDS).size).toBe(ALL_CAPABILITY_IDS.length);
  for (const id of APP_CAPABILITY_IDS) expect(id).toMatch(/^(?!RELEASE-)[A-Z]+-\d{2}$/);
  for (const id of RELEASE_CAPABILITY_IDS) expect(id).toMatch(/^RELEASE-\d{2}$/);
});

describe('sourceCatalog, readPlan, feedOptions, searchFilters, and topicActions contracts', () => {
  it('defines valid, uniquely ordered metadata and host resolution for every source', () => {
    const sortOrders = sourceValues.map((source) => sourceCatalog[source].sortOrder);
    expect(new Set(sortOrders).size).toBe(sourceValues.length);
    expect(sourceValues).toEqual(
      [...sourceValues].sort((a, b) => sourceCatalog[a].sortOrder - sourceCatalog[b].sortOrder)
    );

    for (const source of sourceValues) {
      const entry = sourceCatalog[source];
      expect(entry.label.trim().length).toBeGreaterThan(0);
      const parsed = new URL(entry.baseUrl);
      expect(parsed.protocol).toBe('https:');
      expect(sourceForForumHost(parsed.hostname)).toBe(source);
    }
  });

  it('keeps feedOptions and searchFilters exhaustive across all registered sources', () => {
    expect(feedReadingFilterItems.map((item) => item.value)).toEqual(['all', 'unread', 'read', 'favorite']);

    for (const source of sourceValues) {
      expect(DEFAULT_SEARCH_FILTERS[source].source).toBe(source);
      expect(defaultSearchFilterForSource(source).source).toBe(source);

      const items = feedFilterItems(source);
      const groups = feedFilterMenuGroupsFor(source);
      if (isFeedFilterSource(source)) {
        expect(items.length).toBeGreaterThan(0);
        expect(groups.length).toBeGreaterThan(0);
        expect(defaultFeedFilters[source]).toBeTruthy();
      } else {
        expect(items).toEqual([]);
        expect(groups).toEqual([]);
      }
    }
  });

  it('enforces readPlan public/private boundaries and blocks every disabled source across all operations', () => {
    const operations = Object.keys(PUBLIC_READS) as ForumReadOperation[];
    for (const source of sourceValues) {
      const anonymous =
        source === 'v2ex'
          ? undefined
          : createSessionRuntimeSnapshot(source, {
              identityKey: '',
              identityTrust: 'confirmed'
            });
      for (const operation of operations) {
        const isPublic = PUBLIC_READS[operation].includes(source);
        expect(forumReadOperationIsPublic(source, operation)).toBe(isPublic);
        expect(resolveForumReadPlan(source, operation, false)).toMatchObject({
          state: 'blocked',
          reason: 'source-disabled'
        });

        const plan = resolveForumReadPlan(source, operation, true, anonymous);
        if (limitedReads[operation]?.includes(source) === false) {
          expect(plan).toMatchObject({ state: 'blocked', reason: 'capability-unavailable' });
          if (source !== 'v2ex') {
            const confirmed = createSessionRuntimeSnapshot(source, { authenticated: true, identityTrust: 'confirmed' });
            expect(resolveForumReadPlan(source, operation, true, confirmed)).toMatchObject({
              state: 'blocked',
              reason: 'capability-unavailable'
            });
          }
          continue;
        }
        if (operation === 'reply' && (source === 'nodeseek' || source === 'v2ex')) {
          expect(plan).toMatchObject({ state: 'ready', lane: 'local', transport: 'none' });
          continue;
        }
        if (source === 'yaohuo' && operation === 'categories') {
          expect(plan).toMatchObject({ state: 'ready', lane: 'local', transport: 'none' });
          continue;
        }
        if (source !== 'v2ex') {
          expect(resolveForumReadPlan(source, operation, true)).toMatchObject({
            state: 'blocked',
            reason: 'identity-pending'
          });
        }
        if (isPublic) {
          expect(plan).toMatchObject({
            state: 'ready',
            lane: 'public',
            transport:
              source === 'v2ex' ? 'native-no-cookie' : operation === 'search' ? 'none' : 'native-clearance-only'
          });
        } else {
          expect(plan).toMatchObject({
            state: 'blocked',
            reason: 'login-required'
          });
        }
      }
    }
  });

  it('enforces intentional write, session, and notification boundaries per source', () => {
    // V2EX is intentionally public read-only: no session, no notifications, no write actions.
    expect(isSessionSource('v2ex')).toBe(false);
    expect(isNotificationSource('v2ex')).toBe(false);
    expect(isTopicCreationSource('v2ex')).toBe(false);
    for (const action of Object.keys(TOPIC_ACTIONS) as TopicActionCapability[]) {
      for (const source of sourceValues) {
        expect(sourceSupportsTopicAction(source, action)).toBe(TOPIC_ACTIONS[action].includes(source));
      }
    }

    expect(new Set(sessionSources)).toEqual(new Set(writingSites));
    expect(sessionSources).toEqual(notificationSources);
    for (const source of sessionSources) {
      expect(isTopicCreationSource(source)).toBe(true);
    }
  });
});

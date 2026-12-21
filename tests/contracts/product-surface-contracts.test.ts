import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, expectTypeOf, it } from 'vitest';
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
import { accountQueryKeys } from '@/platform/query/serverState';
import { ALL_CAPABILITY_IDS, APP_CAPABILITY_IDS, RELEASE_CAPABILITY_IDS } from './capabilities.mjs';
import capabilitiesJson from './capabilities.json';
import type { AppCapabilityId, ReleaseCapabilityId } from './capabilities';
import { createSessionRuntimeSnapshot } from '../helpers/accountSessions';

const rootDir = path.resolve(__dirname, '../..');

function readRepoFile(...segments: string[]) {
  return readFileSync(path.join(rootDir, ...segments), 'utf8');
}

function parseSourceFile(...segments: string[]) {
  const filePath = path.join(rootDir, ...segments);
  const text = readFileSync(filePath, 'utf8');
  return ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
}

function extractTypeLiteralKeys(sourceFile: ts.SourceFile, typeName: string) {
  const keys: string[] = [];
  for (const statement of sourceFile.statements) {
    if (
      ts.isTypeAliasDeclaration(statement) &&
      statement.name.text === typeName &&
      ts.isTypeLiteralNode(statement.type)
    ) {
      for (const member of statement.type.members) {
        if (ts.isPropertySignature(member) && member.name) {
          if (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)) {
            keys.push(member.name.text);
          }
        }
      }
    }
  }
  return keys;
}

function extractNavigatorScreenNames(sourceFile: ts.SourceFile, navigatorPrefix: 'Tab' | 'Stack') {
  const names: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sourceFile);
      if (tag === `${navigatorPrefix}.Screen`) {
        for (const attr of node.attributes.properties) {
          if (
            ts.isJsxAttribute(attr) &&
            ts.isIdentifier(attr.name) &&
            attr.name.text === 'name' &&
            attr.initializer &&
            ts.isStringLiteral(attr.initializer)
          ) {
            names.push(attr.initializer.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return names;
}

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

describe('capability registry contracts', () => {
  it('keeps JSON, ESM runtime, and TypeScript declaration capability lists identical and valid', () => {
    expect(APP_CAPABILITY_IDS).toEqual(Object.keys(capabilitiesJson.app));
    expect(RELEASE_CAPABILITY_IDS).toEqual(Object.keys(capabilitiesJson.release));
    expect(ALL_CAPABILITY_IDS).toEqual([
      ...Object.keys(capabilitiesJson.app),
      ...Object.keys(capabilitiesJson.release)
    ]);
    expect(new Set(ALL_CAPABILITY_IDS).size).toBe(ALL_CAPABILITY_IDS.length);
    expect(ALL_CAPABILITY_IDS.every((id) => /^[A-Z]+-\d{2}$/.test(id))).toBe(true);
    expect(APP_CAPABILITY_IDS.every((id) => !id.startsWith('RELEASE-'))).toBe(true);
    expect(RELEASE_CAPABILITY_IDS.every((id) => id.startsWith('RELEASE-'))).toBe(true);
    expectTypeOf<AppCapabilityId>().toEqualTypeOf<keyof typeof capabilitiesJson.app>();
    expectTypeOf<ReleaseCapabilityId>().toEqualTypeOf<keyof typeof capabilitiesJson.release>();
  });
});

describe('navigation route wiring contracts', () => {
  it('wires every MainTabParamList and RootStackParamList route in AppNavigator', () => {
    const routeTypesFile = parseSourceFile('src', 'ui', 'navigation', 'appRouteTypes.ts');
    const navigatorFile = parseSourceFile('src', 'app', 'AppNavigator.tsx');

    const tabParamKeys = extractTypeLiteralKeys(routeTypesFile, 'MainTabParamList').sort();
    const stackParamKeys = extractTypeLiteralKeys(routeTypesFile, 'RootStackParamList').sort();
    const mountedTabScreens = extractNavigatorScreenNames(navigatorFile, 'Tab').sort();
    const mountedStackScreens = extractNavigatorScreenNames(navigatorFile, 'Stack').sort();

    expect(tabParamKeys.length).toBeGreaterThan(0);
    expect(stackParamKeys.length).toBeGreaterThan(0);
    expect(mountedTabScreens).toEqual(tabParamKeys);
    expect(mountedStackScreens).toEqual(stackParamKeys);
  });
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
          expect(plan).toMatchObject({ state: 'ready', lane: 'local', transport: 'none', cacheScope: 'public:omit' });
          continue;
        }
        if (source === 'yaohuo' && operation === 'categories') {
          expect(plan).toMatchObject({ state: 'ready', lane: 'local', transport: 'none', cacheScope: 'local' });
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
              source === 'v2ex' ? 'native-no-cookie' : operation === 'search' ? 'none' : 'native-clearance-only',
            cacheScope: 'public:omit'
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

  it('keeps Account snapshots keyed only by source across sessions', () => {
    expectTypeOf<Parameters<typeof accountQueryKeys.snapshot>['length']>().toEqualTypeOf<1>();
    for (const source of sessionSources) {
      const key: readonly ['account', Source, 'snapshot'] = accountQueryKeys.snapshot(source);
      expect(key).toEqual(['account', source, 'snapshot']);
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

describe('Android manifest and plugin third-party intentFilter guard', () => {
  const forbiddenForumHosts = [
    'linux.do',
    'ldcstore.com',
    'ldspro.qzz.io',
    'ldstatic.com',
    'nodeseek.com',
    'v2ex.com',
    'yaohuo.me',
    'sov2ex.com',
    'google.com'
  ];

  function pluginForumHosts(source: ts.SourceFile) {
    const found = new Set<string>();
    const visit = (node: ts.Node) => {
      if (
        ts.isStringLiteralLike(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
      ) {
        const literal = node.text.toLowerCase();
        for (const host of forbiddenForumHosts) if (literal.includes(host)) found.add(host);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return [...found];
  }

  it('recognizes Store and subscription domains in Android host declarations', () => {
    const plugin = ts.createSourceFile(
      'plugin.js',
      `const data = [
      { 'android:host': 'ldcstore.com' },
      { 'android:host': 'api2.ldspro.qzz.io' },
      { 'android:host': 'PING.LDSTATIC.COM' }
    ];`,
      ts.ScriptTarget.Latest
    );
    expect(pluginForumHosts(plugin)).toEqual(['ldcstore.com', 'ldspro.qzz.io', 'ldstatic.com']);
  });

  it('declares zero third-party forum intentFilters in app.json', () => {
    const appConfig = JSON.parse(readRepoFile('app.json')) as {
      expo?: { android?: { intentFilters?: unknown[] } };
    };
    const intentFilters = appConfig.expo?.android?.intentFilters ?? [];
    expect(intentFilters).toEqual([]);
  });

  it('injects zero third-party forum intent-filters or App Links from Expo config plugins', async () => {
    const pluginDir = path.join(rootDir, 'plugins');
    const pluginFiles = readdirSync(pluginDir).filter((file) => /\.[cm]?js$/.test(file));
    expect(pluginFiles.length).toBeGreaterThan(0);

    for (const file of pluginFiles) {
      const plugin = parseSourceFile('plugins', file);
      expect(pluginForumHosts(plugin), file).toEqual([]);
      const content = plugin.text;
      if (file === 'withDiscourseAuthRedirect.js') {
        expect(content).not.toMatch(/autoVerify/i);
        expect(content).not.toMatch(/['"`]https?['"`]/i);
        expect(content).not.toMatch(/https?:\/\//i);
        continue;
      }
      expect(content).not.toMatch(/intent-?filter/i);
    }

    type IntentFilters = {
      $?: Record<string, string>;
      action?: { $: Record<string, string> }[];
      category?: { $: Record<string, string> }[];
      data?: { $: Record<string, string> }[];
    }[];
    type AndroidManifest<Activity> = { manifest: { application: { activity: Activity[] }[] } };
    const nodeRequire = createRequire(import.meta.url);
    const withDiscourseAuthRedirect = nodeRequire('../../plugins/withDiscourseAuthRedirect') as (config: {
      name: string;
      slug: string;
    }) => {
      mods: {
        android: {
          manifest: (input: {
            name: string;
            slug: string;
            modResults: AndroidManifest<{
              $: Record<string, string>;
              'intent-filter': IntentFilters;
            }>;
          }) => Promise<{
            modResults: AndroidManifest<{
              'intent-filter': IntentFilters;
            }>;
          }>;
        };
      };
    };
    const pluginConfig = withDiscourseAuthRedirect({ name: 'test', slug: 'test' });
    const transformed = await pluginConfig.mods.android.manifest({
      name: 'test',
      slug: 'test',
      modResults: {
        manifest: {
          application: [
            {
              activity: [
                {
                  $: { 'android:name': '.MainActivity' },
                  'intent-filter': []
                }
              ]
            }
          ]
        }
      }
    });
    const addedFilters = transformed.modResults.manifest.application[0].activity[0]['intent-filter'];
    expect(addedFilters).toHaveLength(1);
    expect(addedFilters[0].$).toBeUndefined();
    expect(addedFilters[0]).toEqual({
      action: [{ $: { 'android:name': 'android.intent.action.VIEW' } }],
      category: [
        { $: { 'android:name': 'android.intent.category.DEFAULT' } },
        { $: { 'android:name': 'android.intent.category.BROWSABLE' } }
      ],
      data: [{ $: { 'android:scheme': 'discourse', 'android:host': 'auth_redirect' } }]
    });
  });
});

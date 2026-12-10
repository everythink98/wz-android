import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  defaultFeedFilters,
  feedFilterItems,
  feedFilterMenuGroupsFor,
  feedReadingFilterItems
} from '@/domain/forum/feedOptions';
import {
  forumReadOperationIsPublic,
  resolveForumReadPlan,
  type ForumReadOperation,
  type ForumReadSession
} from '@/domain/forum/readPlan';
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
import {
  ALL_CAPABILITY_IDS,
  APP_CAPABILITY_IDS,
  CAPABILITY_FAMILIES,
  RELEASE_CAPABILITY_IDS
} from './capabilities.mjs';
import capabilitiesJson from './capabilities.json';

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

function extractJsxPropNames(sourceFile: ts.SourceFile, componentName: string) {
  const props: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (node.tagName.getText(sourceFile) === componentName) {
        for (const attr of node.attributes.properties) {
          if (ts.isJsxAttribute(attr) && ts.isIdentifier(attr.name)) props.push(attr.name.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return props;
}

function extractDtsTupleLiterals(sourceFile: ts.SourceFile, constName: string) {
  const literals: string[] = [];
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== constName) continue;
      const typeNode = declaration.type;
      const tupleNode =
        typeNode && ts.isTypeOperatorNode(typeNode) && ts.isTupleTypeNode(typeNode.type)
          ? typeNode.type
          : typeNode && ts.isTupleTypeNode(typeNode)
            ? typeNode
            : null;
      if (!tupleNode) continue;
      for (const element of tupleNode.elements) {
        if (ts.isLiteralTypeNode(element) && ts.isStringLiteral(element.literal)) {
          literals.push(element.literal.text);
        }
      }
    }
  }
  return literals;
}

const ALL_READ_OPERATIONS: readonly ForumReadOperation[] = [
  'categories',
  'feed',
  'search',
  'topic',
  'replies',
  'reply',
  'emoji',
  'interaction-config',
  'topic-creation-context',
  'topic-edit-context',
  'user-profile',
  'user-resolution',
  'search-tags',
  'search-users',
  'semantic-search',
  'account-data',
  'level'
];

const ALL_TOPIC_ACTIONS: readonly TopicActionCapability[] = [
  'reply',
  'like',
  'boost',
  'bookmark',
  'edit',
  'delete',
  'vote',
  'manage-poll',
  'upload',
  'pay'
];

describe('capability registry contracts', () => {
  it('keeps JSON, ESM runtime, and TypeScript declaration capability lists identical and valid', () => {
    expect(APP_CAPABILITY_IDS).toEqual(capabilitiesJson.app);
    expect(RELEASE_CAPABILITY_IDS).toEqual(capabilitiesJson.release);
    expect(ALL_CAPABILITY_IDS).toEqual([...capabilitiesJson.app, ...capabilitiesJson.release]);
    expect(new Set(ALL_CAPABILITY_IDS).size).toBe(ALL_CAPABILITY_IDS.length);
    expect(ALL_CAPABILITY_IDS.every((id) => /^[A-Z]+-\d{2}$/.test(id))).toBe(true);
    expect(APP_CAPABILITY_IDS.every((id) => !id.startsWith('RELEASE-'))).toBe(true);
    expect(RELEASE_CAPABILITY_IDS.every((id) => id.startsWith('RELEASE-'))).toBe(true);
    expect(CAPABILITY_FAMILIES.length).toBeGreaterThan(0);

    const dtsFile = parseSourceFile('tests', 'contracts', 'capabilities.d.ts');
    expect(extractDtsTupleLiterals(dtsFile, 'APP_CAPABILITY_IDS')).toEqual(APP_CAPABILITY_IDS);
    expect(extractDtsTupleLiterals(dtsFile, 'RELEASE_CAPABILITY_IDS')).toEqual(RELEASE_CAPABILITY_IDS);
  });

  it('matches docs/product-map.md capability definitions whenever product-map.md is present', () => {
    const productMapPath = path.join(rootDir, 'docs', 'product-map.md');
    if (!existsSync(productMapPath)) return;
    const productMap = readFileSync(productMapPath, 'utf8');
    const capabilitySection = productMap.match(/## 能力清单([\s\S]*?)(?=\r?\n## (?:四|五)站能力矩阵)/)?.[1] ?? '';
    const documentedIds = [...capabilitySection.matchAll(/^\|\s*`([A-Z]+-\d+)`\s*\|/gm)].map((match) => match[1]);
    expect([...new Set(documentedIds)].sort()).toEqual([...ALL_CAPABILITY_IDS].sort());
  });
});

describe('navigation route wiring contracts', () => {
  it('wires every MainTabParamList and RootStackParamList route in AppNavigator and AppRoutes', () => {
    const routeTypesFile = parseSourceFile('src', 'ui', 'navigation', 'appRouteTypes.ts');
    const navigatorFile = parseSourceFile('src', 'app', 'AppNavigator.tsx');
    const routesFile = parseSourceFile('src', 'app', 'AppRoutes.tsx');

    const tabParamKeys = extractTypeLiteralKeys(routeTypesFile, 'MainTabParamList').sort();
    const stackParamKeys = extractTypeLiteralKeys(routeTypesFile, 'RootStackParamList').sort();
    const mountedTabScreens = extractNavigatorScreenNames(navigatorFile, 'Tab').sort();
    const mountedStackScreens = extractNavigatorScreenNames(navigatorFile, 'Stack').sort();

    expect(tabParamKeys.length).toBeGreaterThan(0);
    expect(stackParamKeys.length).toBeGreaterThan(0);
    expect(mountedTabScreens).toEqual(tabParamKeys);
    expect(mountedStackScreens).toEqual(stackParamKeys);

    const appNavigatorProps = new Set(extractJsxPropNames(routesFile, 'AppNavigator'));
    expect(appNavigatorProps.has('FeedRouteComponent')).toBe(true);
    for (const tab of tabParamKeys) {
      if (tab === 'feed') continue;
      const expectedProp = `get${tab[0]!.toUpperCase()}${tab.slice(1)}Route`;
      expect(appNavigatorProps.has(expectedProp)).toBe(true);
    }
    for (const stackRoute of stackParamKeys) {
      if (stackRoute === 'MainTabs') continue;
      const expectedProp = `get${stackRoute}Route`;
      expect(appNavigatorProps.has(expectedProp)).toBe(true);
    }
  });

  it('maps every route name in appNavigation.ts appScreenForRouteName', () => {
    const routeTypesFile = parseSourceFile('src', 'ui', 'navigation', 'appRouteTypes.ts');
    const appNavigationText = readRepoFile('src', 'app', 'appNavigation.ts');
    const tabParamKeys = extractTypeLiteralKeys(routeTypesFile, 'MainTabParamList');
    const stackParamKeys = extractTypeLiteralKeys(routeTypesFile, 'RootStackParamList');

    for (const routeName of [...tabParamKeys, ...stackParamKeys]) {
      if (routeName === 'MainTabs' || routeName === 'feed') continue;
      expect(appNavigationText).toContain(`'${routeName}'`);
    }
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
    for (const source of sourceValues) {
      for (const operation of ALL_READ_OPERATIONS) {
        const disabledPlan = resolveForumReadPlan(source, operation, false);
        expect(disabledPlan).toMatchObject({ state: 'blocked', reason: 'source-disabled' });
      }
    }

    // V2EX is strictly public read-only without cookies.
    for (const operation of ALL_READ_OPERATIONS) {
      const plan = resolveForumReadPlan('v2ex', operation, true);
      if (forumReadOperationIsPublic('v2ex', operation)) {
        expect(plan).toMatchObject({ state: 'ready', lane: 'public', transport: 'native-no-cookie' });
      } else {
        expect(plan).toMatchObject({ state: 'blocked', reason: 'capability-unavailable' });
      }
    }

    // Unauthenticated linux.do and NodeSeek search must never issue scraping requests (transport: 'none').
    for (const source of ['linuxdo', 'nodeseek'] as const satisfies readonly Source[]) {
      expect(resolveForumReadPlan(source, 'feed', true)).toMatchObject({
        state: 'blocked',
        reason: 'identity-pending'
      });
      const anonymousSession: ForumReadSession = {
        source,
        sourceEnabled: true,
        authenticated: false,
        identityKey: '',
        identityTrust: 'confirmed',
        authSurfaceOpen: false,
        sessionEpoch: 1
      };
      expect(resolveForumReadPlan(source, 'search', true, anonymousSession)).toMatchObject({
        state: 'ready',
        lane: 'public',
        transport: 'none',
        cacheScope: 'public:omit'
      });
      expect(resolveForumReadPlan(source, 'feed', true, anonymousSession)).toMatchObject({
        state: 'ready',
        lane: 'public',
        transport: 'native-clearance-only',
        cacheScope: 'public:omit'
      });
      expect(resolveForumReadPlan(source, 'account-data', true, anonymousSession)).toMatchObject({
        state: 'blocked',
        reason: 'login-required'
      });
    }

    // Yaohuo has zero remote public read operations (local categories only when unauthenticated).
    const yaohuoAnonymous: ForumReadSession = {
      source: 'yaohuo',
      sourceEnabled: true,
      authenticated: false,
      identityKey: '',
      identityTrust: 'confirmed',
      authSurfaceOpen: false,
      sessionEpoch: 1
    };
    for (const operation of ALL_READ_OPERATIONS) {
      expect(forumReadOperationIsPublic('yaohuo', operation)).toBe(false);
      if (operation === 'categories') {
        expect(resolveForumReadPlan('yaohuo', operation, true, yaohuoAnonymous)).toMatchObject({
          state: 'ready',
          lane: 'local',
          transport: 'none'
        });
      } else {
        expect(resolveForumReadPlan('yaohuo', operation, true, yaohuoAnonymous)).toMatchObject({
          state: 'blocked',
          reason: 'login-required'
        });
      }
    }
  });

  it('enforces intentional write, session, and notification boundaries per source', () => {
    // V2EX is intentionally public read-only: no session, no notifications, no write actions.
    expect(isSessionSource('v2ex')).toBe(false);
    expect(isNotificationSource('v2ex')).toBe(false);
    expect(isTopicCreationSource('v2ex')).toBe(false);
    for (const action of ALL_TOPIC_ACTIONS) {
      expect(sourceSupportsTopicAction('v2ex', action)).toBe(false);
    }

    // All managed-session sources support topic creation, replies, and notifications.
    expect(sessionSources).toEqual(notificationSources);
    for (const source of sessionSources) {
      expect(isTopicCreationSource(source)).toBe(true);
      expect(sourceSupportsTopicAction(source, 'reply')).toBe(true);
    }

    // Unconfirmed upstream mutations stay deliberately omitted.
    expect(sourceSupportsTopicAction('nodeseek', 'delete')).toBe(false);
    expect(sourceSupportsTopicAction('yaohuo', 'edit')).toBe(false);
  });
});

describe('Android manifest and plugin third-party intentFilter guard', () => {
  const forbiddenForumHosts = ['linux.do', 'nodeseek.com', 'v2ex.com', 'yaohuo.me', 'sov2ex.com', 'google.com'];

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
      const content = readRepoFile('plugins', file);
      for (const host of forbiddenForumHosts) {
        expect(content.toLowerCase()).not.toContain(host);
      }
      if (file === 'withDiscourseAuthRedirect.js') {
        expect(content).not.toMatch(/autoVerify/i);
        expect(content).not.toMatch(/['"`]https?['"`]/i);
        expect(content).not.toMatch(/https?:\/\//i);
        continue;
      }
      expect(content).not.toMatch(/intent-?filter/i);
    }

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
            modResults: {
              manifest: {
                application: {
                  activity: {
                    $: Record<string, string>;
                    'intent-filter': {
                      $?: Record<string, string>;
                      action?: { $: Record<string, string> }[];
                      category?: { $: Record<string, string> }[];
                      data?: { $: Record<string, string> }[];
                    }[];
                  }[];
                }[];
              };
            };
          }) => Promise<{
            modResults: {
              manifest: {
                application: {
                  activity: {
                    'intent-filter': {
                      $?: Record<string, string>;
                      action?: { $: Record<string, string> }[];
                      category?: { $: Record<string, string> }[];
                      data?: { $: Record<string, string> }[];
                    }[];
                  }[];
                }[];
              };
            };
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

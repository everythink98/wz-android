import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { analyzeArchitecture, findReverseImpact, ROOT_MODULES } from '../../scripts/check-architecture.mjs';

const temporaryRoots = [];

function architectureFixture(files, projectFiles = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'wz-architecture-'));
  temporaryRoots.push(root);
  const srcDir = path.join(root, 'src');
  for (const moduleName of ROOT_MODULES) mkdirSync(path.join(srcDir, moduleName), { recursive: true });
  for (const [relativeFile, source] of Object.entries(files)) {
    const filePath = path.join(srcDir, relativeFile);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, source);
  }
  for (const [relativeFile, source] of Object.entries(projectFiles)) {
    const filePath = path.join(root, relativeFile);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, source);
  }
  return srcDir;
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { force: true, recursive: true });
});

test('runs the CLI through its physical path and a directory link and reports architecture violations', () => {
  const src = architectureFixture({ 'domain/model.ts': 'export const value = 1;' });
  const project = path.dirname(src);
  const scripts = path.resolve(import.meta.dirname, '../../scripts');
  const linked = path.join(project, 'linked-scripts');
  symlinkSync(scripts, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const run = (dir) =>
    spawnSync(process.execPath, [path.join(dir, 'check-architecture.mjs')], { cwd: project, encoding: 'utf8' });
  for (const dir of [scripts, linked]) {
    const result = run(dir);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Architecture check passed \(1 modules\)/);
  }
  writeFileSync(path.join(src, 'domain/model.ts'), "import '@/features/feed/screen';");
  mkdirSync(path.join(src, 'features/feed'), { recursive: true });
  writeFileSync(path.join(src, 'features/feed/screen.ts'), 'export const screen = 1;');
  for (const dir of [scripts, linked]) {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /domain\/model\.ts/);
  }
});

test('accepts the dependency direction and same-feature imports', () => {
  const srcDir = architectureFixture({
    'domain/model.ts': 'export type Model = { id: string };',
    'platform/storage.ts': "import type { Model } from '@/domain/model'; export type Stored = Model;",
    'sources/discourse/client.ts': "import type { Stored } from '@/platform/storage'; export type Client = Stored;",
    'sources/linuxdo/reader.ts': "import type { Client } from '@/sources/discourse/client'; export type Read = Client;",
    'sources/readGateway.ts': "import type { Read } from '@/sources/linuxdo/reader'; export type GatewayRead = Read;",
    'ui/card.ts': "import type { Model } from '@/domain/model'; export type Card = Model;",
    'features/feed/screen.ts':
      "import type { GatewayRead } from '@/sources/readGateway'; import type { Card } from '@/ui/card'; export type Feed = GatewayRead & Card;",
    'features/feed/controller.ts': "import type { Feed } from './screen'; export type Controller = Feed;",
    'app/root.ts': "import type { Controller } from '@/features/feed/controller'; export type Root = Controller;"
  });

  assert.deepEqual(analyzeArchitecture(srcDir).issues, []);
});

test('rejects reverse, cross-feature, and cross-provider imports', () => {
  const srcDir = architectureFixture({
    'platform/storage.ts': 'export const storage = true;',
    'domain/model.ts': "import { storage } from '@/platform/storage'; export const model = storage;",
    'features/search/controller.ts': 'export const search = true;',
    'features/feed/controller.ts': "import { search } from '@/features/search/controller'; export const feed = search;",
    'sources/nodeseek/reader.ts': 'export const read = true;',
    'sources/linuxdo/reader.ts': "import { read } from '@/sources/nodeseek/reader'; export { read };"
  });
  const codes = analyzeArchitecture(srcDir).issues.map((issue) => issue.code);

  assert.ok(codes.includes('dependency-direction'));
  assert.ok(codes.includes('cross-feature'));
  assert.ok(codes.includes('cross-provider'));
});

test('rejects network I/O globals in domain models', () => {
  const srcDir = architectureFixture({
    'domain/notification.ts':
      'export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>; export const load = () => fetch("/");'
  });

  assert.ok(analyzeArchitecture(srcDir).issues.some((issue) => issue.code === 'domain-io'));
});

test('distinguishes local names and record fields from global network references', () => {
  const srcDir = architectureFixture({
    'domain/fields.ts': 'type Stats = { fetch: number }; export const count = (record: Stats) => record.fetch;',
    'domain/local.ts': 'export const double = (fetch: number) => fetch * 2;',
    'domain/shadow.ts': 'export const count = (window: { fetch: number }) => window.fetch;',
    'domain/record.ts': 'export const count = ({ fetch: value }: Record<string, number>) => value;',
    'domain/client.ts': 'export const request = globalThis.fetch;',
    'domain/destructure.ts': 'const { fetch } = globalThis; export { fetch };',
    'domain/globals.ts': 'export const transport = { fetch };'
  });
  const errors = analyzeArchitecture(srcDir).issues.filter((issue) => issue.code === 'domain-io');
  assert.deepEqual(errors.map(({ message }) => message.split(' ')[0]).sort(), [
    'domain/client.ts',
    'domain/destructure.ts',
    'domain/globals.ts'
  ]);
});

test('checks both directions of a dependency that crosses a CommonJS module', () => {
  const srcDir = architectureFixture({
    'domain/identity.cjs': "module.exports = require('@/ui/card');",
    'ui/card.ts': "import identity from '@/domain/identity.cjs'; export const card = identity;"
  });
  const { issues } = analyzeArchitecture(srcDir);
  assert.ok(issues.some((issue) => issue.code === 'dependency-direction'));
  assert.ok(issues.some((issue) => issue.code === 'cycle'));
});

test('rejects feature WebViews that can clear process-global browser state', () => {
  const srcDir = architectureFixture({
    'ui/safe-webview.tsx':
      "import { WebView } from 'react-native-webview'; export const Safe = () => <><WebView /><WebView incognito={false} /></>;",
    'ui/unsafe-webview.tsx':
      "import { WebView as PrivateWebView } from 'react-native-webview'; const enabled = true; export const Unsafe = () => <><PrivateWebView incognito /><PrivateWebView incognito={enabled} /><PrivateWebView {...{ incognito: enabled }} /></>;"
  });
  const issues = analyzeArchitecture(srcDir).issues.filter((issue) => issue.code === 'global-webview-state-owner');

  assert.equal(issues.length, 3);
  assert.ok(issues.every((issue) => issue.message.includes('ui/unsafe-webview.tsx')));
});

test('rejects process-global WebView cleanup calls in production TypeScript', () => {
  const srcDir = architectureFixture({
    'ui/safe-cleanup.ts': 'export const keepLocal = (view: any) => view.clearCache(false);',
    'ui/unsafe-cleanup.ts':
      'export const clearShared = (manager: any, view: any, enabled: boolean) => { manager.removeAllCookies(); manager.removeSessionCookies(); manager.deleteAllData(); view.clearCache(enabled); };'
  });
  const issues = analyzeArchitecture(srcDir).issues.filter((issue) => issue.code === 'global-webview-state-owner');

  assert.equal(issues.length, 4);
  assert.ok(issues.every((issue) => issue.message.includes('ui/unsafe-cleanup.ts')));
});

test('rejects process-global WebView cleanup in tracked Android plugins', () => {
  const srcDir = architectureFixture(
    {},
    {
      'plugins/safe.js': 'cookieManager.setCookie(url, expired);',
      'plugins/android/unsafe.kt':
        'cookieManager.removeAllCookies(null); cookieManager.removeSessionCookies(null); webStorage.deleteAllData(); webView.clearCache(true);'
    }
  );
  const issues = analyzeArchitecture(srcDir).issues.filter((issue) => issue.code === 'global-webview-state-owner');

  assert.equal(issues.length, 4);
  assert.ok(issues.every((issue) => issue.message.includes('plugins/android/unsafe.kt')));
});

test('rejects Java cleanup and added patch calls while accepting removed lines and context', () => {
  const srcDir = architectureFixture(
    {},
    {
      'modules/sample/Unsafe.java': 'cookies.removeAllCookies(null);',
      'patches/example+1.0.0.patch': [
        '--- a/example.java',
        '+++ b/example.java',
        '@@ -1,2 +1,2 @@',
        '-cookies.removeSessionCookies(null);',
        ' web.clearCache(true);',
        '+storage.deleteAllData();'
      ].join('\n')
    }
  );
  const issues = analyzeArchitecture(srcDir).issues.filter((issue) => issue.code === 'global-webview-state-owner');
  assert.equal(issues.length, 2);
  assert.ok(issues.some((issue) => issue.message.includes('modules/sample/Unsafe.java')));
  assert.ok(issues.some((issue) => issue.message.includes('patches/example+1.0.0.patch')));
});

test('rejects process-global cleanup in local native modules without scanning generated builds', () => {
  const srcDir = architectureFixture(
    {},
    {
      'modules/forum-platform/android/src/main/java/Unsafe.kt': 'webStorage.deleteAllData();',
      'modules/forum-platform/android/build/generated/Cache.kt': 'webStorage.deleteAllData();'
    }
  );
  const issues = analyzeArchitecture(srcDir).issues.filter((issue) => issue.code === 'global-webview-state-owner');
  assert.equal(issues.length, 1);
  assert.ok(issues[0].message.includes('modules/forum-platform/android/src/main/java/Unsafe.kt'));
});

test('rejects invalid source roots and barrel files', () => {
  const srcDir = architectureFixture({
    'domain/index.ts': 'export const model = true;',
    'legacy/file.ts': 'export const legacy = true;',
    'root.ts': 'export const root = true;'
  });
  rmSync(path.join(srcDir, 'ui'), { recursive: true });
  const codes = analyzeArchitecture(srcDir).issues.map((issue) => issue.code);

  assert.ok(codes.includes('missing-root'));
  assert.ok(codes.includes('root-file'));
  assert.ok(codes.includes('unexpected-root'));
  assert.ok(codes.includes('barrel'));
});

test('enforces relative imports inside an owner and aliases across owners', () => {
  const srcDir = architectureFixture({
    'features/feed/screen.ts': 'export type Feed = { id: string };',
    'features/feed/controller.ts': "import type { Feed } from '@/features/feed/screen'; export type Controller = Feed;",
    'features/search/controller.ts': "import type { Feed } from '../feed/screen'; export type SearchController = Feed;"
  });

  assert.equal(analyzeArchitecture(srcDir).issues.filter((issue) => issue.code === 'import-style').length, 2);
});

test('detects dependency cycles', () => {
  const srcDir = architectureFixture({
    'domain/left.ts': "import type { Right } from './right'; export type Left = Right;",
    'domain/right.ts': "import type { Left } from './left'; export type Right = Left;"
  });

  assert.equal(analyzeArchitecture(srcDir).issues.filter((issue) => issue.code === 'cycle').length, 1);
});

test('resolves Metro platform files before generic modules', () => {
  const srcDir = architectureFixture({
    'domain/left.ts': "import type { Right } from './right'; export type Left = Right;",
    'domain/right.ts': 'export type Right = { id: string };',
    'domain/right.android.ts': "import type { Left } from './left'; export type Right = Left;"
  });

  assert.equal(analyzeArchitecture(srcDir).issues.filter((issue) => issue.code === 'cycle').length, 1);
});

test('accepts the declarative app composition contract', () => {
  const srcDir = architectureFixture(
    {
      'app/AppComposition.tsx':
        "import { AppRoutes } from './AppRoutes'; import { useAppRuntime } from './useAppRuntime'; export const AppComposition = () => useAppRuntime() && AppRoutes;",
      'app/AppRoutes.tsx':
        "import { AppNavigator } from './AppNavigator'; import { FeedRoute } from '@/features/feed/FeedRoute'; import { NotificationsRoute } from '@/features/notifications/NotificationRoute'; export const AppRoutes = [AppNavigator, FeedRoute, NotificationsRoute];",
      'app/AppNavigator.tsx': "import { Nav } from '@/ui/Nav'; export const AppNavigator = Nav;",
      'app/useAppRuntime.ts':
        "import { useMemo } from 'react'; import type { FeedRouteRuntimeValue } from '@/features/feed/FeedRoute'; export const useAppRuntime = (): FeedRouteRuntimeValue => useMemo(() => true, []);",
      'features/feed/FeedRoute.tsx': 'export type FeedRouteRuntimeValue = boolean; export const FeedRoute = true;',
      'features/notifications/NotificationRoute.tsx': 'export const NotificationsRoute = true;',
      'ui/Nav.ts': 'export const Nav = true;'
    },
    {
      'App.tsx':
        "import { QueryClientProvider } from '@tanstack/react-query'; import { AppComposition } from '@/app/AppComposition'; import { appQueryClient } from '@/platform/query/serverState'; export default function App() { return <QueryClientProvider client={appQueryClient}><AppComposition /></QueryClientProvider>; }"
    }
  );

  assert.deepEqual(analyzeArchitecture(srcDir).issues, []);
});

test('rejects state and fine-grained dependencies in the app composition chain', () => {
  const srcDir = architectureFixture(
    {
      'app/AppComposition.tsx':
        "import { useTopicController } from '@/features/topic/useTopicController'; export const AppComposition = useTopicController;",
      'app/AppRoutes.tsx':
        "import { FeedScreen } from '@/features/feed/FeedScreen'; export const AppRoutes = FeedScreen;",
      'app/AppNavigator.tsx':
        "import { TopicRoute } from '@/features/topic/TopicRoute'; export const AppNavigator = TopicRoute;",
      'app/useAppRuntime.tsx':
        "import { useRef } from 'react'; import { FeedRoute } from '@/features/feed/FeedRoute'; import { FeedScreen } from '@/features/feed/FeedScreen'; export const useAppRuntime = () => useRef([FeedRoute, FeedScreen]);",
      'app/useAppTheme.ts':
        "import type { FeedRouteRuntimeValue } from '@/features/feed/FeedRoute'; export type Theme = FeedRouteRuntimeValue;",
      'features/feed/FeedScreen.tsx': 'export const FeedScreen = true;',
      'features/topic/TopicRoute.tsx': 'export const TopicRoute = true;',
      'features/topic/useTopicController.ts': 'export const useTopicController = true;'
    },
    {
      'App.tsx':
        "import { useState } from 'react'; import { FeedScreen } from '@/features/feed/FeedScreen'; export default function App() { return useState(FeedScreen); }"
    }
  );
  const codes = analyzeArchitecture(srcDir).issues.map((issue) => issue.code);

  assert.ok(codes.includes('app-root-state-hook'));
  assert.ok(codes.includes('app-root-import'));
  assert.ok(codes.includes('app-composition-import'));
  assert.ok(codes.includes('app-routes-import'));
  assert.ok(codes.includes('app-navigator-feature'));
  assert.ok(codes.includes('app-runtime-state-hook'));
  assert.ok(codes.includes('app-runtime-route-value-import'));
  assert.ok(codes.includes('app-runtime-presentation-import'));
  assert.ok(codes.includes('app-theme-feature-import'));
});

test('rejects Screen props projection and raw account state escape', () => {
  const srcDir = architectureFixture({
    'features/more/MoreScreen.tsx': 'export const MoreScreen = () => null;',
    'features/more/MoreRoute.tsx':
      "import type { ComponentProps } from 'react'; import { MoreScreen } from './MoreScreen'; export type MoreRouteRuntimeValue = ComponentProps<typeof MoreScreen>;",
    'app/accountConsumer.ts': 'export const readSession = (accountRuntime: any) => accountRuntime.session;',
    'features/account/useAccountRuntime.ts':
      'export function useAccountRuntime() { const webViewRef = {}; return { read: { readGateway: {}, updateLinuxDoSession() {} }, hosts: { closePanels() {}, webViewRef: webViewRef } }; }'
  });
  const codes = analyzeArchitecture(srcDir).issues.map((issue) => issue.code);

  assert.ok(codes.includes('route-runtime-screen-projection'));
  assert.ok(codes.includes('raw-account-session'));
  assert.ok(codes.includes('account-runtime-groups'));
  assert.ok(codes.includes('raw-account-read-capability'));
  assert.ok(codes.includes('raw-account-host-capability'), JSON.stringify(codes));
});

test('rejects Account capability group aliases, spreads, and nested raw state', () => {
  const srcDir = architectureFixture({
    'features/account/useAccountRuntime.ts':
      'export function useAccountRuntime() { const read = { readGateway: {} }; const session = {}; return { read, write: { ensureWritableSession() {}, ...session }, center: { account: { sessionRef: {} } }, hosts: { ...session } }; }'
  });
  const codes = analyzeArchitecture(srcDir).issues.map((issue) => issue.code);

  assert.ok(codes.includes('raw-account-read-capability'));
  assert.ok(codes.includes('raw-account-write-capability'));
  assert.ok(codes.includes('raw-account-center-capability'));
  assert.ok(codes.includes('raw-account-host-capability'));
});

test('keeps startup recovery presentation in the Account host capability', () => {
  const allowed = architectureFixture({
    'features/account/useAccountRuntime.ts':
      'export function useAccountRuntime() { return { read: {}, write: {}, center: {}, hosts: { startupRecovery: null } }; }'
  });
  assert.deepEqual(analyzeArchitecture(allowed).issues, []);
  const rejected = architectureFixture({
    'features/account/useAccountRuntime.ts':
      'export function useAccountRuntime() { return { read: { sessionRestoreError: "failed", retrySessionRestore() {} }, write: {}, center: {}, hosts: {} }; }'
  });
  assert.ok(analyzeArchitecture(rejected).issues.some((issue) => issue.code === 'raw-account-read-capability'));
});

test('keeps Store access in Account center and detects raw state in local projections', () => {
  const runtime = (declaration, center) =>
    architectureFixture({
      'features/account/useAccountRuntime.ts': `export function useAccountRuntime() {
      ${declaration}
      return { read: {}, write: {}, center: { ${center} }, hosts: {} };
    }`
    });
  assert.deepEqual(analyzeArchitecture(runtime('const { access: store } = useStoreAccess();', 'store')).issues, []);
  for (const [declaration, center] of [
    ['const store = { session: {} };', 'store'],
    ['const store = { session: {} } as const;', 'store'],
    ['const access = { sessionRef: {} };', 'store: access'],
    ['const access = { sessionRef: {} } satisfies StoreAccess;', 'store: (access as StoreAccess)'],
    ['const access = { ensure() {} }; const store = access;', 'store'],
    ['const store = { ...internal };', 'store']
  ]) {
    assert.ok(
      analyzeArchitecture(runtime(declaration, center)).issues.some(
        (issue) => issue.code === 'raw-account-center-capability'
      ),
      declaration
    );
  }
});

test('restricts Store credentials, authorization and order journal to their production owners', () => {
  const modules = {
    'platform/storage/storeCredentials.ts':
      "import * as vault from 'expo-secure-store'; export const read = vault.getItemAsync;",
    'platform/storage/storeOrderJournal.ts':
      "import { requireNativeModule } from 'expo'; export const reserve = requireNativeModule('StoreOrderJournal').replace;",
    'sources/linuxdo/storeOrders.ts': "import { reserve } from '@/platform/storage/storeOrderJournal';",
    'sources/storeAuthorization.ts':
      "import { read } from '@/platform/storage/storeCredentials'; export const authorize = () => read();",
    'features/account/useStoreAccess.ts': "import { authorize } from '@/sources/storeAuthorization';",
    'sources/storeAuthorization.test.ts': "import { read } from '@/platform/storage/storeCredentials';",
    'domain/store/store.ts': 'export type Product = { id: string };',
    'features/store/StoreRoute.tsx': 'export const StoreRoute = () => null;',
    'features/store/StoreRouteRuntime.tsx': 'export const Provider = () => null;',
    'app/AppRoutes.tsx':
      "import { StoreRoute } from '@/features/store/StoreRoute'; import { Provider } from '@/features/store/StoreRouteRuntime';"
  };
  assert.deepEqual(analyzeArchitecture(architectureFixture(modules)).issues, []);
  const insecureJournal = architectureFixture({
    ...modules,
    'platform/storage/storeOrderJournal.ts':
      "import * as vault from 'expo-secure-store'; export const reserve = vault.setItemAsync;"
  });
  assert.ok(analyzeArchitecture(insecureJournal).issues.some((issue) => issue.code === 'storage-owner-boundary'));
  const rejected = architectureFixture({
    ...modules,
    'features/store/checkout.ts': "export { read } from '@/platform/storage/storeCredentials';",
    'features/account/read.ts': "const raw = require('@/platform/storage/storeOrderJournal');",
    'app/authorize.ts': "const start = () => import('@/sources/storeAuthorization');",
    'domain/store/commerce.ts': 'export type Order = { [key: string]: unknown };'
  });
  assert.deepEqual(
    analyzeArchitecture(rejected)
      .issues.map(({ code, message }) => [message.split(' ')[0], code])
      .sort(),
    [
      ['app/authorize.ts', 'store-owner-boundary'],
      ['domain/store/commerce.ts', 'no-untyped-domain-models'],
      ['features/account/read.ts', 'store-owner-boundary'],
      ['features/store/checkout.ts', 'store-owner-boundary']
    ]
  );
});

test('reserves the native Store order journal for its storage owner even through aliased loaders', () => {
  const bypasses = [
    "import { requireNativeModule } from 'expo'; requireNativeModule('StoreOrderJournal');",
    "import { requireNativeModule as load } from 'expo'; const name = 'StoreOrderJournal'; load(name);",
    "import * as Expo from 'expo-modules-core'; Expo.requireOptionalNativeModule('StoreOrderJournal');",
    "const { requireNativeModule: load } = require('expo'); load('StoreOrderJournal');",
    "require('expo')['requireNativeModule']('StoreOrderJournal');",
    "import { NativeModules as native } from 'react-native'; native['StoreOrderJournal'].read('1');",
    "const { StoreOrderJournal: journal } = globalThis.expo.modules; journal.read('1');",
    "const k='StoreOrderJournal'; let orders: unknown; ({ [k]: orders } = globalThis.expo.modules);",
    'let direct: unknown; ({modules: { StoreOrderJournal: direct }} = globalThis.expo);',
    'let StoreOrderJournal: unknown; ({StoreOrderJournal} = globalThis.expo.modules);',
    "import { requireNativeModule } from 'expo'; enum Modules {Orders='StoreOrderJournal'} requireNativeModule(Modules.Orders);",
    "import { requireNativeModule } from 'expo'; const enum Names {Orders='StoreOrderJournal'} requireNativeModule(Names['Orders']);",
    'global.expo.modules.StoreOrderJournal.replace();',
    "const { modules: { StoreOrderJournal: journal } } = globalThis.expo; journal.read('11');",
    "import { requireNativeModule } from 'expo'; const moduleName='StoreOrderJournal'; const name=moduleName; requireNativeModule(name);"
  ];
  const files = Object.fromEntries(bypasses.map((body, index) => [`features/store/bypass${index}.ts`, body]));
  const fixture = architectureFixture(
    {
      ...files,
      'features/store/fixture.test.ts': bypasses[0],
      'platform/storage/storeOrderJournal.ts': bypasses[1],
      'features/store/safe.ts': [
        "import { requireNativeModule as load } from 'expo'; load('OtherModule');",
        "function requireNativeModule(name: string) { return name; } requireNativeModule('StoreOrderJournal');",
        "let value: unknown; const local = {StoreOrderJournal:'example'}; ({StoreOrderJournal: value} = local);",
        'const hasKey = { StoreOrderJournal: globalThis.expo.modules }; console.log(hasKey);',
        "const example = { StoreOrderJournal: 'example' }; console.log(example.StoreOrderJournal);"
      ].join('\n')
    },
    { 'App.tsx': bypasses[0] }
  );
  assert.deepEqual(
    analyzeArchitecture(fixture)
      .issues.map(({ code, message }) => [message.split(' ')[0], code])
      .sort(),
    ['App.tsx', ...Object.keys(files)].sort().map((file) => [file, 'store-owner-boundary'])
  );
});

test('checks the native order journal at the app entry and through local exports and computed keys (STORE-04)', () => {
  const direct = "import { requireNativeModule } from 'expo'; requireNativeModule('StoreOrderJournal');";
  const fixture = architectureFixture(
    {
      'features/store/bridge.ts':
        "export { requireNativeModule as native } from 'expo'; export const key = 'StoreOrderJournal';",
      'features/store/relay.ts': "export { native as load } from './bridge';",
      'features/store/reexport.ts': "import { native } from './bridge'; native('StoreOrderJournal');",
      'features/store/renamed.ts': "import { load as get } from './relay'; get('StoreOrderJournal');",
      'features/store/namespace.ts': "import * as bridge from './bridge'; bridge.native('StoreOrderJournal');",
      'features/store/namespaceKey.ts':
        "import * as bridge from './bridge'; const key = 'native'; bridge[key]('StoreOrderJournal');",
      'features/store/computed.ts':
        "import * as Expo from 'expo'; const key = 'requireNativeModule'; Expo[key]('StoreOrderJournal');",
      'features/store/destructure.ts': "const { ['StoreOrderJournal']: journal } = globalThis.expo.modules;",
      'features/store/nested.ts':
        "import { key } from './bridge'; const { modules: { [key]: journal } } = globalThis.expo;",
      'features/store/safe.ts': [
        "import { native } from './bridge'; native('OtherModule');",
        "const key = 'StoreOrderJournal'; const { [key]: local } = { StoreOrderJournal: 'local' };",
        "const Expo = { requireNativeModule: (name: string) => name }; const prop='requireNativeModule'; Expo[prop](key);"
      ].join('\n')
    },
    { 'package.json': JSON.stringify({ main: 'index.ts' }), 'index.ts': direct, 'App.tsx': direct }
  );
  assert.deepEqual(
    analyzeArchitecture(fixture)
      .issues.map(({ code, message }) => [message.split(' ')[0], code])
      .sort(),
    [
      'App.tsx',
      'features/store/computed.ts',
      'features/store/destructure.ts',
      'features/store/namespace.ts',
      'features/store/namespaceKey.ts',
      'features/store/nested.ts',
      'features/store/reexport.ts',
      'features/store/renamed.ts',
      'index.ts'
    ].map((file) => [file, 'store-owner-boundary'])
  );
});

test('tracks native loaders and order names across namespace, wildcard and CommonJS imports (STORE-04)', () => {
  const bypasses = {
    'namespaced.ts': "import * as b from './bridge'; b.native(b.key);",
    'destructure.ts': "import * as b from './bridge'; const { [b.key]: orders } = globalThis.expo.modules;",
    'wildcard.ts': "import { requireNativeModule as load } from './all'; load('StoreOrderJournal');",
    'wildcardNamespace.ts': "import * as Expo from './all'; Expo.requireNativeModule('StoreOrderJournal');",
    'common.ts': "const b = require('./bridge'); b.native('StoreOrderJournal');",
    'commonKey.ts': "const b = require('./bridge'); b.native(b.key);",
    'commonDestructure.ts': "const { native: get, key } = require('./bridge'); get(key);",
    'commonWildcard.ts': "require('./all').requireNativeModule('StoreOrderJournal');"
  };
  const files = {
    ...bypasses,
    'bridge.ts': "export { requireNativeModule as native } from 'expo'; export const key = 'StoreOrderJournal';",
    'all.ts': "export * from 'expo';",
    'shadow.ts': "export * from 'expo'; export const requireNativeModule = (name: string) => name;",
    'safe.ts': [
      "import { requireNativeModule } from './shadow'; requireNativeModule('StoreOrderJournal');",
      "const local = { native: (name: string) => name, key: 'StoreOrderJournal' }; local.native(local.key);",
      "function localRequire(require: (path: string) => typeof local) { const b = require('./bridge'); b.native(b.key); }"
    ].join('\n')
  };
  const src = architectureFixture(
    Object.fromEntries(Object.entries(files).map(([name, body]) => [`features/store/${name}`, body]))
  );
  assert.deepEqual(
    analyzeArchitecture(src)
      .issues.map(({ code, message }) => [message.split(' ')[0], code])
      .sort(),
    Object.keys(bypasses)
      .map((file) => [`features/store/${file}`, 'store-owner-boundary'])
      .sort()
  );
});

test('follows CommonJS exports and TypeScript instantiation expressions to the native order loader (STORE-04)', () => {
  const bypasses = {
    'named.ts': "const { load } = require('./bridge'); load('StoreOrderJournal');",
    'whole.ts': "const loader = require('./defaultLoader'); loader('StoreOrderJournal');",
    'forwarded.ts': "const b = require('./forward'); b.load(b.key);",
    'object.ts': "const { load } = require('./objectLoader'); load('StoreOrderJournal');",
    'objectNamed.ts': "const { load } = require('./explicitObject'); load('StoreOrderJournal');",
    'member.cjs': "const bridge = require('./bridge'); bridge.load(bridge.key);",
    'esNamed.ts': "import { load } from './bridge'; load('StoreOrderJournal');",
    'direct.cjs': "require('./defaultLoader')('StoreOrderJournal');",
    'typed.ts':
      "import { requireNativeModule } from 'expo'; const loader = requireNativeModule<unknown>; loader('StoreOrderJournal');"
  };
  const files = {
    ...bypasses,
    'bridge.cjs': "exports.load = require('expo').requireNativeModule; module.exports.key = 'StoreOrderJournal';",
    'defaultLoader.cjs': "module.exports = require('expo').requireNativeModule;",
    'forward.cjs': "module.exports = require('./bridge');",
    'objectLoader.cjs': "const load = require('expo').requireNativeModule; module.exports = { load };",
    'explicitObject.cjs': "module.exports = { load: require('expo').requireNativeModule };",
    'local.cjs': 'exports.load = (name) => name;',
    'shadow.cjs': "const module = {}; module.exports = require('expo').requireNativeModule;",
    'shadowExports.cjs': "const exports = {}; exports.load = require('expo').requireNativeModule;",
    'safe.ts': [
      "require('./local').load('StoreOrderJournal');",
      "require('./shadow')('StoreOrderJournal');",
      "require('./shadowExports').load('StoreOrderJournal');",
      "require('./defaultLoader')('AnotherModule');",
      "const local = <T>(name: string) => name; const loader = local<unknown>; loader('StoreOrderJournal');"
    ].join('\n')
  };
  const src = architectureFixture(
    Object.fromEntries(Object.entries(files).map(([name, body]) => [`features/store/${name}`, body]))
  );
  assert.deepEqual(
    analyzeArchitecture(src)
      .issues.map(({ code, message }) => [message.split(' ')[0], code])
      .sort(),
    Object.keys(bypasses)
      .map((file) => [`features/store/${file}`, 'store-owner-boundary'])
      .sort()
  );
});

test('stops following circular CommonJS exports without identifying a native loader (STORE-04)', () => {
  const src = architectureFixture({
    'features/store/cycleA.cjs': "module.exports = require('./cycleB');",
    'features/store/cycleB.cjs': "module.exports = require('./cycleA');",
    'features/store/consumer.ts': "require('./cycleA').load('StoreOrderJournal');"
  });
  assert.deepEqual(
    analyzeArchitecture(src).issues.map(({ code }) => code),
    ['cycle']
  );
});

test('applies Store dependencies to the declared root entry as well as source modules (STORE-04)', () => {
  const src = architectureFixture(
    { 'platform/storage/storeOrderJournal.ts': 'export const read = () => [];' },
    {
      'package.json': JSON.stringify({ main: './startup.ts' }),
      'startup.ts': "import '@/platform/storage/storeOrderJournal'; import 'expo-secure-store';"
    }
  );
  assert.deepEqual(
    analyzeArchitecture(src)
      .issues.map(({ code }) => code)
      .sort(),
    ['storage-owner-boundary', 'store-owner-boundary']
  );
});

test('keeps a single app dialog host and rejects native and browser alert shortcuts', () => {
  const modules = {
    'ui/controls/appDialog.ts': 'export function attachDialogHost() {}',
    'ui/controls/AppDialogHost.tsx':
      "import { attachDialogHost } from './appDialog'; export const AppDialogHost = () => attachDialogHost();",
    'app/AppComposition.tsx':
      "import { AppDialogHost as Host } from '@/ui/controls/AppDialogHost'; export const AppFrame = () => <Host />;",
    'ui/controls/status.tsx':
      "import type { AlertButton } from 'react-native'; export const Status = () => <Text accessibilityRole='alert' />;",
    'ui/controls/dialog.test.ts': "import { Alert } from 'react-native';"
  };
  assert.deepEqual(analyzeArchitecture(architectureFixture(modules)).issues, []);
  const namespaceHost = architectureFixture({
    ...modules,
    'app/AppComposition.tsx':
      "import * as Dialogs from '@/ui/controls/AppDialogHost'; export const AppFrame = () => <><Dialogs.AppDialogHost /><Dialogs.AppDialogHost /></>;"
  });
  assert.ok(analyzeArchitecture(namespaceHost).issues.some((issue) => issue.code === 'single-dialog-host'));
  const rejected = architectureFixture({
    ...modules,
    'app/AppComposition.tsx':
      "import { AppDialogHost as Host } from '@/ui/controls/AppDialogHost'; export const AppFrame = () => <><Host /><Host /></>;",
    'features/feed/extra.tsx':
      "import { AppDialogHost as Another } from '@/ui/controls/AppDialogHost'; export const Screen = () => <Another />;",
    'features/topic/other.ts': "import { attachDialogHost as bind } from '@/ui/controls/appDialog'; bind();",
    'ui/native.ts': "import { Alert as Message } from 'react-native'; Message.alert('test');",
    'ui/namespace.ts': "import * as RN from 'react-native'; RN.Alert.alert('test');",
    'ui/require.ts': "const { Alert: Notify } = require('react-native');",
    'ui/web.ts': "window.alert('test');"
  });
  assert.deepEqual(
    analyzeArchitecture(rejected)
      .issues.map(({ code, message }) => [message.split(' ')[0], code])
      .sort(),
    [
      ['app/AppComposition.tsx', 'single-dialog-host'],
      ['features/feed/extra.tsx', 'single-dialog-host'],
      ['features/topic/other.ts', 'single-dialog-host'],
      ['ui/namespace.ts', 'app-dialog-required'],
      ['ui/native.ts', 'app-dialog-required'],
      ['ui/require.ts', 'app-dialog-required'],
      ['ui/web.ts', 'app-dialog-required']
    ]
  );
});

test('rejects React Native Alert subpaths and global alerts without flagging local bindings', () => {
  const src = architectureFixture({
    'ui/aliased.ts': "import Notice from 'react-native/Libraries/Alert/Alert'; Notice.alert('test');",
    'ui/required.ts': "const Notice = require('react-native/Libraries/Alert/Alert.js');",
    'ui/imported.ts': "import { report as alert } from './local'; alert('local');",
    'ui/local.ts': 'export function report(alert: () => void) { alert(); }',
    'ui/own.ts': 'const alert = () => 42; alert();',
    'ui/global.ts': "function send(alert: () => void) { alert(); } alert('global');",
    'ui/shadow.ts': 'function report(window: { alert(): void }) { window.alert(); }'
  });
  assert.deepEqual(
    analyzeArchitecture(src)
      .issues.map(({ code, message }) => [message.split(' ')[0], code])
      .sort(),
    [
      ['ui/aliased.ts', 'app-dialog-required'],
      ['ui/global.ts', 'app-dialog-required'],
      ['ui/required.ts', 'app-dialog-required']
    ]
  );
});

test('allows the notification fetcher without exposing shared Account transports', () => {
  const allowed = architectureFixture({
    'features/account/useAccountRuntime.ts':
      'export function useAccountRuntime() { return { read: { notificationFetcher() {} }, write: {}, center: {}, hosts: {} }; }'
  });
  assert.deepEqual(analyzeArchitecture(allowed).issues, []);
  for (const capability of ['fetcher', 'forumFetchWithWebViewFallback', 'nodeSeekFetchWithWebViewFallback']) {
    const rejected = architectureFixture({
      'features/account/useAccountRuntime.ts': `export function useAccountRuntime() { return { read: { ${capability}() {} }, write: {}, center: {}, hosts: {} }; }`
    });
    assert.ok(analyzeArchitecture(rejected).issues.some((issue) => issue.code === 'raw-account-read-capability'));
  }
});

test('keeps NodeImage credential ensure in the Account write capability', () => {
  const srcDir = architectureFixture({
    'features/account/useAccountRuntime.ts':
      'export function useAccountRuntime() { return { read: {}, write: { ensureNodeImageApiKey() {} }, center: { nodeImage: { key: { ensure() {} } } }, hosts: {} }; }'
  });

  assert.ok(
    analyzeArchitecture(srcDir).issues.some(
      (issue) => issue.code === 'raw-account-center-capability' && issue.message.includes('ensure')
    )
  );
});

test('rejects the retired web login user ID on the Account center surface', () => {
  const srcDir = architectureFixture({
    'features/account/useAccountRuntime.ts':
      'export function useAccountRuntime() { return { read: {}, write: {}, center: { webLoginUserId: null }, hosts: {} }; }'
  });
  assert.ok(analyzeArchitecture(srcDir).issues.some((issue) => issue.code === 'raw-account-center-capability'));
});

test('exposes the LDC opening action while keeping its WebView state in Account', () => {
  const allowed = architectureFixture({
    'features/account/useAccountRuntime.ts':
      'export function useAccountRuntime() { return { read: {}, write: {}, center: { linuxDoCredit: { open() {} } }, hosts: {} }; }'
  });
  assert.deepEqual(analyzeArchitecture(allowed).issues, []);
  const rejected = architectureFixture({
    'features/account/useAccountRuntime.ts':
      'export function useAccountRuntime() { return { read: {}, write: {}, center: { linuxDoCredit: { webViewRef: {} } }, hosts: {} }; }'
  });
  assert.ok(analyzeArchitecture(rejected).issues.some((issue) => issue.code === 'raw-account-center-capability'));
});

test('allows the explicit account recheck command without exposing raw session state', () => {
  const srcDir = architectureFixture({
    'features/account/useAccountRuntime.ts':
      'export function useAccountRuntime() { return { read: {}, write: { requestAccountRecheck() {} }, center: {}, hosts: {} }; }'
  });
  assert.deepEqual(analyzeArchitecture(srcDir).issues, []);
});

test('keeps source-string contracts in tooling instead of behavior suites', () => {
  const sourceReader =
    "import { readFileSync } from 'node:fs'; export const source = readFileSync('src/app/AppComposition.tsx', 'utf8');";
  const srcDir = architectureFixture(
    {},
    {
      'tests/integration/source-contract.test.ts': sourceReader,
      'tests/tooling/release-contract.test.ts': sourceReader
    }
  );
  const issues = analyzeArchitecture(srcDir).issues.filter((issue) => issue.code === 'behavior-test-source-read');

  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /tests\/integration\/source-contract\.test\.ts/);
});

test('allows data fixtures in behavior tests without allowing production source reads', () => {
  const srcDir = architectureFixture(
    {},
    {
      'tests/ui/fixture.test.ts':
        "import { readFileSync as read } from 'node:fs'; read('tests/fixtures/book.json', 'utf8');",
      'tests/integration/svg.test.ts':
        "import * as fs from 'node:fs'; import path from 'node:path'; fs.readFileSync(path.join(__dirname, '../fixtures/example.svg'));",
      'tests/ui/unused.test.ts': "import { readFile } from 'node:fs/promises';",
      'tests/ui/shadow.test.ts': "import { readFile as read } from 'fs'; const run = (read: () => void) => read();",
      'tests/ui/indirect.test.ts':
        "import * as fs from 'fs'; const load = fs.readFileSync; load('src/app/AppComposition.tsx');",
      'tests/integration/source.test.ts':
        "import { readFile as read } from 'node:fs/promises'; read('tests/fixtures/../../src/app/AppRoutes.tsx');"
    }
  );
  const issues = analyzeArchitecture(srcDir).issues.filter((issue) => issue.code === 'behavior-test-source-read');
  assert.deepEqual(issues.map(({ message }) => message.split(' ')[0]).sort(), [
    'tests/integration/source.test.ts',
    'tests/ui/indirect.test.ts'
  ]);
});

test('rejects reading project documentation in UI tests including visual-scenario-contract', () => {
  const owner = 'tests/ui/visual/visual-scenario-contract.test.tsx';
  const read =
    "import { readFileSync } from 'node:fs'; import path from 'node:path'; const map = readFileSync(path.resolve(__dirname, '../../../docs/product-map.md'), 'utf8');";
  for (const file of [owner, 'tests/ui/other.test.tsx']) {
    const srcDir = architectureFixture({}, { [file]: read });
    assert.equal(
      analyzeArchitecture(srcDir).issues.filter((issue) => issue.code === 'behavior-test-source-read').length,
      1
    );
  }
});

test('rejects duplicate Account snapshot owners and epoch-scoped Account keys', () => {
  const srcDir = architectureFixture({
    'features/account/useSessionController.ts': 'const setSiteSessionStates = () => undefined;',
    'features/topic/controller.ts':
      "const client = { setQueryData() {} }; const accountQueryKeys = { snapshot: () => [] }; client.setQueryData(accountQueryKeys.snapshot('nodeseek'), {});",
    'platform/query/serverState.ts':
      "export const accountQueryKeys = { snapshot: (source) => ['account', source, 'snapshot', { sessionEpoch: 1 }] };"
  });
  const codes = analyzeArchitecture(srcDir).issues.map((issue) => issue.code);

  assert.ok(codes.includes('account-snapshot-owner'));
  assert.ok(codes.includes('account-query-key'));
});

test('rejects route entries that reach into another feature', () => {
  const srcDir = architectureFixture({
    'features/feed/FeedRoute.tsx':
      "import { SearchRoute } from '@/features/search/SearchRoute'; export const FeedRoute = SearchRoute;",
    'features/search/SearchRoute.tsx': 'export const SearchRoute = true;'
  });

  assert.equal(analyzeArchitecture(srcDir).issues.filter((issue) => issue.code === 'cross-feature').length, 1);
});

test('rejects UI/platform external imports in domain and UI runtime imports in sources', () => {
  const srcDir = architectureFixture({
    'domain/model.ts':
      "import { useState } from 'react'; import { View } from 'react-native'; export const x = [useState, View];",
    'sources/v2ex/reader.ts': "import { WebView } from 'react-native-webview'; export const y = WebView;"
  });
  const codes = analyzeArchitecture(srcDir).issues.map((issue) => issue.code);

  assert.ok(codes.includes('domain-external-boundary'));
  assert.ok(codes.includes('sources-no-ui-runtime'));
});

test('enforces single QueryClient, single NavigationContainer, cookie-clear owner, and no secret env in src', () => {
  const srcDir = architectureFixture({
    'platform/query/serverState.ts': 'export const ok = new QueryClient();',
    'features/feed/badQuery.ts': 'export const bad = new QueryClient();',
    'features/feed/badCookie.ts': 'export const bad = (fn: any) => clearManagedLoginCookies("linuxdo");',
    'features/feed/badNav.tsx': 'export const bad = () => <NavigationContainer />;',
    'features/feed/badSecret.ts': "export const bad = process.env.WZ_ANDROID_KEYSTORE_PATH || '.env.release.local';"
  });
  const issues = analyzeArchitecture(srcDir).issues;
  const byCode = (code) => issues.filter((issue) => issue.code === code).map((issue) => issue.message);

  assert.equal(byCode('single-query-client').length, 1);
  assert.match(byCode('single-query-client')[0], /features\/feed\/badQuery\.ts/);
  assert.equal(byCode('cookie-clear-owner').length, 1);
  assert.match(byCode('cookie-clear-owner')[0], /features\/feed\/badCookie\.ts/);
  assert.equal(byCode('single-navigation-container').length, 1);
  assert.match(byCode('single-navigation-container')[0], /features\/feed\/badNav\.tsx/);
  assert.equal(byCode('no-secret-env-in-src').length, 1);
  assert.match(byCode('no-secret-env-in-src')[0], /features\/feed\/badSecret\.ts/);
});

test('enforces webview-host, glass, storage, paper-primitive, theme-hex, untyped-domain, and retired-terms rules', () => {
  const srcDir = architectureFixture({
    'ui/navigation/NavigationGlass.tsx': "import { BlurView } from 'expo-blur'; export const Glass = BlurView;",
    'ui/theme/tokens.ts': "export const primary = '#1677FF';",
    'features/feed/badOwners.tsx': [
      "import { WebView } from 'react-native-webview';",
      "import { BlurView } from 'expo-blur';",
      "import * as SQLite from 'expo-sqlite';",
      "import * as SecureStore from 'expo-secure-store';",
      "import AsyncStorage from '@react-native-async-storage/async-storage';",
      "import { Button, ActivityIndicator } from 'react-native-paper';",
      "export const color = '#1677ff';",
      "export const retired = '生物认证';",
      'export const items = [WebView, BlurView, SQLite, SecureStore, AsyncStorage, Button, ActivityIndicator];'
    ].join('\n'),
    'domain/forum/models.ts': 'export type BadModel = { extra: Record<string, unknown> };'
  });
  const codes = analyzeArchitecture(srcDir).issues.map((issue) => issue.code);

  assert.ok(codes.includes('webview-host-owner'));
  assert.ok(codes.includes('glass-owner'));
  assert.equal(codes.filter((code) => code === 'storage-owner-boundary').length, 3);
  assert.ok(codes.includes('paper-primitive-owner'));
  assert.ok(codes.includes('no-theme-hex-literals'));
  assert.ok(codes.includes('no-untyped-domain-models'));
  assert.ok(codes.includes('retired-user-facing-terms'));
});

test('allows unit test files in src/ to instantiate test QueryClient and mock external packages', () => {
  const srcDir = architectureFixture({
    'features/feed/sample.test.ts': [
      "import * as SecureStore from 'expo-secure-store';",
      "import { Button } from 'react-native-paper';",
      "export const color = '#1677FF';",
      'export const client = new QueryClient();',
      'export const deps = [SecureStore, Button];'
    ].join('\n')
  });

  assert.deepEqual(analyzeArchitecture(srcDir).issues, []);
});

test('computes direct and transitive reverse impact via API and --impact CLI', () => {
  const srcDir = architectureFixture({
    'domain/base.ts': 'export const base = 1;',
    'platform/mid.ts': "import { base } from '@/domain/base'; export const mid = base;",
    'features/feed/top.ts': "import { mid } from '@/platform/mid'; export const top = mid;",
    'features/search/other.ts': 'export const other = 2;'
  });
  const { graph } = analyzeArchitecture(srcDir);
  const impact = findReverseImpact(graph, ['src/domain/base.ts']);

  assert.deepEqual(impact, {
    targets: ['domain/base.ts'],
    missing: [],
    direct: ['platform/mid.ts'],
    transitive: ['features/feed/top.ts', 'platform/mid.ts']
  });

  const project = path.dirname(srcDir);
  const cli = spawnSync(
    process.execPath,
    [path.resolve(import.meta.dirname, '../../scripts/check-architecture.mjs'), '--impact', '--json', 'domain/base.ts'],
    { cwd: project, encoding: 'utf8' }
  );
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), impact);
});

test('blocks subpath, default/require, alias, template-chunk, icon/portal, and index-signature bypasses', () => {
  const srcDir = architectureFixture({
    'domain/forum/models.ts':
      "import { Bell } from 'lucide-react-native'; import { Portal } from '@gorhom/portal'; export type Loose = { [k: string]: unknown }; export const ui = [Bell, Portal];",
    'sources/v2ex/badUi.ts':
      "import { Image } from 'expo-image'; import { Bell } from 'lucide-react-native'; export const x = [Image, Bell];",
    'features/feed/subpathBypass.tsx': [
      "import WebView from 'react-native-webview/lib/WebView';",
      "import Blur from 'expo-blur/build/BlurView';",
      "import SQLite from 'expo-sqlite/next';",
      "import SecureStore from 'expo-secure-store/build/SecureStore';",
      "import Storage from '@react-native-async-storage/async-storage/lib/index';",
      "import Paper from 'react-native-paper';",
      "import PaperBtn from 'react-native-paper/lib/commonjs/components/Button';",
      "import { QueryClient as QC } from '@tanstack/react-query';",
      'const dir = "root";',
      'export const leak1 = `${dir}/.env.release.local`;',
      'export const leak2 = process.env.WZ_ANDROID_KEY_ALIAS;',
      "const dyn = require('react-native-paper');",
      'export const items = [WebView, Blur, SQLite, SecureStore, Storage, Paper, PaperBtn, new QC(), dyn];'
    ].join('\n'),
    'features/feed/aliasSecret.ts': 'export const alias = process.env.WZ_ANDROID_KEY_ALIAS;'
  });
  const issues = analyzeArchitecture(srcDir).issues;
  const count = (code) => issues.filter((issue) => issue.code === code).length;

  assert.equal(count('domain-external-boundary'), 2);
  assert.equal(count('sources-no-ui-runtime'), 2);
  assert.equal(count('no-untyped-domain-models'), 1);
  assert.equal(count('webview-host-owner'), 1);
  assert.equal(count('glass-owner'), 1);
  assert.equal(count('storage-owner-boundary'), 3);
  assert.equal(count('paper-primitive-owner'), 3);
  assert.equal(count('single-query-client'), 1);
  assert.equal(count('no-secret-env-in-src'), 2);
});

test('enforces proxy-credential-boundary for .password ownership and JSX key / JSON.stringify serialization', () => {
  const srcDir = architectureFixture({
    'domain/network/proxyScope.ts':
      'export const fingerprint = (profile: { password?: string }) => String(Boolean(profile.password));',
    'sources/v2ex/protocol.ts':
      'export const checkUrl = (href: string) => { const { password } = new URL(href); const url = new URL(href); return !password && !url.password; };',
    'features/more/NetworkSettingsRoute.tsx':
      'export const leakProp = (profile: { password: string }) => profile.password;',
    'features/more/BracketLeak.tsx':
      "export const leakBracket = (profile: Record<string, string>) => profile['password'];",
    'features/more/DestructureLeak.tsx':
      'export const leakBind = (profile: { password: string }) => { const { password } = profile; return password; };',
    'features/more/components/NetworkProxyScreen.tsx': [
      'export const BadKey = ({ profile }: { profile: { password: string } }) => <div key={profile.password} />;',
      'export const GoodInput = ({ profile }: { profile: { password: string } }) => <input value={profile.password} key="password" />;'
    ].join('\n'),
    'platform/network/useNetworkProxyRuntime.ts':
      'export const badSerialize = (profile: { password: string }) => { const secret = profile.password; return JSON.stringify([secret]); };'
  });

  const issues = analyzeArchitecture(srcDir).issues.filter((issue) => issue.code === 'proxy-credential-boundary');
  const flaggedFiles = issues.map((issue) => issue.message.split(' ')[0]).sort();

  assert.deepEqual(flaggedFiles, [
    'features/more/BracketLeak.tsx',
    'features/more/DestructureLeak.tsx',
    'features/more/NetworkSettingsRoute.tsx',
    'features/more/components/NetworkProxyScreen.tsx',
    'platform/network/useNetworkProxyRuntime.ts'
  ]);
});

test('enforces features-no-source-internals while allowing root source gateways and domain contracts', () => {
  const srcDir = architectureFixture({
    'domain/forum/contentTags.ts': "export const FORUM_NODESEEK_STARDUST_TAG = 'forum-nodeseek-stardust';",
    'sources/nodeseek/stardustMarkup.ts':
      "export { FORUM_NODESEEK_STARDUST_TAG as NODESEEK_STARDUST_PLACEHOLDER_TAG } from '@/domain/forum/contentTags';",
    'sources/readGateway.ts': 'export const readTopic = () => true;',
    'features/topic/allowed.ts': [
      "import { FORUM_NODESEEK_STARDUST_TAG } from '@/domain/forum/contentTags';",
      "import { readTopic } from '@/sources/readGateway';",
      'export const ok = () => ({ tag: FORUM_NODESEEK_STARDUST_TAG, read: readTopic() });'
    ].join('\n'),
    'features/topic/forbidden.ts':
      "import { NODESEEK_STARDUST_PLACEHOLDER_TAG } from '@/sources/nodeseek/stardustMarkup'; export const bad = NODESEEK_STARDUST_PLACEHOLDER_TAG;"
  });

  const issues = analyzeArchitecture(srcDir).issues;
  assert.deepEqual(
    issues.map((issue) => issue.code),
    ['features-no-source-internals']
  );
  assert.match(issues[0].message, /features\/topic\/forbidden\.ts/);
  assert.match(issues[0].message, /sources\/nodeseek\/stardustMarkup\.ts/);
});

test('rejects app and feature imports into site adapters for every supported import form', () => {
  const srcDir = architectureFixture({
    'sources/example/internal.ts': 'export type Receipt = number; export const status = 1;',
    'sources/accountStatus.ts': "export { status } from '@/sources/example/internal';",
    'app/session.ts': "export type Receipt = import('@/sources/example/internal').Receipt;",
    'app/load.ts': "export const status = () => require('@/sources/example/internal').status;",
    'features/topic/detail.ts': "export const load = () => import('@/sources/example/internal');",
    'features/topic/receipt.ts': "import type { Receipt } from '@/sources/example/internal'; export type R = Receipt;",
    'features/topic/public.ts': "export { status } from '@/sources/accountStatus';"
  });
  const issues = analyzeArchitecture(srcDir).issues;
  assert.deepEqual(issues.map((issue) => [issue.message.split(' ')[0], issue.code]).sort(), [
    ['app/load.ts', 'app-no-source-internals'],
    ['app/session.ts', 'app-no-source-internals'],
    ['features/topic/detail.ts', 'features-no-source-internals'],
    ['features/topic/receipt.ts', 'features-no-source-internals']
  ]);
});

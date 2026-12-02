import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { analyzeArchitecture, ROOT_MODULES } from '../../scripts/check-architecture.mjs';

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
    'ui/card.ts': "import type { Model } from '@/domain/model'; export type Card = Model;",
    'features/feed/screen.ts':
      "import type { Read } from '@/sources/linuxdo/reader'; import type { Card } from '@/ui/card'; export type Feed = Read & Card;",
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

test('allows only the catalog owner to read product-map metadata, never production source', () => {
  const owner = 'tests/ui/visual/visual-scenario-contract.test.tsx';
  const read =
    "import { readFileSync } from 'node:fs'; import path from 'node:path'; const map = readFileSync(path.resolve(__dirname, '../../../docs/product-map.md'), 'utf8');";
  for (const [file, source, count] of [
    [owner, read, 0],
    [owner, `${read} readFileSync('src/App.tsx', 'utf8');`, 1],
    ['tests/ui/other.test.tsx', read, 1]
  ]) {
    const srcDir = architectureFixture({}, { [file]: source });
    assert.equal(
      analyzeArchitecture(srcDir).issues.filter((issue) => issue.code === 'behavior-test-source-read').length,
      count
    );
  }
});

test('rejects legacy files and unresolved imports without compatibility shells', () => {
  const srcDir = architectureFixture({
    'app/useDeferredNavigationTask.ts': 'export const deferred = true;',
    'ui/theme/sharedStyles.ts': 'export const styles = true;',
    'features/topic/screenHelpers.ts': 'export const helper = true;',
    'features/search/controllerResults.ts': 'export const result = true;',
    'features/account/sessionControllerHelpers.ts': 'export const session = true;',
    'ui/components/AppControls.tsx': 'export const controls = true;',
    'features/feed/FeedRoute.tsx': "import { aggregate } from '@/sources/aggregateRead'; export const feed = aggregate;"
  });
  const legacyIssues = analyzeArchitecture(srcDir).issues.filter((issue) => issue.code === 'legacy-path');

  assert.equal(legacyIssues.length, 7);
});

test('rejects duplicate Account snapshot owners and epoch-scoped Account keys', () => {
  const srcDir = architectureFixture({
    'domain/session/accountIdentityRuntime.ts': 'export const runtime = true;',
    'features/account/useSessionController.ts': 'const setSiteSessionStates = () => undefined;',
    'features/topic/controller.ts':
      "const client = { setQueryData() {} }; const accountQueryKeys = { snapshot: () => [] }; client.setQueryData(accountQueryKeys.snapshot('nodeseek'), {});",
    'platform/query/serverState.ts':
      "export const accountQueryKeys = { snapshot: (source) => ['account', source, 'snapshot', { sessionEpoch: 1 }] };"
  });
  const codes = analyzeArchitecture(srcDir).issues.map((issue) => issue.code);

  assert.ok(codes.includes('legacy-path'));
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

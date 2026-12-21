import { unexpectedFetch } from '../helpers/unexpectedFetch';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import type { ConfigT } from '@expo/metro/metro-config';
import type { transform } from '@expo/metro-config/build/transform-worker/metro-transform-worker';
import type { NotificationAdapterAccess } from '@/sources/notificationAdapter';
import type { NotificationWorkerDependencies } from '@/platform/notifications/notificationWorker';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';
import { createNotificationSourceLifecycleRegistry } from '@/platform/notifications/notificationSourceLifecycle';
import { createNotificationWorkerDeadline } from '@/platform/notifications/notificationWorkerDeadline';
import { accountSessionAccess, type AccountSessionSnapshot } from '@/domain/session/siteSessionState';

const nativeRequire = createRequire(import.meta.url);
const { getDefaultConfig } = nativeRequire('expo/metro-config');
const worker = nativeRequire('@expo/metro-config/build/transform-worker/metro-transform-worker');
const { getTransformFn } = nativeRequire('@expo/metro/metro/lib/transformHelpers');
const root = path.resolve(__dirname, '../..');
const defaults: ConfigT = getDefaultConfig(root);
type Transformed = Awaited<ReturnType<typeof transform>>;
type ModuleExports = Record<string, unknown>;

async function productionTransform(files: string[], read: (filename: string) => Buffer = readFileSync) {
  // Let Metro resolve its blockList and ignored imports, then execute Expo's installed production worker.
  const transformFile: (filename: string) => Promise<Transformed> = await getTransformFn(
    [path.join(root, 'index.ts')],
    {
      transformFile: (filename: string, options: Parameters<typeof transform>[4]) =>
        worker.transform(defaults.transformer, root, path.relative(root, filename), read(filename), options)
    },
    {},
    defaults,
    { dev: false, minify: true, platform: 'android', type: 'module', unstable_transformProfile: 'hermes-stable' },
    {}
  );
  return new Map(
    await Promise.all(
      files.map(async (file): Promise<[string, Transformed]> => [file, await transformFile(path.join(root, file))])
    )
  );
}

function evaluate(result: Transformed, load: (name: string) => ModuleExports) {
  const module: { exports: ModuleExports } = { exports: {} };
  const requireDependency = (index: number) => {
    const dependency = result.dependencies[index];
    if (!dependency) throw new Error(`Unknown Metro dependency ${index}`);
    return load(dependency.name);
  };
  runInNewContext(result.output[0].data.code, {
    __d(factory: (...args: unknown[]) => void) {
      factory(
        {},
        requireDependency,
        (index: number) => {
          const value = requireDependency(index);
          return value.__esModule ? value.default : value;
        },
        requireDependency,
        module,
        module.exports,
        result.dependencies.map((_, index) => index)
      );
    }
  });
  return module.exports;
}

describe('production startup Metro transform', () => {
  const fixture = 'src/ui/imports.ts';
  const imports = `
    import { Home as Start, House, type LucideProps } from 'lucide-react-native';
    import { ActivityIndicator as Busy, List, DarkTheme, LightTheme as Day } from 'react-native-paper';
    export const values = [Start, House, Busy, List.Item, DarkTheme, Day];`;
  const compile = async (source: string) =>
    (await productionTransform([fixture], () => Buffer.from(source))).get(fixture)!;

  const load = (modules: Record<string, ModuleExports>) => (name: string) => {
    if (name.startsWith('@babel/')) return nativeRequire(name);
    expect(Object.keys(modules)).toContain(name);
    nativeRequire.resolve(name);
    return modules[name];
  };

  it('keeps icon aliases, Paper components and themes when narrowing Android imports', async () => {
    const stubs: Record<string, ModuleExports> = {
      'lucide-react-native/icons/house': { __esModule: true, default: 'house' },
      'react-native-paper/lib/module/components/ActivityIndicator': { __esModule: true, default: 'busy' },
      'react-native-paper/lib/module/components/List/List': { __esModule: true, Item: 'item' },
      'react-native-paper/lib/module/theme/schemes/DarkTheme': { DarkTheme: 'dark' },
      'react-native-paper/lib/module/theme/schemes/LightTheme': { LightTheme: 'light' }
    };
    const result = evaluate(await compile(imports), load(stubs));
    expect(result.values).toEqual(['house', 'house', 'busy', 'item', 'dark', 'light']);

    const roots = ['lucide-react-native', 'react-native-paper'];
    for (const source of [
      "import * as Icons from 'lucide-react-native'; import 'react-native-paper'; export { Icons };",
      "import * as Paper from 'react-native-paper'; import 'lucide-react-native'; export { Paper };"
    ]) {
      const { dependencies } = await compile(source);
      expect(dependencies.map(({ name }) => name)).toEqual(expect.arrayContaining(roots));
    }
  });

  it('retains every binding when Android imports include an unmapped package export', async () => {
    const source = `
      import { Home as Start, Icon } from 'lucide-react-native';
      import { List, isDynamicColorSupported } from 'react-native-paper';
      export const values = [Start, Icon, List.Item, isDynamicColorSupported];`;
    const roots = {
      'lucide-react-native': { Home: 1, Icon: 2 },
      'react-native-paper': { List: { Item: 3 }, isDynamicColorSupported: 4 }
    };
    expect(evaluate(await compile(source), load(roots)).values).toEqual([1, 2, 3, 4]);
  });

  it('keeps root package mocks in the Android Jest transform', () => {
    const preset = nativeRequire(nativeRequire('../../jest.config.cjs').preset + '/jest-preset');
    const [babel, options] = Object.entries(preset.transform).find(([pattern]) =>
      new RegExp(pattern).test(fixture)
    )![1] as [string, object];
    const run = { config: { cwd: root, rootDir: root }, configString: '{}', instrument: false };
    const { code } = nativeRequire(babel).createTransformer(options).process(imports, path.join(root, fixture), run);
    const mocks: Record<string, ModuleExports> = {
      'lucide-react-native': { Home: 1, House: 2 },
      'react-native-paper': { ActivityIndicator: 3, List: { Item: 4 }, DarkTheme: 5, LightTheme: 6 }
    };
    const exports: ModuleExports = {};
    runInNewContext(code, { exports, require: load(mocks) });
    expect(exports.values).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('registers the background task immediately and runs worker dependencies only when invoked', async () => {
    const filename = 'src/app/notificationBackgroundTask.ts';
    const proxyAuthority = 'src/platform/network/networkProxyAuthority.ts';
    const deferred = [
      '@/sources/notificationAdapters',
      '@/platform/notifications/notificationWorker',
      '@/platform/notifications/notificationWorkerDeadline',
      '@/platform/storage/readerDataStore',
      '@/platform/storage/accountSessionStore',
      '@/platform/notifications/notificationSourceLifecycle',
      '@/domain/session/siteSessionState',
      '@/platform/network/networkProxyAuthority',
      '@/platform/concurrency/keyedSerialRunner',
      './networkProxy'
    ];
    const modules = await productionTransform([filename, proxyAuthority]);
    const loads = new Set<string>();
    let task: (() => Promise<unknown>) | undefined;
    const settings = { contentSources: { nodeseek: true } };
    const access = { fetcher: unexpectedFetch, identityKey: 'nodeseek:7', userId: '7' };
    const snapshot: AccountSessionSnapshot = {
      site: 'nodeseek',
      status: 'logged-in',
      cookieSummary: [],
      isVerifying: false,
      identityTrust: 'confirmed',
      currentUser: { source: 'nodeseek', id: '7', username: 'fixture-user', url: 'https://www.nodeseek.com' }
    };
    const loadAccountSnapshot = vi.fn(async () => snapshot);
    const listPage = vi.fn(async () => ({ quality: 'complete', items: [], cursor: null, hasMore: false }));
    const applyProxy = vi.fn(async () => {});
    const probeAccess = vi.fn(async () => access);
    const clear = vi.fn();
    const loadState = vi.fn();
    const record = vi.fn();
    const finish = vi.fn();
    const runWorker = vi.fn(async (dependencies: NotificationWorkerDependencies<NotificationAdapterAccess>) => {
      expect(dependencies.sources).toEqual(['nodeseek']);
      expect(await dependencies.sourceAllowed('nodeseek')).toBe(true);
      expect(dependencies.privateAccessAllowed).toBeTypeOf('function');
      expect(await dependencies.privateAccessAllowed!('nodeseek', access.identityKey)).toBe(true);
      await dependencies.network.restoreProxy();
      expect(dependencies.network.probeAccess).toBe(probeAccess);
      await dependencies.network.listPage('nodeseek', access, new AbortController().signal, 'next', 60);
      expect(dependencies.store).toEqual({ clearForContentDisable: clear, load: loadState, record });
      return { status: 'success', delivered: 0, failedSources: 0 };
    });
    const stubs: Record<string, ModuleExports> = {
      'expo-background-task': { BackgroundTaskResult: { Success: 'success', Failed: 'failed' } },
      'expo-task-manager': {
        isTaskDefined: () => false,
        defineTask: (_name: string, callback: typeof task) => {
          task = callback;
        }
      },
      '@/domain/reader/contentSourcePreferences': {
        projectContentSourcePreferences: () => ({ notificationSources: ['nodeseek'] })
      },
      '@/platform/storage/readerDataStore': {
        withReaderSettings: (run: (read: () => Promise<typeof settings>) => Promise<unknown>) =>
          run(async () => settings)
      },
      '@/platform/storage/accountSessionStore': { loadAccountSessionSnapshot: loadAccountSnapshot },
      '@/platform/notifications/notificationSourceLifecycle': {
        notificationSourceLifecycles: createNotificationSourceLifecycleRegistry()
      },
      '@/domain/session/siteSessionState': { accountSessionAccess },
      '@/platform/concurrency/keyedSerialRunner': { createKeyedSerialRunner },
      './networkProxy': {
        enabledNetworkProxyProfile: () => null,
        loadNetworkProxyState: async () => ({ enabled: false }),
        applyNetworkProxy: applyProxy
      },
      '@/platform/notifications/notificationSystem': { NOTIFICATION_BACKGROUND_TASK: 'background' },
      '@/platform/notifications/notificationStore': {
        notificationWorkerStore: { clearForContentDisable: clear, load: loadState, record }
      },
      '@/platform/diagnostics/diagnostics': {
        beginDiagnosticTrace: () => ({}),
        markDiagnosticStage: vi.fn(),
        finishDiagnosticTrace: finish
      },
      '@/platform/diagnostics/diagnosticPolicy': { normalizeDiagnosticReason: () => 'unknown' },
      '@/sources/notificationBackgroundAccess': { probeBackgroundNotificationAccess: probeAccess },
      '@/sources/notificationAdapters': { notificationAdapters: { nodeseek: { listPage } } },
      '@/platform/notifications/notificationWorker': { runNotificationBackgroundWorker: runWorker },
      '@/platform/notifications/notificationWorkerDeadline': { createNotificationWorkerDeadline }
    };
    const load = (name: string): ModuleExports => {
      loads.add(name);
      if (name === '@/platform/network/networkProxyAuthority') return evaluate(modules.get(proxyAuthority)!, load);
      if (name.startsWith('@babel/runtime/')) return nativeRequire(name);
      if (!(name in stubs)) throw new Error(`Unexpected background dependency ${name}`);
      return stubs[name];
    };
    evaluate(modules.get(filename)!, load);
    expect(task).toBeTypeOf('function');
    expect(loads.has('@/domain/notifications/notificationQuality')).toBe(false);
    expect(deferred.filter((name) => loads.has(name))).toEqual(deferred);
    expect(loadAccountSnapshot).not.toHaveBeenCalled();
    expect(await task!()).toBe('success');
    expect(loadAccountSnapshot).toHaveBeenCalledExactlyOnceWith('nodeseek');
    expect(runWorker).toHaveBeenCalledTimes(1);
    expect(applyProxy).toHaveBeenCalledExactlyOnceWith(null);
    expect(listPage).toHaveBeenCalledExactlyOnceWith({ ...access, cursor: 'next', limit: 60 });
    expect(finish).toHaveBeenCalledWith(expect.anything(), 'success', { delivered: 0, failedSources: 0 });
    expect(deferred.every((name) => loads.has(name))).toBe(true);
  });

  it('starts diagnostics before loading App and keeps the splash visible through root registration', async () => {
    const files = [
      'index.ts',
      'App.tsx',
      'src/app/AppComposition.tsx',
      'src/app/useAppStartupRuntime.ts',
      'src/app/notificationBackgroundTask.ts',
      'src/platform/android/newTopicBackground.ts',
      'src/platform/diagnostics/diagnosticBootstrap.ts'
    ];
    const modules = await productionTransform(files);
    const events: string[] = [];
    const hide = vi.fn();
    const stubs: Record<string, ModuleExports> = {
      expo: { registerRootComponent: () => events.push('root') },
      'expo-task-manager': { isTaskDefined: () => false, defineTask: () => events.push('task') },
      'react-native': { AppRegistry: { registerHeadlessTask: (name: string) => events.push(name) } },
      'expo-splash-screen': {
        preventAutoHideAsync: () => {
          events.push('splash-prevent');
          return Promise.resolve();
        },
        setOptions: (options: object) => {
          expect(options).toEqual({ duration: 0, fade: false });
          events.push('splash-options');
        },
        hide
      },
      '@/platform/notifications/notificationSystem': {
        NOTIFICATION_BACKGROUND_TASK: 'background',
        installMessageNotificationHandler: () => events.push('handler')
      },
      './diagnosticFileStore': { initializeDiagnosticFileLogging: () => events.push('diagnostics') },
      './startupTiming': {
        setStartupTimingRecorder: () => events.push('timing-installed'),
        recordStartupPhase: (phase: string) => events.push(phase)
      },
      './nativeDiagnosticJournal': { nativeDiagnosticJournal: () => null }
    };
    const cache = new Map<string, ModuleExports>();
    const load = (name: string, owner = 'index.ts'): ModuleExports => {
      const relative = name.startsWith('@/')
        ? `src/${name.slice(2)}`
        : name.startsWith('.')
          ? path.posix.join(path.posix.dirname(owner), name)
          : name;
      const file = files.find((entry) => entry === `${relative}.ts` || entry === `${relative}.tsx`);
      if (file) {
        if (!cache.has(file)) {
          if (file === 'App.tsx') events.push('app-import');
          cache.set(
            file,
            evaluate(modules.get(file)!, (dependency) => load(dependency, file))
          );
        }
        return cache.get(file)!;
      }
      if (name.startsWith('@babel/runtime/')) return nativeRequire(name);
      return stubs[name] || {};
    };
    load('./index');
    expect(events).toEqual([
      'diagnostics',
      'timing-installed',
      'js-entry',
      'app-import',
      'task',
      'splash-prevent',
      'splash-options',
      'NewTopicSubscription',
      'handler',
      'root'
    ]);
    expect(hide).not.toHaveBeenCalled();
  });
});

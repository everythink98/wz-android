import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const requirePackage = createRequire(import.meta.url);
const { transformSync } = requirePackage('@babel/core');
function commonJS(path: string) {
  return transformSync(readFileSync(path, 'utf8'), {
    babelrc: false,
    configFile: false,
    plugins: ['@babel/plugin-transform-flow-strip-types', '@babel/plugin-transform-modules-commonjs']
  }).code;
}
type TaskEvent = { executionInfo: { eventId: string; taskName: string }; data: null; error: null };

it('leaves the headless lifetime with Expo while successful and failed task events settle', async () => {
  // Execute the installed RN and Expo owners; only native bridges are replaced.
  const registry = {} as {
    startHeadlessTask: (id: number, name: string, data: object) => void;
  };
  const rnFinished = vi.fn();
  runInNewContext(commonJS('node_modules/react-native/Libraries/ReactNative/AppRegistryImpl.js'), {
    exports: registry,
    console,
    require(name: string) {
      if (name === './NativeHeadlessJsTaskSupport') return { default: { notifyTaskFinished: rnFinished } };
      if (name === './HeadlessJsTaskError') return class HeadlessJsTaskError extends Error {};
      if (['./DeprecatedPerformanceLoggerStub', './DisplayMode', 'invariant'].includes(name)) return {};
      throw new Error(`Unexpected RN dependency ${name}`);
    }
  });
  const manager = {} as { defineTask: (name: string, task: () => Promise<unknown>) => void };
  let onEvent!: (event: TaskEvent) => Promise<void>;
  const expoFinished = vi.fn(async () => {});
  const nativeManager = { EVENT_NAME: 'execute', notifyTaskFinishedAsync: expoFinished };
  runInNewContext(commonJS(requirePackage.resolve('expo-task-manager')), {
    exports: manager,
    console: { ...console, error: vi.fn() },
    require(name: string) {
      if (name === 'react-native') return { AppRegistry: registry };
      if (name === 'expo') return { Platform: { OS: 'android' }, UnavailabilityError: Error };
      if (name === 'expo-modules-core')
        return {
          LegacyEventEmitter: class {
            addListener(_name: string, callback: typeof onEvent) {
              onEvent = callback;
            }
          }
        };
      if (name === './ExpoTaskManager') return { __esModule: true, default: nativeManager };
      throw new Error(`Unexpected Expo dependency ${name}`);
    }
  });
  const first = Promise.withResolvers<string>();
  const second = Promise.withResolvers<string>();
  manager.defineTask('first', () => first.promise);
  manager.defineTask('second', () => second.promise);
  registry.startHeadlessTask(1, 'expo-task-manager', {});
  const dispatch = (taskName: string) =>
    onEvent({ executionInfo: { eventId: taskName, taskName }, data: null, error: null });
  const pending = [dispatch('first'), dispatch('second')];
  await new Promise((resolve) => setImmediate(resolve));
  first.resolve('done');
  await pending[0];
  expect(expoFinished).toHaveBeenCalledExactlyOnceWith('first', { eventId: 'first', result: 'done' });
  second.reject(new Error('Controlled task failure'));
  await pending[1];
  expect(expoFinished).toHaveBeenCalledTimes(2);
  expect(expoFinished).toHaveBeenLastCalledWith('second', { eventId: 'second', result: null });
  expect(rnFinished).not.toHaveBeenCalled();
});

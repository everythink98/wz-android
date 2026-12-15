import type React from 'react';

type ReanimatedModule = Record<string, any>;

export type ReanimatedMockOptions = {
  base?: 'actual' | 'mock';
  directRunners?: boolean | { runOnJS?: (...args: any[]) => any; runOnUI?: (...args: any[]) => any };
  noopReaction?: boolean;
  onCreateSharedValue?: (sharedValue: { value: any }) => void;
  overrides?: ReanimatedModule;
  plainComponents?: boolean;
  sharedValue?: 'none' | 'ref' | 'setter' | 'actual-ref' | ((initialValue: any) => any);
  trackAnimatedReactions?: {
    initialPrevious?: unknown;
    refPrevious?: boolean;
    register: (run: () => void) => () => void;
  };
  trackAnimatedStyles?: Set<() => Record<string, unknown>> | (() => Set<() => Record<string, unknown>>);
  useEvent?: boolean | ((handler: (event: any) => void, names?: string[], rebuild?: boolean) => any);
};

export function createReanimatedMock(options: ReanimatedMockOptions = {}) {
  const ReactModule = require('react') as typeof React;
  const baseMode = options.base ?? 'actual';
  const base = jest.requireActual<ReanimatedModule>(
    baseMode === 'mock' ? 'react-native-reanimated/mock' : 'react-native-reanimated'
  );
  const result: ReanimatedModule = { ...base };
  if (baseMode === 'actual') result.__esModule = true;

  if (options.plainComponents) {
    result.default = {
      ...(base.default ?? {}),
      View: (require('react-native') as typeof import('react-native')).View,
      createAnimatedComponent: (component: unknown) => component
    };
  }

  if (options.sharedValue === 'ref') {
    result.useSharedValue = <Value>(initialValue: Value) => {
      const ref = ReactModule.useRef<{ value: Value } | null>(null);
      if (!ref.current) {
        ref.current = { value: initialValue };
        options.onCreateSharedValue?.(ref.current);
      }
      return ref.current;
    };
  } else if (options.sharedValue === 'setter') {
    result.useSharedValue = <Value>(initialValue: Value) => {
      const ref = ReactModule.useRef<{ value: Value; get: () => Value; set: (next: Value) => void } | null>(null);
      if (!ref.current) {
        ref.current = {
          value: initialValue,
          get() {
            return this.value;
          },
          set(next: Value) {
            this.value = next;
          }
        };
        options.onCreateSharedValue?.(ref.current);
      }
      return ref.current;
    };
  } else if (options.sharedValue === 'actual-ref') {
    result.useSharedValue = <Value>(initialValue: Value) =>
      ReactModule.useRef(base.useSharedValue(initialValue)).current;
  } else if (typeof options.sharedValue === 'function') {
    const createValue = options.sharedValue;
    result.useSharedValue = <Value>(initialValue: Value) => {
      const ref = ReactModule.useRef<any>(null);
      if (!ref.current) {
        ref.current = createValue(initialValue);
        options.onCreateSharedValue?.(ref.current);
      }
      return ref.current;
    };
  }

  if (options.useEvent === true) {
    result.useEvent = (handler: (event: any) => void) => (event: { nativeEvent: any }) => handler(event.nativeEvent);
  } else if (typeof options.useEvent === 'function') {
    result.useEvent = options.useEvent;
  }

  if (options.directRunners === true) {
    result.runOnUI = (callback: (...args: unknown[]) => unknown) => callback;
    result.runOnJS = (callback: (...args: unknown[]) => unknown) => callback;
  } else if (options.directRunners && typeof options.directRunners === 'object') {
    result.runOnUI = options.directRunners.runOnUI ?? ((callback: (...args: unknown[]) => unknown) => callback);
    result.runOnJS = options.directRunners.runOnJS ?? ((callback: (...args: unknown[]) => unknown) => callback);
  }

  if (options.trackAnimatedStyles) {
    const getTracked =
      typeof options.trackAnimatedStyles === 'function'
        ? options.trackAnimatedStyles
        : () => options.trackAnimatedStyles as Set<() => Record<string, unknown>>;
    result.useAnimatedStyle = (factory: () => Record<string, unknown>) => {
      const latest = ReactModule.useRef(factory);
      latest.current = factory;
      ReactModule.useEffect(() => {
        const read = () => latest.current();
        const tracked = getTracked();
        tracked.add(read);
        return () => {
          tracked.delete(read);
        };
      }, []);
      return factory();
    };
  }

  if (options.noopReaction) {
    result.useAnimatedReaction = () => {};
  } else if (options.trackAnimatedReactions) {
    const { register, initialPrevious = null, refPrevious = true } = options.trackAnimatedReactions;
    result.useAnimatedReaction = (prepare: () => unknown, react: (value: unknown, previous: unknown) => void) => {
      const previousRef = ReactModule.useRef<unknown>(initialPrevious);
      ReactModule.useEffect(() => {
        let localPrevious = initialPrevious;
        const run = () => {
          const value = prepare();
          const prev = refPrevious ? previousRef.current : localPrevious;
          react(value, prev);
          if (refPrevious) previousRef.current = value;
          else localPrevious = value;
        };
        const unregister = register(run);
        run();
        return unregister;
      }, [prepare, react]);
    };
  }

  return { ...result, ...options.overrides };
}

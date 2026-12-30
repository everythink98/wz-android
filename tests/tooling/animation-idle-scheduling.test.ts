import { readFileSync } from 'node:fs';
import { createContext, Script } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

type Job = () => void;
type Frame = (time: number) => void;
type Runtime = {
  requestAnimationFrame: (callback: Frame) => number;
  cancelAnimationFrame: (handle: number) => void;
  requestAnimationFrameFinalizer: (callback: Job) => void;
  __requestMapperRunFinalizer: (callback: Job) => void;
  __frameTimestamp?: number;
  __flushAnimationFrame: Frame;
  queueMicrotask: (callback: Job) => void;
  setTimeout: (callback: Job, delay: number) => number;
  clearTimeout: (id: number) => void;
  setInterval: (callback: Job, delay: number) => number;
  clearInterval: (id: number) => void;
  LayoutAnimationsManager: { start: (tag: number, type: number, values: unknown, style: Job) => void };
};

function shared(initial: number) {
  const listeners = new Map<number, Job>();
  let current = initial;
  return {
    _isReanimatedSharedValue: true,
    get value() {
      return current;
    },
    set value(next: number) {
      current = next;
      listeners.forEach((listener) => listener());
    },
    addListener: (id: number, listener: Job) => listeners.set(id, listener),
    removeListener: (id: number) => listeners.delete(id)
  };
}

const scripts = new Map<string, Script>();

// Run the installed UI implementations together, controlling only the host clock,
// native frame requests, Hermes jobs and calls across the runtime boundary.
function createUI() {
  const frames: Frame[] = [];
  const jobs: Job[] = [];
  const updates: string[] = [];
  let time = 0;
  const context = createContext({
    __DEV__: false,
    __nativeRequestAnimationFrame: (frame: Frame) => frames.push(frame),
    performance: { now: () => time },
    HermesInternal: { enqueueJob: (job: Job) => jobs.push(job) },
    __drainMicrotasks: () => {
      while (jobs.length) jobs.shift()!();
    },
    _getAnimationTimestamp: () => time,
    _notifyAboutProgress: () => updates.push('layout'),
    _maybeFlushUIUpdatesQueue: () => updates.push('flush')
  });
  context.global = context;
  const ui = context as Runtime;
  const dependencies: Record<string, unknown> = {
    'react-native-worklets': {
      scheduleOnUI: (job: Job) => job(),
      runOnUISync: (job: Job) => job(),
      createSerializable: (value: unknown) => value
    },
    'react-native-is-edge-to-edge': { isEdgeToEdge: () => true },
    './ReanimatedModule': {
      ReanimatedModule: {
        registerEventHandler: (handler: Job) => handler,
        subscribeForKeyboardEvents: (handler: Job) => handler
      }
    },
    './common': {},
    './SensorContainer': {},
    './mutables': {},
    '../animation': { withStyleAnimation: (target: number) => target },
    '../commonTypes': {},
    '../featureFlags': { getStaticFeatureFlag: () => false },
    '../mutablesCommon': { mutableHostDecorator: ({ value }: { value: number }) => shared(value) }
  };
  function load<T = Record<string, Job>>(name: string): T {
    const [pkg, ...parts] = name.split('/');
    const filename = `node_modules/react-native-${pkg}/src/${parts.join('/')}.ts`;
    let script = scripts.get(filename);
    if (!script) {
      const source = readFileSync(filename, 'utf8');
      const { outputText } = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
      });
      script = new Script(`(function(exports, require) { ${outputText}\n})`, { filename });
      scripts.set(filename, script);
    }
    const exports = {};
    script.runInContext(context)(exports, (path: string) => {
      if (!(path in dependencies)) throw new Error('Unexpected dependency ' + path);
      return dependencies[path];
    });
    return exports as T;
  }
  load('worklets/runLoop/common/queueMicrotaskPolyfill').setupQueueMicrotask();
  load('worklets/runLoop/uiRuntime/requestAnimationFrame').setupRequestAnimationFrame();
  load('worklets/runLoop/uiRuntime/setTimeoutPolyfill').setupSetTimeout();
  load('worklets/runLoop/common/setIntervalPolyfill').setupSetInterval();
  dependencies['./isSharedValue'] = load('reanimated/isSharedValue');
  const mappers = load<{
    startMapper: (worklet: Job, inputs?: unknown[], outputs?: unknown[]) => number;
    stopMapper: (id: number) => void;
  }>('reanimated/mappers.native');
  dependencies['./mappers'] = mappers;
  const events = load<{
    registerEventHandler: (handler: (value: number) => void, name: string) => (time: number, value: number) => void;
    subscribeForKeyboardEvents: (
      handler: (state: number, height: number) => void,
      options: object
    ) => (state: number, height: number) => void;
  }>('reanimated/core');
  load('reanimated/layoutReanimation/animationsManager.native').initializeLayoutAnimationsManager();
  function tick() {
    expect(frames).toHaveLength(1);
    time += 10;
    frames.shift()!(time);
  }
  return { ui, frames, tick, updates, ...mappers, ...events };
}

describe('Worklets and Reanimated UI scheduling', () => {
  it('waits for work at startup and after events without a mapper', () => {
    const { frames, registerEventHandler, subscribeForKeyboardEvents } = createUI();
    const received: number[] = [];
    expect(frames).toHaveLength(0);
    registerEventHandler((value) => received.push(value), 'scroll')(5, 12);
    subscribeForKeyboardEvents((state) => received.push(state), {})(1, 300);
    expect(received).toEqual([12, 1]);
    expect(frames).toHaveLength(0);
  });

  it('renders the latest value once, idles with a mounted style and detaches on stop', () => {
    const { frames, tick, startMapper, stopMapper } = createUI();
    const source = shared(17);
    const values: number[] = [];
    const id = startMapper(() => values.push(source.value), [source]);
    tick();
    expect(values).toEqual([17]);
    expect(frames).toHaveLength(0);
    source.value = 21;
    source.value = 23;
    tick();
    expect(values).toEqual([17, 23]);
    stopMapper(id);
    source.value = 37;
    expect(frames).toHaveLength(0);
  });

  it('propagates ordered dependencies now and revisits only work made dirty after its turn', () => {
    const { frames, tick, startMapper } = createUI();
    const source = shared(3);
    const derived = shared(0);
    const values: number[] = [];
    startMapper(() => values.push(derived.value), [derived]);
    startMapper(
      () => {
        derived.value = source.value * 2;
      },
      [source],
      [derived]
    );
    tick();
    expect(values).toEqual([6]);
    expect(frames).toHaveLength(0);
    startMapper(() => {
      source.value = 4;
    });
    tick();
    tick();
    expect(values).toEqual([6, 8]);
    expect(frames).toHaveLength(0);
  });

  it('applies keyboard and scroll changes before each handler returns and coalesces the queued frame', () => {
    const { tick, frames, startMapper, registerEventHandler, subscribeForKeyboardEvents } = createUI();
    const input = shared(0);
    const values: number[] = [];
    startMapper(() => values.push(input.value), [input]);
    registerEventHandler((value) => {
      input.value = value;
    }, 'scroll')(5, 15);
    expect(values).toEqual([15]);
    subscribeForKeyboardEvents((_state, height) => {
      input.value = height;
    }, {})(2, 300);
    expect(values).toEqual([15, 300]);
    tick();
    expect(values).toEqual([15, 300]);
    expect(frames).toHaveLength(0);
  });

  it('runs style work before flushing a layout change and wakes for a standalone mapper finalizer', () => {
    const { ui, tick, frames, updates, startMapper } = createUI();
    ui.LayoutAnimationsManager.start(1, 0, {}, () => ({ initialValues: 0, animations: 3 }));
    startMapper(() => updates.push('style'));
    tick();
    expect(updates).toEqual(['layout', 'style', 'flush']);
    ui.__requestMapperRunFinalizer(() => updates.push('props'));
    tick();
    expect(updates.at(-1)).toBe('props');
    expect(frames).toHaveLength(0);
  });

  it('honors cancellation during a frame and drains nested microtasks through the last finalizer', () => {
    const { ui, tick, frames } = createUI();
    const order: string[] = [];
    ui.requestAnimationFrame((time) => {
      order.push('frame ' + time);
      ui.cancelAnimationFrame(cancelled);
      ui.queueMicrotask(() => ui.queueMicrotask(() => order.push('job')));
      ui.requestAnimationFrameFinalizer(() => {
        order.push('end ' + ui.__frameTimestamp);
        ui.queueMicrotask(() => order.push('last job'));
        ui.requestAnimationFrameFinalizer(() => order.push('next end'));
      });
      ui.requestAnimationFrame(() => order.push('next frame'));
    });
    const cancelled = ui.requestAnimationFrame(() => order.push('cancelled'));
    ui.requestAnimationFrame(() => order.push('second'));
    tick();
    expect(order).toEqual(['frame 10', 'job', 'second', 'end 10', 'last job']);
    expect(ui.__frameTimestamp).toBeUndefined();
    tick();
    expect(order.slice(5)).toEqual(['next frame', 'next end']);
    expect(frames).toHaveLength(0);
  });

  it('drives UI timeouts and intervals until the last scheduled callback is cancelled', () => {
    const { ui, tick, frames } = createUI();
    const times: (number | undefined)[] = [];
    const timer = ui.setTimeout(() => times.push(-1), 30);
    ui.setTimeout(() => times.push(ui.__frameTimestamp), 20);
    const interval = ui.setInterval(() => times.push(ui.__frameTimestamp), 10);
    tick();
    ui.clearTimeout(timer);
    tick();
    ui.clearInterval(interval);
    tick();
    expect(times).toEqual([10, 20, 20]);
    expect(frames).toHaveLength(0);
  });

  it('keeps the native frame pending across a legacy manual flush', () => {
    const { ui, tick, frames } = createUI();
    const times: number[] = [];
    ui.requestAnimationFrame((time) => {
      times.push(time);
      ui.requestAnimationFrame((next) => times.push(next));
    });
    ui.__flushAnimationFrame(5);
    expect(times).toEqual([5]);
    tick();
    expect(times).toEqual([5, 10]);
    expect(frames).toHaveLength(0);
  });

  it.each(['frame', 'microtask'])('keeps pending callbacks ahead of new work when a %s throws', (source) => {
    const { ui, tick, frames } = createUI();
    const order: string[] = [];
    ui.requestAnimationFrame(() => {
      order.push('failed');
      ui.requestAnimationFrame((time) => order.push('new ' + time));
      const fail = () => {
        throw new Error(source);
      };
      if (source === 'frame') fail();
      else ui.queueMicrotask(fail);
    });
    ui.setTimeout(() => order.push('timer ' + ui.__frameTimestamp), 0);
    const cancelled = ui.requestAnimationFrame(() => order.push('cancelled'));
    expect(tick).toThrow(source);
    expect(ui.__frameTimestamp).toBeUndefined();
    expect(order).toEqual(['failed']);
    ui.cancelAnimationFrame(cancelled);
    tick();
    expect(order).toEqual(['failed', 'timer 20', 'new 20']);
    expect(frames).toHaveLength(0);
  });

  it('wakes for the rest of an interrupted frame even without new requests', () => {
    const { ui, tick, frames } = createUI();
    const values: number[] = [];
    ui.requestAnimationFrame(() => {
      throw new Error('interrupted');
    });
    ui.requestAnimationFrame((time) => values.push(time));
    expect(tick).toThrow('interrupted');
    tick();
    expect(values).toEqual([20]);
    expect(frames).toHaveLength(0);
  });

  it('resumes unprocessed finalizers ahead of newly registered work after a throw', () => {
    const { ui, tick, frames, startMapper } = createUI();
    const order: string[] = [];
    ui.requestAnimationFrameFinalizer(() => {
      ui.requestAnimationFrameFinalizer(() => order.push('new'));
      throw new Error('end');
    });
    startMapper(() => order.push('style'));
    expect(tick).toThrow('end');
    tick();
    expect(order).toEqual(['style', 'new']);
    expect(frames).toHaveLength(0);
  });

  it('finishes updating pending styles after an earlier mapper throws', () => {
    const { tick, frames, startMapper } = createUI();
    const values: number[] = [];
    startMapper(() => {
      throw new Error('mapper');
    });
    startMapper(() => values.push(42));
    expect(tick).toThrow('mapper');
    tick();
    expect(values).toEqual([42]);
    expect(frames).toHaveLength(0);
  });
});

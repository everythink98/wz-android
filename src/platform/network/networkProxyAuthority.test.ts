import { setImmediate } from 'node:timers/promises';
import { NativeModules } from 'react-native';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAppNetworkProxy, restoreBackgroundNetworkProxy } from './networkProxyAuthority';

const io = vi.hoisted(() => ({
  read: vi.fn<() => Promise<string | null>>(),
  system: vi.fn<() => Promise<string>>(async () => 'wifi'),
  apply: vi.fn<(profile: unknown) => Promise<{ ok: boolean }>>()
}));
vi.mock('expo-secure-store', () => ({ getItemAsync: io.read }));
vi.mock('react-native', () => ({
  NativeModules: { NetworkProxyModule: { applyProxy: io.apply, getSystemNetworkType: io.system } }
}));

const events = ['register A', 'register B', 'release A', 'release B', 'restore', 'disk'] as const;
type Event = (typeof events)[number];

function* schedules(prefix: Event[] = []): Generator<Event[]> {
  if (prefix.length === events.length) yield prefix;
  for (const event of events) {
    if (prefix.includes(event)) continue;
    if (event === 'release A' && !prefix.includes('register A')) continue;
    if (event === 'release B' && !prefix.includes('register B')) continue;
    yield* schedules([...prefix, event]);
  }
}

function ownerAt(events: readonly Event[]) {
  const last = events.findLast((event) => event === 'register A' || event === 'register B');
  if (last === 'register A') return events.includes('release A') ? 'headless after A' : 'A';
  if (last === 'register B') return events.includes('release B') ? 'headless after B' : 'B';
  return 'initial headless';
}

function expectedEffects(prefix: readonly Event[]): string[] {
  const start = prefix.indexOf('restore');
  if (start < 0) return [];
  const initial = ownerAt(prefix.slice(0, start));
  if (initial === 'A' || initial === 'B') return [`ready ${initial}`, 'success'];
  const disk = prefix.indexOf('disk');
  if (disk < 0) return ['read'];
  const owner = ownerAt(prefix.slice(0, Math.max(start, disk) + 1));
  if (owner === initial) return ['read', 'apply', 'success'];
  if (owner === 'A' || owner === 'B') return ['read', `ready ${owner}`, 'success'];
  return ['read', 'stale'];
}

describe('background network proxy authority', () => {
  beforeEach(() => {
    io.read.mockReset();
    io.apply.mockReset();
    io.system.mockReset();
  });

  it('applies the selected DoH endpoint on a headless start', async () => {
    const endpoint = 'https://resolver.example/dns-query';
    io.read.mockResolvedValueOnce(JSON.stringify({ enabled: false, activeId: null, profiles: [], dohUrl: endpoint }));
    io.apply.mockResolvedValueOnce({ ok: true });
    await restoreBackgroundNetworkProxy(() => undefined);
    expect(io.apply).toHaveBeenLastCalledWith({ protocol: 'doh', endpoint });
  });

  it('keeps older bridges without network queries and explicit forced DoH usable', async () => {
    const endpoint = 'https://resolver.example/dns-query';
    const settings = { enabled: false, activeId: null, profiles: [], dohUrl: endpoint };
    const previous = NativeModules.NetworkProxyModule;
    const applyProxy = vi.fn(async () => ({ ok: true }));
    const unavailable = () => {
      throw new Error('bridge unavailable');
    };
    try {
      NativeModules.NetworkProxyModule = { applyProxy };
      io.read.mockResolvedValueOnce(JSON.stringify(settings));
      await restoreBackgroundNetworkProxy(() => undefined);
      NativeModules.NetworkProxyModule = { applyProxy, getSystemNetworkState: unavailable };
      io.read.mockResolvedValueOnce(JSON.stringify({ ...settings, forceDoh: true }));
      await restoreBackgroundNetworkProxy(() => undefined);
      io.read.mockResolvedValueOnce(JSON.stringify(settings));
      await expect(restoreBackgroundNetworkProxy(() => undefined)).rejects.toThrow(/VPN/);
      const route = { protocol: 'doh', endpoint };
      expect(applyProxy.mock.calls).toEqual([[route], [route]]);
    } finally {
      NativeModules.NetworkProxyModule = previous;
    }
  });

  it('honors VPN priority, forced DoH, and independent ECH addresses on a headless start', async () => {
    const dns = { name: '解析', url: 'https://dns.example/', seeds: ['1.1.1.1'] };
    const ech = { name: '配置', url: 'https://ech.example/', seeds: ['8.8.8.8'] };
    const route = { protocol: 'doh', endpoint: dns.url, seeds: dns.seeds, echEndpoint: ech.url, echSeeds: ech.seeds };
    const state = {
      enabled: false,
      activeId: null,
      profiles: [],
      dohUrl: dns.url,
      echUrl: ech.url,
      dohServices: [dns, ech]
    };
    for (const [network, forceDoh, expected] of [
      ['wifi', false, route],
      ['vpn', false, null],
      ['vpn', true, route]
    ] as const) {
      io.read.mockResolvedValueOnce(JSON.stringify({ ...state, forceDoh }));
      io.system.mockResolvedValue(network);
      io.apply.mockResolvedValueOnce({ ok: true });
      await restoreBackgroundNetworkProxy(() => undefined);
      expect(io.apply).toHaveBeenLastCalledWith(expected);
    }
  });

  it('uses only the current owner across every order of two app lifetimes and one settings read', async () => {
    let completed = 0;
    let stale = 0;
    for (const order of schedules()) {
      const disk = Promise.withResolvers<string | null>();
      const effects: string[] = [];
      const release: Partial<Record<'A' | 'B', () => void>> = {};
      io.read.mockImplementation(() => {
        effects.push('read');
        return disk.promise;
      });
      io.apply.mockImplementation(async (profile) => {
        expect(profile).toBeNull();
        effects.push('apply');
        return { ok: true };
      });
      const register = (name: 'A' | 'B') =>
        registerAppNetworkProxy(async () => {
          effects.push(`ready ${name}`);
        });
      const handlers: Record<Event, () => void> = {
        'register A': () => {
          release.A = register('A');
        },
        'register B': () => {
          release.B = register('B');
        },
        'release A': () => release.A!(),
        'release B': () => release.B!(),
        disk: () => disk.resolve(null),
        restore: () => {
          void restoreBackgroundNetworkProxy(() => {}).then(
            () => effects.push('success'),
            (error: unknown) =>
              effects.push(
                error instanceof Error && error.message === '代理运行时已变化' ? 'stale' : 'unexpected error'
              )
          );
        }
      };
      try {
        for (const [index, event] of order.entries()) {
          handlers[event]();
          await setImmediate();
          const prefix = order.slice(0, index + 1);
          expect(effects, prefix.join(' → ')).toEqual(expectedEffects(prefix));
        }
        if (effects.at(-1) === 'stale') stale++;
        else completed++;
      } finally {
        disk.resolve(null);
        release.A?.();
        release.B?.();
      }
    }
    expect({ completed, stale }).toEqual({ completed: 168, stale: 12 });
  });
});

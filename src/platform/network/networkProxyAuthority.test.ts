import { setImmediate } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { registerAppNetworkProxy, restoreBackgroundNetworkProxy } from './networkProxyAuthority';

const io = vi.hoisted(() => ({
  read: vi.fn<() => Promise<string | null>>(),
  apply: vi.fn<(profile: unknown) => Promise<{ ok: boolean }>>()
}));
vi.mock('expo-secure-store', () => ({ getItemAsync: io.read }));
vi.mock('react-native', () => ({ NativeModules: { NetworkProxyModule: { applyProxy: io.apply } } }));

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
  it('applies the selected DoH endpoint on a headless start', async () => {
    const endpoint = 'https://resolver.example/dns-query';
    io.read.mockResolvedValueOnce(JSON.stringify({ enabled: false, activeId: null, profiles: [], dohUrl: endpoint }));
    io.apply.mockResolvedValueOnce({ ok: true });
    await restoreBackgroundNetworkProxy(() => undefined);
    expect(io.apply).toHaveBeenLastCalledWith({ protocol: 'doh', endpoint });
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

import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';
import {
  activeNetworkRoute,
  applyNetworkProxy,
  loadNetworkProxyState,
  readSystemNetworkType,
  type NetworkRoute
} from './networkProxy';

type ProxyAuthority = { kind: 'headless' } | { kind: 'app'; ready: () => Promise<void> };

let authority: ProxyAuthority = { kind: 'headless' };
const nativeApplications = createKeyedSerialRunner<null>();

export function applyForegroundNetworkProxy(profile: NetworkRoute | null, assertActive: () => void) {
  return nativeApplications.run(null, () => {
    assertActive();
    return applyNetworkProxy(profile);
  });
}

export function registerAppNetworkProxy(ready: () => Promise<void>) {
  const owner: ProxyAuthority = { kind: 'app', ready };
  authority = owner;
  return () => {
    if (authority === owner) authority = { kind: 'headless' };
  };
}

export async function restoreBackgroundNetworkProxy(assertActive: () => void) {
  assertActive();
  const initial = authority;
  if (initial.kind === 'headless') {
    const state = await loadNetworkProxyState();
    assertActive();
    await nativeApplications.run(null, async () => {
      const systemNetwork = state.dohUrl ? await readSystemNetworkType() : undefined;
      assertActive();
      // The foreground owner may have taken over while this operation was queued.
      if (authority !== initial) return;
      try {
        await applyNetworkProxy(activeNetworkRoute(state, systemNetwork));
      } catch (error) {
        if (authority === initial) throw error;
      }
    });
  }

  const current = authority;
  if (current.kind === 'app') await current.ready();
  assertActive();
  if (current !== authority || (current.kind === 'headless' && current !== initial)) {
    throw new Error('代理运行时已变化');
  }
}

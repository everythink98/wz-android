import * as SecureStore from 'expo-secure-store';
import { sourceCatalog } from '@/domain/forum/sourceCatalog';
import type { SessionSite } from '@/domain/session/siteSessionState';
import {
  readManagedCookieHeader as readManagedCookieHeaderFromNative,
  type ManagedCookieReadResult
} from '@/platform/network/managedCookies';

const legacyKeys = {
  nodeseek: { access: 'nodeseek-access', header: 'nodeseek-cookie-header' },
  linuxdo: { access: 'linuxdo-clearance' },
  yaohuo: { header: 'yaohuo-cookie-header' }
} as const;

export function legacyCookieSnapshotKeys(source: SessionSite): string[] {
  return Object.values(legacyKeys[source]);
}

type SecureStorePort = Pick<typeof SecureStore, 'deleteItemAsync' | 'getItemAsync'>;

function legacyUserAgent(raw: string | null) {
  if (!raw) {
    return '';
  }
  try {
    const parsed = JSON.parse(raw) as { userAgent?: unknown };
    return typeof parsed.userAgent === 'string' ? parsed.userAgent.trim() : '';
  } catch {
    return '';
  }
}

export async function migrateLegacyCookieSnapshots({
  enabledSources,
  isCurrent,
  restoreUserAgent,
  readManagedCookieHeader = readManagedCookieHeaderFromNative,
  secureStore = SecureStore
}: {
  enabledSources: readonly SessionSite[];
  isCurrent: () => boolean;
  restoreUserAgent: (site: 'nodeseek' | 'linuxdo', userAgent: string) => Promise<void>;
  readManagedCookieHeader?: (exactUrl: string) => Promise<ManagedCookieReadResult>;
  secureStore?: SecureStorePort;
}) {
  async function migrate(site: SessionSite, path: string) {
    if (!enabledSources.includes(site)) return 'skipped' as const;
    const keys = legacyCookieSnapshotKeys(site);
    const snapshots = await Promise.all(keys.map((key) => secureStore.getItemAsync(key)));
    if (!isCurrent()) return 'cancelled' as const;
    if (snapshots.every((snapshot) => snapshot === null)) return 'absent' as const;

    const read = await readManagedCookieHeader(sourceCatalog[site].baseUrl + path);
    if (!isCurrent()) return 'cancelled' as const;
    if (read.status !== 'ok') return 'retained' as const;
    if (site !== 'yaohuo') {
      const userAgent = legacyUserAgent(snapshots[keys.indexOf(legacyKeys[site].access)] ?? null);
      if (userAgent) await restoreUserAgent(site, userAgent);
    }
    if (!isCurrent()) return 'cancelled' as const;
    await Promise.all(keys.map((key) => secureStore.deleteItemAsync(key)));
    return 'migrated' as const;
  }

  const [nodeseek, linuxdo, yaohuo] = await Promise.all([
    migrate('nodeseek', '/'),
    migrate('linuxdo', '/session/current.json'),
    migrate('yaohuo', '/wapindex.aspx?sid=-2')
  ]);
  return { linuxdo, nodeseek, yaohuo };
}

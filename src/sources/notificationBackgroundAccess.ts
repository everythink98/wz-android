import { readWebViewUserAgent } from '@/platform/storage/webViewUserAgent';
import type { NotificationAdapterAccess } from './notificationAdapter';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import { getCurrentUserIdentity } from './sourceRead';
import { sanitizeWebViewUserAgent } from '@/platform/android/userAgent';
import { withFetchGuard } from '@/platform/network/request';

export async function probeBackgroundNotificationAccess(
  source: NotificationSource,
  signal: AbortSignal,
  assertCurrent: () => Promise<void>
): Promise<NotificationAdapterAccess | null> {
  const saved = await (source === 'nodeseek' || source === 'linuxdo' ? readWebViewUserAgent(source) : null);
  const userAgent = sanitizeWebViewUserAgent(saved ?? undefined) || undefined;
  await assertCurrent();
  const profile = await getCurrentUserIdentity({
    source,
    fetcher: withFetchGuard(fetch, assertCurrent),
    nodeSeekAuthenticated: source === 'nodeseek',
    nodeSeekUserAgent: source === 'nodeseek' ? userAgent : undefined,
    discourseAuth: source === 'linuxdo' ? { authenticated: true, userAgent } : undefined,
    signal,
    timeoutMs: 0
  });
  const userId = profile.id.trim();
  const username = profile.username.trim();
  if (!userId) return null;
  return {
    fetcher: fetch,
    identityKey: `${source}:${userId}`,
    userId,
    ...(username ? { username } : {}),
    signal,
    timeoutMs: 0,
    ...(userAgent ? { userAgent } : {})
  };
}

import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import type { NotificationAdapterAccess } from './notificationAdapter';
import { confirmedAccountIdentityKey, type SiteSessionViewModel } from '@/domain/session/siteSessionState';
import type { Fetcher } from '@/platform/network/request';

export async function readForegroundNotificationAccess({
  fetcher,
  session,
  source,
  userAgent
}: {
  fetcher: Fetcher;
  session: SiteSessionViewModel;
  source: NotificationSource;
  userAgent?: string;
}): Promise<NotificationAdapterAccess> {
  const identityKey = session.site === source ? confirmedAccountIdentityKey(session) : undefined;
  const userId = session.currentUser?.id.trim();
  const username = String(session.currentUser?.username || '').trim();
  if (!identityKey || !userId) {
    throw Object.assign(new Error('账号身份尚未确认'), { source, loginRequired: true });
  }
  return {
    fetcher,
    identityKey,
    userId,
    ...(username ? { username } : {}),
    ...(userAgent ? { userAgent } : {})
  };
}

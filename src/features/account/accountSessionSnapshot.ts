import type { AccountSessionSnapshot, SessionSite } from '@/domain/session/siteSessionState';

export type ReadAccountSnapshot = (source: SessionSite) => AccountSessionSnapshot;
export { nodeSeekLoginCookies } from '@/platform/network/managedCookies';

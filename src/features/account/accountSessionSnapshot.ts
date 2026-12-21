import { accountQueryKeys, appQueryClient } from '@/platform/query/serverState';
import {
  createAccountSessionSnapshot,
  type AccountSessionSnapshot,
  type SessionSite
} from '@/domain/session/siteSessionState';

export const nodeSeekLoginCookies: readonly string[] = ['session', 'connect.sid', 'sid'];

export function getCachedAccountSnapshot(source: SessionSite) {
  return appQueryClient.getQueryData<AccountSessionSnapshot>(accountQueryKeys.snapshot(source));
}

export function readAccountSessionSnapshot(source: SessionSite) {
  return getCachedAccountSnapshot(source) || createAccountSessionSnapshot(source);
}

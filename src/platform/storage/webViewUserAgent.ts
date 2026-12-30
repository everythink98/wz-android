import * as SecureStore from 'expo-secure-store';
import { LINUXDO_USER_AGENT_STORAGE_KEY, NODESEEK_USER_AGENT_STORAGE_KEY } from '@/platform/android/userAgent';

export type UserAgentSite = 'nodeseek' | 'linuxdo';
const storageKey = (site: UserAgentSite) =>
  site === 'nodeseek' ? NODESEEK_USER_AGENT_STORAGE_KEY : LINUXDO_USER_AGENT_STORAGE_KEY;

export function readWebViewUserAgent(site: UserAgentSite) {
  return SecureStore.getItemAsync(storageKey(site));
}

export function saveWebViewUserAgent(site: UserAgentSite, value: string) {
  return SecureStore.setItemAsync(storageKey(site), value);
}

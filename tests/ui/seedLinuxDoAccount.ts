import { checkedAccountSnapshot } from '../helpers/accountSessions';
import { accountQueryKeys, appQueryClient } from '@/platform/query/serverState';

export function seedLinuxDoAccount(username = 'alice') {
  const snapshot = checkedAccountSnapshot('linuxdo', {
    source: 'linuxdo',
    id: username,
    username,
    url: `https://linux.do/u/${username}`
  });
  appQueryClient.setQueryData(accountQueryKeys.snapshot('linuxdo'), snapshot);
  return snapshot;
}

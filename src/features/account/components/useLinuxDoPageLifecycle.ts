import { useId, useLayoutEffect } from 'react';
import {
  openLinuxDoPage,
  recordLinuxDoPage,
  type LinuxDoPageAction,
  type LinuxDoPageEntry
} from '@/platform/network/networkProxy';

const sites = new Map([
  ['https://cdk.linux.do', 'cdk-page'],
  ['https://linux.do', 'forum-page'],
  ['https://credit.linux.do', 'credit-page'],
  ['https://connect.linux.do', 'connect-page']
]);

export function useLinuxDoPageLifecycle(active: boolean, key: number, entry: LinuxDoPageEntry) {
  const id = useId() + '-' + key;
  useLayoutEffect(() => {
    if (!active) return;
    return openLinuxDoPage(id, entry);
  }, [active, entry, id]);

  return (action: LinuxDoPageAction, url: string) => {
    if (!active || !url) return;
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      return;
    }
    const page = sites.get(origin);
    if (page) recordLinuxDoPage(id, page, action);
  };
}

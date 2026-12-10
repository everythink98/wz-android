import { isLinuxDoBrowserRequestPair } from '@/sources/linuxdo/browserFallback';
import { isNodeSeekBrowserRequestPair } from '@/sources/nodeseek/browserFallback';

export function isBrowserReadPair(source: 'linuxdo' | 'nodeseek', loadedUrl: string, requestUrl: string) {
  return source === 'linuxdo'
    ? isLinuxDoBrowserRequestPair(loadedUrl, requestUrl)
    : isNodeSeekBrowserRequestPair(loadedUrl, requestUrl);
}

export {
  createLinuxDoWebViewFallbackFetcher,
  isLinuxDoRequestUrl,
  LinuxDoHiddenBrowserFailureError,
  type LinuxDoHiddenBrowserFailureReason
} from '@/sources/linuxdo/browserFallback';
export { createNodeSeekWebViewFallbackFetcher, isNodeSeekRequestUrl } from '@/sources/nodeseek/browserFallback';

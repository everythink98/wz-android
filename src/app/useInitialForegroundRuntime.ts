import { useCallback, useState } from 'react';
import type { Screen } from '@/ui/navigation/types';

export function useInitialForegroundRuntime() {
  const [feedContentReady, showFeed] = useState(false);
  const [catalogReady, finishCatalog] = useState(false);
  const [leftFeed, leaveFeed] = useState(false);

  return {
    feedContentReady,
    initialForegroundReady: leftFeed || (feedContentReady && catalogReady),
    onFeedInitialContentReady: useCallback(() => showFeed(true), []),
    onCatalogSettled: useCallback((settled: boolean) => {
      if (settled) finishCatalog(true);
    }, []),
    onDestinationReady: useCallback((screen: Screen) => {
      // Leaving Feed can cancel both startup reads, including a switch to Search.
      if (screen !== 'feed') leaveFeed(true);
    }, [])
  };
}

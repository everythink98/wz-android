import { useCallback, useReducer } from 'react';
import type { Screen } from '@/ui/navigation/types';

// Each signal is permanent for this launch. A deep link may be ready before Feed mounts.
const initial = { feed: false, catalog: false, destination: false };

function markReady(current: typeof initial, part: keyof typeof initial) {
  return current[part] ? current : { ...current, [part]: true };
}

export function useInitialForegroundRuntime() {
  const [{ feed, catalog, destination }, dispatch] = useReducer(markReady, initial);
  return {
    feedContentReady: feed,
    initialForegroundReady: destination || (feed && catalog),
    onDestinationReady: useCallback((screen: Screen) => {
      if (screen !== 'feed' && screen !== 'search') dispatch('destination');
    }, []),
    onCatalogSettled: useCallback((settled: boolean) => {
      if (settled) dispatch('catalog');
    }, []),
    onFeedInitialContentReady: useCallback(() => dispatch('feed'), [])
  };
}

import { createContext, useCallback, useContext, useSyncExternalStore, type ReactNode } from 'react';
import type { ImageURISource } from 'react-native';
import { compatibleImageRequestIdentity } from './compatibleImageSources';

const OriginalImageUpgradeContext = createContext(true);
const MAX_DISPLAY_RECORDS = 512;
// Each successful display stays distinguishable even after its previous record was evicted.
const displays = new Map<string, symbol>();
const displayListeners = new Map<string, Set<() => void>>();

function pruneDisplays() {
  if (displays.size <= MAX_DISPLAY_RECORDS) return;
  for (const identity of displays.keys()) {
    if (displayListeners.has(identity)) continue;
    displays.delete(identity);
    return;
  }
}

function promoteDisplay(identity: string) {
  const display = displays.get(identity);
  if (display) {
    displays.delete(identity);
    displays.set(identity, display);
  }
}

export function OriginalImageUpgradeBoundary({ children, enabled }: { children: ReactNode; enabled: boolean }) {
  const parentEnabled = useContext(OriginalImageUpgradeContext);
  return (
    <OriginalImageUpgradeContext.Provider value={parentEnabled && enabled}>
      {children}
    </OriginalImageUpgradeContext.Provider>
  );
}

export function useOriginalImageUpgradeEnabled() {
  return useContext(OriginalImageUpgradeContext);
}

export function originalImageDisplayIdentity(source: ImageURISource | null) {
  return source?.uri ? compatibleImageRequestIdentity(source) : '';
}

export function markOriginalImageDisplayed(identity: string) {
  if (!identity) {
    return;
  }
  const alreadyOverCapacity = displays.size > MAX_DISPLAY_RECORDS;
  displays.delete(identity);
  displays.set(identity, Symbol());
  // An over-capacity map contains only subscribed identities; only this update can introduce an unprotected one.
  if (alreadyOverCapacity) {
    if (!displayListeners.has(identity)) displays.delete(identity);
  } else {
    pruneDisplays();
  }
  displayListeners.get(identity)?.forEach((listener) => listener());
}

export function lastOriginalImageDisplay(identity: string) {
  return displays.get(identity);
}

export function subscribeOriginalImageIdentity(identity: string, listener: () => void) {
  if (!identity) {
    return () => {};
  }
  promoteDisplay(identity);
  const listeners = displayListeners.get(identity) || new Set<() => void>();
  listeners.add(listener);
  displayListeners.set(identity, listeners);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    listeners.delete(listener);
    if (!listeners.size) {
      displayListeners.delete(identity);
      if (displays.size > MAX_DISPLAY_RECORDS) displays.delete(identity);
    }
  };
}

export function useLastOriginalImageDisplay(identity: string) {
  const subscribe = useCallback(
    (listener: () => void) => subscribeOriginalImageIdentity(identity, listener),
    [identity]
  );
  const snapshot = useCallback(() => lastOriginalImageDisplay(identity), [identity]);
  return useSyncExternalStore(subscribe, snapshot, () => undefined);
}

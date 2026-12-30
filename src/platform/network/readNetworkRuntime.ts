import { useSyncExternalStore } from 'react';
import type { Source } from '@/domain/forum/sourceCatalog';
import { createListenerSet } from '@/domain/shared/listenerSet';

let generation = 0;
const sourceGenerations = new Map<Source, number>();
const listeners = createListenerSet();

export function currentReadNetworkRuntimeGeneration(source?: Source) {
  return source ? (sourceGenerations.get(source) ?? 0) : generation;
}

export function publishReadNetworkRuntimeRotation(next: number, source: Source) {
  if (!Number.isSafeInteger(next) || next <= generation) return;
  generation = next;
  sourceGenerations.set(source, next);
  listeners.notify();
}

export function useGlobalReadNetworkRuntimeGeneration() {
  return useSyncExternalStore(
    listeners.subscribe,
    currentReadNetworkRuntimeGeneration,
    currentReadNetworkRuntimeGeneration
  );
}

export function useReadNetworkRuntimeGeneration(source: Source | null | undefined) {
  const getGeneration = () => (source ? currentReadNetworkRuntimeGeneration(source) : 0);
  return useSyncExternalStore(listeners.subscribe, getGeneration, getGeneration);
}

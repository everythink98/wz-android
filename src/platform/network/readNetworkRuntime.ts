import { useSyncExternalStore } from 'react';
import type { Source } from '@/domain/forum/sourceCatalog';
import { createListenerSet } from '@/domain/shared/listenerSet';

export type ReadNetworkRuntimeSnapshot = Readonly<{
  generation: number;
  triggerSource: Source | null;
}>;

let snapshot: ReadNetworkRuntimeSnapshot = {
  generation: 0,
  triggerSource: null
};

const listeners = createListenerSet();
const sourceGenerations = new Map<Source, number>();

export function getReadNetworkRuntimeSnapshot() {
  return snapshot;
}

export function currentReadNetworkRuntimeGeneration(source?: Source) {
  return source ? (sourceGenerations.get(source) ?? 0) : snapshot.generation;
}

export function publishReadNetworkRuntimeRotation(generation: number, triggerSource: Source) {
  if (!Number.isSafeInteger(generation) || generation <= snapshot.generation) {
    return snapshot;
  }
  snapshot = { generation, triggerSource };
  sourceGenerations.set(triggerSource, generation);
  listeners.notify();
  return snapshot;
}

export const subscribeReadNetworkRuntime = listeners.subscribe;

export function useReadNetworkRuntimeSnapshot() {
  return useSyncExternalStore(
    subscribeReadNetworkRuntime,
    getReadNetworkRuntimeSnapshot,
    getReadNetworkRuntimeSnapshot
  );
}

export function useReadNetworkRuntimeGeneration(source: Source | null | undefined) {
  const getGeneration = () => (source ? currentReadNetworkRuntimeGeneration(source) : 0);
  return useSyncExternalStore(subscribeReadNetworkRuntime, getGeneration, getGeneration);
}

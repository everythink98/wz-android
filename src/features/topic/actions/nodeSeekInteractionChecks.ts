import { createListenerSet } from '@/domain/shared/listenerSet';

let pending: ReadonlySet<string> = new Set();
const listeners = createListenerSet();

export function nodeSeekInteractionCheckKey(identityKey: string, actionKey: string) {
  return JSON.stringify([identityKey, actionKey]);
}

export const nodeSeekInteractionChecks = {
  subscribe: listeners.subscribe,
  snapshot: () => pending,
  set(key: string, needsCheck: boolean) {
    if (pending.has(key) === needsCheck) return;
    const next = new Set(pending);
    if (needsCheck) next.add(key);
    else next.delete(key);
    pending = next;
    listeners.notify();
  }
};

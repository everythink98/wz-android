let pending: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

export function nodeSeekInteractionCheckKey(identityKey: string, actionKey: string) {
  return JSON.stringify([identityKey, actionKey]);
}

export const nodeSeekInteractionChecks = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  snapshot: () => pending,
  set(key: string, needsCheck: boolean) {
    if (pending.has(key) === needsCheck) return;
    const next = new Set(pending);
    if (needsCheck) next.add(key);
    else next.delete(key);
    pending = next;
    for (const listener of listeners) listener();
  }
};

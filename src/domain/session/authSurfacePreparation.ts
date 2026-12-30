type MarkerState = { kind: 'pending' } | { kind: 'persisted' } | { kind: 'failed'; error: string };
export type AuthSurfacePreparation = ReturnType<typeof createAuthSurfacePreparation>;

export function createAuthSurfacePreparation(promise: Promise<void>, changed?: () => void) {
  let marker: MarkerState = { kind: 'pending' };
  let persistence: 'pending' | 'settling' | 'persisted' = 'pending';

  return {
    promise,
    get ready() {
      return marker.kind === 'persisted';
    },
    get error() {
      return marker.kind === 'failed' ? marker.error : '';
    },
    get pending() {
      return persistence !== 'persisted';
    },
    get reusable() {
      return persistence === 'pending';
    },
    prepared() {
      if (marker.kind !== 'pending') return;
      marker = { kind: 'persisted' };
      changed?.();
    },
    failed(error: string) {
      if (marker.kind !== 'pending') return;
      marker = { kind: 'failed', error };
      changed?.();
    },
    settling() {
      if (persistence === 'pending') persistence = 'settling';
    },
    persisted() {
      persistence = 'persisted';
    }
  };
}

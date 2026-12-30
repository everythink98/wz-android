import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { StoreError } from '@/domain/store/store';
import { AppDialog } from '@/ui/controls/appDialog';
import { subscribeBackground, useOwnerSignal, useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { useStore } from './StoreContext';

interface PersonalWrite {
  id: string;
  confirm?: { title: string; message: string; label: string };
  send: (signal: AbortSignal) => Promise<string | void>;
  invalidate?: string[][];
  refreshOnSuccess?: boolean;
  unknown: string;
  onResult?: (outcome: 'confirmed' | 'unknown') => void;
}

export function useStoreAction() {
  const { scope, active, isCurrent } = useStore();
  const visit = useScopedVisit(active ? scope : null, subscribeBackground);
  const signal = useOwnerSignal(visit);
  return { visit, getSignal: () => (visit.isCurrent() && isCurrent() ? (signal() ?? undefined) : undefined) };
}

export function usePersonalWrite() {
  const { notify, queryKey } = useStore();
  const client = useQueryClient();
  const action = useStoreAction();
  const { visit, getSignal } = action;
  const lock = useRef<AbortSignal | undefined>(undefined);
  const [pending, show] = useState<{ visit: typeof visit; id: string }>();

  async function run({
    id,
    confirm,
    send,
    invalidate = [],
    unknown,
    onResult,
    refreshOnSuccess = true
  }: PersonalWrite) {
    const signal = getSignal();
    if (!signal || signal === lock.current) return;
    lock.current = signal;
    try {
      if (
        confirm &&
        !(await AppDialog.ask(
          confirm.title,
          confirm.message,
          { text: confirm.label, style: 'destructive' },
          { signal }
        ))
      )
        return;
      if (signal !== getSignal()) return;
      show({ visit, id });
      let outcome: 'confirmed' | 'unknown' = 'confirmed';
      let message: string | void;
      try {
        message = await send(signal);
      } catch (error) {
        if (error instanceof StoreError && !error.mayHaveSent) {
          if (signal !== getSignal()) return;
          notify(error.message);
          // Explicit rejection can change visible eligibility. A pre-dispatch error cannot.
          if (error.status >= 400)
            for (const key of invalidate)
              void client.refetchQueries({ queryKey: [...queryKey, ...key], type: 'active' });
          return;
        }
        outcome = 'unknown';
        message = unknown;
      }
      // Feedback belongs to this visit. A possible write still invalidates the sending account's data.
      const current = signal === getSignal();
      if (current) {
        if (message) notify(message);
        onResult?.(outcome);
      }
      for (const key of invalidate) {
        const filters = { queryKey: [...queryKey, ...key] };
        const refresh = !current || outcome !== 'confirmed' || refreshOnSuccess || client.isFetching(filters) > 0;
        void client.invalidateQueries({ ...filters, refetchType: refresh ? 'active' : 'none' });
      }
    } finally {
      if (lock.current === signal) {
        lock.current = undefined;
        if (!signal.aborted) show(undefined);
      }
    }
  }
  return { ...action, run, pending: pending?.visit === visit ? pending.id : undefined };
}

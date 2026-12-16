import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';
import { StoreError } from '@/domain/store/store';
import { AppDialog, useDialogSignal } from '@/ui/controls/appDialog';
import { useScopedVisit, type ScopedVisit } from '@/ui/hooks/useScopedVisit';
import { useStore } from './StoreContext';

type PersonalWrite = {
  id: string;
  confirm?: { title: string; message: string; label: string };
  send: (signal: AbortSignal) => Promise<string | void>;
  invalidate?: string[][];
  refreshOnSuccess?: boolean;
  unknown: string;
  onResult?: (outcome: 'confirmed' | 'unknown') => void;
};

export function useStoreAction() {
  const { active, scope, isCurrent } = useStore();
  const visit = useScopedVisit(active ? scope : null);
  const signal = useDialogSignal(active ? visit : null);
  const getSignal = useCallback(() => {
    if (visit.isCurrent() && isCurrent()) return signal() ?? undefined;
  }, [visit, isCurrent, signal]);
  return { visit, getSignal };
}

// Keep the confirmation, dispatch and receipt attached to the initiating account.
export function usePersonalWrite() {
  const client = useQueryClient();
  const { queryKey, notify } = useStore();
  const { visit, getSignal } = useStoreAction();
  const inFlight = useRef<ScopedVisit | null>(null);
  const [writing, setWriting] = useState<{ visit: ScopedVisit; id: string }>();

  const run = useCallback(
    ({ id, send, invalidate, refreshOnSuccess = true, confirm, onResult, unknown }: PersonalWrite) => {
      const signal = getSignal();
      if (!signal || inFlight.current === visit) return;
      const current = () => getSignal() === signal;
      const submit = async () => {
        if (!current() || inFlight.current === visit) return;
        inFlight.current = visit;
        setWriting({ visit, id });
        try {
          let outcome: 'confirmed' | 'unknown' | 'rejected';
          let message: string | void;
          try {
            message = await send(signal);
            outcome = 'confirmed';
          } catch (error) {
            if (error instanceof StoreError && !error.mayHaveSent) {
              message = error.message || '操作失败';
              outcome = 'rejected';
              if (error.status !== 409 && !error.code.startsWith('COUPON_')) invalidate = undefined;
            } else {
              outcome = 'unknown';
              message = unknown;
            }
          }
          if (current()) {
            if (outcome !== 'rejected') onResult?.(outcome);
            if (message) notify(message);
          }
          // A complete local update needs no second download. A concurrent read
          // can still return pre-write data, so supersede it with a fresh read.
          await Promise.all(
            invalidate?.map((key) => {
              const filters = { queryKey: [...queryKey, ...key] };
              const applied = outcome === 'confirmed' && !refreshOnSuccess && current() && !client.isFetching(filters);
              return client.invalidateQueries({ ...filters, refetchType: applied ? 'none' : 'active' });
            }) ?? []
          );
        } finally {
          if (inFlight.current === visit) {
            inFlight.current = null;
            setWriting(undefined);
          }
        }
      };
      if (confirm) {
        AppDialog.confirm(
          confirm.title,
          confirm.message,
          { text: confirm.label, style: 'destructive', onPress: submit },
          { signal }
        );
      } else {
        void submit();
      }
    },
    [client, getSignal, notify, queryKey, visit]
  );
  return { run, getSignal, visit, pending: writing?.visit === visit ? writing.id : undefined };
}

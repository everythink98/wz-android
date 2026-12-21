import { continueWebsiteVerification, type VerificationAction } from './verificationRecovery';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionSite } from '@/domain/session/siteSessionState';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import type { AccountVerificationPageProps } from './components/AccountVerificationPage';

type Request = Pick<AccountVerificationPageProps, 'target' | 'actionLabel' | 'subtitle'> & {
  isCurrent: () => boolean;
} & VerificationAction;
type Surface = { ready: Promise<void>; isCurrent: () => boolean; close: () => Promise<void> };
type Operation = {
  request: Request;
  surface: Surface;
} & (
  { phase: 'preparing' | 'visible' | 'canceling' | 'continuing' } | { phase: 'resuming'; controller: AbortController }
);

export function useAccountVerification(
  begin: (source: SessionSite) => Surface | null,
  blocked: () => boolean,
  notify: (message: string) => void
) {
  const options = useCommittedRef({ begin, blocked, notify });
  const current = useRef<Operation | null>(null);
  const [operation, setOperation] = useState<Operation | null>(null);
  const commit = useCallback((next: Operation | null) => {
    current.current = next;
    setOperation(next);
  }, []);
  const cancel = useCallback(
    (expected?: Operation) => {
      const active = current.current;
      if (!active || (expected && active !== expected)) return false;
      if (active.phase === 'resuming') {
        commit(null);
        active.controller.abort();
        active.request.read?.cancel?.();
      } else if (active.phase !== 'canceling') commit({ ...active, phase: 'canceling' });
      return true;
    },
    [commit]
  );
  const open = useCallback(
    (request: Request) => {
      if (options.current.blocked() || !request.isCurrent()) return false;
      const active = current.current;
      if (active) {
        return (
          (active.phase === 'preparing' || active.phase === 'visible') &&
          request.purpose !== 'read' &&
          active.request.purpose === request.purpose &&
          active.request.target === request.target &&
          active.surface.isCurrent() &&
          active.request.isCurrent()
        );
      }
      const surface = options.current.begin(request.target === 'connect' ? 'linuxdo' : request.target);
      if (!surface) return false;
      const next: Operation = { request, surface, phase: 'preparing' };
      commit(next);
      void surface.ready.then(
        () => {
          if (current.current === next) commit({ ...next, phase: 'visible' });
        },
        () => {
          if (current.current !== next) return;
          options.current.notify('网站验证准备失败，请稍后重试。');
          cancel(next);
        }
      );
      return true;
    },
    [cancel, commit, options]
  );
  const showReadVerification = useCallback(
    (target: 'connect' | 'yaohuo', recovery: ReadRecovery) => {
      const active = current.current?.request;
      if (active?.target === target && active.read === recovery) return true;
      const connect = target === 'connect';
      return open({
        purpose: 'read',
        target,
        actionLabel: connect ? '验证后重试等级' : '验证后继续读取',
        subtitle: connect ? '仅重试本次等级读取' : '仅重试本次妖火读取',
        isCurrent: recovery.isCurrent,
        read: recovery
      });
    },
    [open]
  );
  const showConnectVerification = useCallback(
    (recovery: ReadRecovery) => showReadVerification('connect', recovery),
    [showReadVerification]
  );
  useEffect(
    () => () => {
      const active = current.current;
      current.current = null;
      if (active?.phase === 'resuming') active.controller.abort();
      active?.request.read?.cancel?.();
      if (active?.phase !== 'resuming') void active?.surface.close().catch(() => undefined);
    },
    []
  );
  useEffect(() => {
    if (!operation || operation !== current.current) return;
    const { request, phase, surface } = operation;
    if (phase !== 'continuing' && phase !== 'canceling') return;
    // The page is unmounted. Keep the site reserved until native cookies are handed back.
    void surface.close().then(
      async () => {
        if (current.current !== operation) return;
        if (phase === 'canceling' || options.current.blocked() || !surface.isCurrent() || !request.isCurrent()) {
          commit(null);
          request.read?.cancel?.();
          return;
        }
        const controller = new AbortController();
        const active: Operation = { phase: 'resuming', controller, surface, request };
        commit(active);
        try {
          const outcome = await continueWebsiteVerification(request, request.target, controller.signal);
          if (controller.signal.aborted) return;
          commit(null);
          if (outcome === 'completed' || outcome === 'checked' || outcome === 'manual') return;
          request.read?.cancel?.();
          if (outcome !== 'stale' && surface.isCurrent())
            options.current.notify(
              outcome === 'verification-required'
                ? '网站仍需验证，请稍后重试。'
                : request.target === 'connect'
                  ? '等级读取失败，请稍后重试。'
                  : '妖火读取失败，请稍后重试。'
            );
        } catch {
          if (controller.signal.aborted) return;
          commit(null);
          request.read?.cancel?.();
          if (surface.isCurrent()) options.current.notify('验证后核对未完成，请稍后重试。');
        }
      },
      () => {
        if (current.current !== operation) return;
        commit(null);
        request.read?.cancel?.();
        options.current.notify('验证会话交接未完成，请稍后重试。');
      }
    );
  }, [commit, operation, options]);
  useEffect(() => {
    if (!operation || operation.phase === 'canceling') return;
    if (
      blocked() ||
      !operation.surface.isCurrent() ||
      (operation.phase !== 'resuming' && !operation.request.isCurrent())
    )
      cancel(operation);
  });
  const page: AccountVerificationPageProps | undefined =
    operation?.phase === 'visible' && !blocked()
      ? {
          target: operation.request.target,
          actionLabel: operation.request.actionLabel,
          subtitle: operation.request.subtitle,
          onClose: () => cancel(operation),
          onContinue: () => {
            if (current.current === operation) commit({ ...operation, phase: 'continuing' });
          }
        }
      : undefined;
  return { open, showConnectVerification, showReadVerification, page, cancel };
}

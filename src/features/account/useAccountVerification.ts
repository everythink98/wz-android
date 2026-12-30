import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isCancelledError } from '@tanstack/react-query';
import type { SessionSite } from '@/domain/session/siteSessionState';
import type { ReadRecovery } from '@/forum/readRecovery';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import type { AccountVerificationPageProps } from './components/AccountVerificationPage';
import { continueWebsiteVerification, type VerificationAction } from './verificationRecovery';

type Request = Pick<AccountVerificationPageProps, 'target' | 'actionLabel' | 'subtitle'> & {
  isCurrent: () => boolean;
  onHandoffFailure?: () => void;
} & VerificationAction;
type Surface = {
  ready: Promise<void>;
  isCurrent: () => boolean;
  close: () => Promise<void>;
};
type Verification = {
  request: Request;
  surface: Surface;
  phase: 'opening' | 'visible' | 'closing' | 'resuming';
  controller: AbortController;
};

export function useAccountVerification(
  begin: (source: SessionSite, isCurrent: () => boolean) => Surface | null,
  blocked: () => boolean,
  notify: (message: string) => void
) {
  const active = useRef<Verification | undefined>(undefined);
  const [page, display] = useState<AccountVerificationPageProps>();

  const cancel = useLatestCallback((expected: Verification | undefined = active.current) => {
    if (!expected || active.current !== expected) return false;
    active.current = undefined;
    display(undefined);
    expected.controller.abort();
    expected.request.read?.cancel?.();
    if (expected.phase === 'visible' || expected.phase === 'opening') void expected.surface.close().catch(() => {});
    return true;
  });
  useEffect(
    () => () => {
      cancel();
    },
    [cancel]
  );
  useLayoutEffect(() => {
    const operation = active.current;
    if (operation?.phase === 'visible' && (blocked() || !operation.surface.isCurrent())) cancel(operation);
  });

  const finish = useLatestCallback(async (op: Verification, resume: boolean) => {
    if (active.current !== op || op.phase !== 'visible') return;
    op.phase = 'closing';
    display(undefined);
    const { request, surface, controller } = op;
    try {
      await surface.close();
      if (controller.signal.aborted) return;
      if (!resume || !request.isCurrent()) return void cancel(op);
      op.phase = 'resuming';
      const result = await continueWebsiteVerification(request, request.target, controller.signal);
      if (controller.signal.aborted) return;
      if (result === 'completed' || result === 'checked' || result === 'manual') {
        active.current = undefined;
        return;
      }
      cancel(op);
      if (result === 'verification-required') notify('网站仍需验证，请稍后重试。');
      if (result === 'failed')
        notify(request.target === 'connect' ? '等级读取失败，请稍后重试。' : '妖火读取失败，请稍后重试。');
    } catch (error) {
      if (controller.signal.aborted || active.current !== op) return;
      if (isCancelledError(error) || !request.isCurrent()) return void cancel(op);
      if (op.phase === 'closing' && request.onHandoffFailure) {
        if (surface.isCurrent()) request.onHandoffFailure();
        cancel(op);
      } else if (cancel(op))
        notify(op.phase === 'closing' ? '验证会话交接未完成，请稍后重试。' : '验证后核对未完成，请稍后重试。');
    }
  });

  const open = useLatestCallback((request: Request) => {
    const existing = active.current?.request;
    if (
      existing &&
      request.target === existing.target &&
      request.purpose === existing.purpose &&
      request.read === existing.read
    )
      return true;
    if (active.current || blocked() || !request.isCurrent()) return false;
    const { target, actionLabel, subtitle } = request;
    const surface = begin(target === 'connect' ? 'linuxdo' : target, request.isCurrent);
    if (!surface) return false;
    const op: Verification = { request, surface, controller: new AbortController(), phase: 'opening' };
    active.current = op;
    void surface.ready.then(
      () => {
        if (active.current !== op) return;
        if (blocked() || !surface.isCurrent() || !request.isCurrent()) return void cancel(op);
        op.phase = 'visible';
        display({
          target,
          actionLabel,
          subtitle,
          onContinue: () => void finish(op, true),
          onClose: () => (request.onHandoffFailure ? void finish(op, false) : cancel(op))
        });
      },
      () => {
        if (cancel(op)) notify('网站验证准备失败，请稍后重试。');
      }
    );
    return true;
  });

  const showReadVerification = useLatestCallback(
    (target: 'connect' | 'yaohuo', read: ReadRecovery, onHandoffFailure?: () => void) =>
      open({
        target,
        purpose: 'read',
        read,
        onHandoffFailure,
        isCurrent: read.isCurrent,
        actionLabel: target === 'connect' ? '验证后重试等级' : '验证后继续读取',
        subtitle: target === 'connect' ? '仅重试本次等级读取' : '仅重试本次妖火读取'
      })
  );
  const showConnectVerification = useLatestCallback((read: ReadRecovery, onHandoffFailure: () => void) =>
    showReadVerification('connect', read, onHandoffFailure)
  );
  return { open, page, cancel, showReadVerification, showConnectVerification };
}

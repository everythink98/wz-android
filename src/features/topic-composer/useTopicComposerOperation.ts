import { useCallback, useRef, useState } from 'react';

type Operation = 'travel' | 'discarding' | 'submitting' | 'rebasing';

export function useTopicComposerOperation(isMounted: React.RefObject<boolean>) {
  const current = useRef<Operation | null>(null);
  const [visible, setVisible] = useState<Operation | null>(null);
  const isIdle = useCallback(() => current.current === null, []);
  const canChangeDraft = useCallback(() => current.current === null || current.current === 'rebasing', []);

  // Reserve immediately, but keep the editor in place while the user decides whether to leave.
  async function run<T>(kind: Operation, action: () => Promise<T>, wait?: () => Promise<boolean>) {
    if (current.current) return;
    current.current = kind;
    try {
      if (wait && !(await wait())) return;
      if (isMounted.current) setVisible(kind);
      return await action();
    } finally {
      current.current = null;
      if (isMounted.current) setVisible(null);
    }
  }
  return {
    busy: visible === 'submitting',
    traveling: visible === 'travel' || visible === 'discarding',
    isIdle,
    canChangeDraft,
    run
  };
}

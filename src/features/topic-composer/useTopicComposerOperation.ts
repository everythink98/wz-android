import { useCallback, useRef, useState } from 'react';

type Operation = { kind: 'waiting-upload' | 'travel' | 'submitting' | 'rebasing' };

export function useTopicComposerOperation(isMounted: React.RefObject<boolean>) {
  const current = useRef<Operation | null>(null);
  const [kind, setKind] = useState<Operation['kind'] | null>(null);
  const isIdle = useCallback(() => current.current === null, []);
  const canChangeDraft = useCallback(() => current.current === null || current.current.kind === 'rebasing', []);
  const isSubmitting = useCallback(() => current.current?.kind === 'submitting', []);
  const begin = useCallback(
    (kind: Operation['kind']) => {
      if (current.current) return null;
      const run = { kind };
      current.current = run;
      if (isMounted.current) setKind(kind);
      return run;
    },
    [isMounted]
  );

  const travelAfterUploads = useCallback(
    (run: Operation) => {
      if (current.current !== run || run.kind !== 'waiting-upload') return false;
      run.kind = 'travel';
      if (isMounted.current) setKind(run.kind);
      return true;
    },
    [isMounted]
  );
  const release = useCallback(
    (run: Operation) => {
      if (current.current !== run) return;
      current.current = null;
      if (isMounted.current) setKind(null);
    },
    [isMounted]
  );
  return {
    busy: kind === 'submitting',
    traveling: kind === 'travel',
    isIdle,
    isSubmitting,
    canChangeDraft,
    begin,
    travelAfterUploads,
    release
  };
}

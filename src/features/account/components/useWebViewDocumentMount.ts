import { useCallback, useLayoutEffect, useRef } from 'react';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

export function useWebViewDocumentMount(onMount: (() => () => void) | undefined, generation: string) {
  const mount = useCommittedRef(onMount);
  const active = useRef<string | null>(null);
  useLayoutEffect(() => {
    active.current = generation;
    const unmount = mount.current?.();
    return () => {
      active.current = null;
      unmount?.();
    };
  }, [generation, mount]);
  return useCallback(() => active.current === generation, [generation]);
}

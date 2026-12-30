import { useCallback, useRef, useState } from 'react';

// 同一帧内的下一次操作必须看到刚提交的值，例如连续点击付款、提交前修改草稿。
export function useImmediateState<T>(initial: T | (() => T)): readonly [T, { readonly current: T }, (next: T) => void] {
  const [snapshot, render] = useState<T>(initial);
  const latest = useRef(snapshot);
  const publish = useCallback((next: T) => {
    latest.current = next;
    render(() => next);
  }, []);
  return [snapshot, latest, publish];
}

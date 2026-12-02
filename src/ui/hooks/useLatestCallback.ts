import { useCallback } from 'react';
import { useCommittedRef } from './useCommittedRef';

export function useLatestCallback<Arguments extends unknown[], Result>(callback: (...args: Arguments) => Result) {
  const callbackRef = useCommittedRef(callback);
  return useCallback((...args: Arguments) => callbackRef.current(...args), [callbackRef]);
}

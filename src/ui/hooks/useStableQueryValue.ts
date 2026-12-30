import { replaceEqualDeep } from '@tanstack/react-query';
import { useRef } from 'react';
import { useCommitRefValue } from './useCommittedRef';

// Preserve references for equal, immutable query inputs. Interrupted renders cannot replace the last committed value.
export function useStableQueryValue<T>(value: T): T {
  const previous = useRef(value);
  const stable = replaceEqualDeep(previous.current, value);
  useCommitRefValue(previous, stable);
  return stable;
}

import type { RefObject } from 'react';

// Keep the ref returned by useRef stable. Initialization runs during render, so the factory must be pure.
export function initializeRef<T extends object>(
  ref: RefObject<T | null>,
  create: () => T
): asserts ref is RefObject<T> {
  if (ref.current === null) ref.current = create();
}

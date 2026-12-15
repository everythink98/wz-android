import { act, waitFor } from '@testing-library/react-native';

// Keep React's thenable and wait for the action without passing its result to act.
export function actAndWait(run: () => unknown) {
  return act(async () => {
    await run();
  });
}

// Flush the initial render while leaving the operation pending for race tests.
export function actStart<T>(run: () => T) {
  return act(async () => ({ pending: run() }));
}

export function actResolveAndWait<Args extends unknown[]>(
  gate: { resolve: (...args: Args) => void },
  readPending: () => unknown,
  ...args: Args
) {
  return actAndWait(() => {
    gate.resolve(...args);
    return readPending();
  });
}

export function actRejectAndWait(
  gate: { reject: (reason: unknown) => void },
  readPending: () => unknown,
  reason: unknown
) {
  return actAndWait(() => {
    gate.reject(reason);
    return readPending();
  });
}

// Local query and hook updates usually arrive on the next turn. Keep the normal
// timeout and use the library's default cadence for clocks and native events.
export function waitForState(check: () => void) {
  return waitFor(check, { interval: 10 });
}

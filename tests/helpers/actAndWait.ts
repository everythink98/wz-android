import { act } from '@testing-library/react-native';

// Keep React's thenable and wait for the action without passing its result to act.
export function actAndWait(run: () => unknown) {
  return act(async () => {
    await run();
  });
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

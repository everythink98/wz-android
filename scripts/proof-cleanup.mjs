/**
 * Run synchronous cleanup steps in order, retaining even falsy thrown values.
 * @param {{ error: unknown } | undefined} failure
 * @param {string} message
 * @param {ReadonlyArray<() => unknown>} steps
 * @param {unknown[]} [errors] Shared only when a later report step needs earlier cleanup outcomes.
 */
export function runProofCleanup(failure, message, steps, errors = []) {
  for (const cleanup of steps) {
    try {
      cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  if (!errors.length) return;
  if (failure) errors.unshift(failure.error);
  if (errors.length === 1) throw errors[0];
  throw new AggregateError(errors, message);
}

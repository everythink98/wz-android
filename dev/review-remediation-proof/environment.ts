// The host restores the four shared databases, including notification settings.
// The app owns only the process-wide network block and the current run's receipts.
let running = false;

export async function withReviewProofEnvironment(run: () => Promise<void>, cleanup: () => void) {
  if (running) throw new Error('Review proof environment already owned');
  running = true;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('Uncontrolled network denied by isolated proof');
  };
  let failure: { error: unknown } | undefined;
  try {
    await run();
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    try {
      cleanup();
    } catch (error) {
      if (failure) throw new AggregateError([failure.error, error], 'Proof execution and cleanup failed');
      throw error;
    } finally {
      globalThis.fetch = original;
      running = false;
    }
  }
}

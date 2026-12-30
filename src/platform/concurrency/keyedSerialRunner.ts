type SerialJob = () => void;

export function createKeyedSerialRunner<K>(dispatch: 'direct' | 'after-reaction' = 'direct') {
  // A key remains occupied while its next job is waiting for delayed dispatch.
  const queues = new Map<K, SerialJob[]>();
  const dispatchJob = (job: SerialJob) => {
    if (dispatch === 'after-reaction') void Promise.resolve().then(job);
    else job();
  };

  return {
    run<T>(key: K, operation: () => Promise<T>): Promise<T> {
      const { promise: ready, resolve: start } = Promise.withResolvers<void>();
      const result = ready.then(operation);
      const waiting = queues.get(key);
      const queue = waiting ?? [];
      const finish = () => {
        const next = queue.shift();
        if (next) dispatchJob(next);
        else queues.delete(key);
      };
      // Direct mode releases the next gate in the settlement reaction, before observer follow-up microtasks.
      void result.then(finish, finish);
      if (waiting) {
        waiting.push(start);
      } else {
        queues.set(key, queue);
        dispatchJob(start);
      }
      return result;
    }
  };
}

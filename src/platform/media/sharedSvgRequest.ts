import { RequestTimeoutError } from '@/platform/network/request';

type SvgResult<T> = { error: unknown } | { value: T };
type PendingSvg<T> = {
  subscribers: Set<(result: SvgResult<T>) => void>;
  cancel: () => void;
};

/** One native operation can serve several images. Only the last departure owns cancellation. */
export class SharedSvgRequest<T> {
  private state: PendingSvg<T> | SvgResult<T>;

  constructor(
    cancel: () => void,
    private readonly canceledValue: () => T
  ) {
    this.state = { subscribers: new Set(), cancel };
  }

  subscribe(signal?: AbortSignal, onTimeout?: () => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const state = this.state;
      if ('value' in state) return resolve(signal?.aborted ? this.canceledValue() : state.value);
      if ('error' in state) return reject(state.error);
      const finish = (result: SvgResult<T>) => {
        signal?.removeEventListener('abort', abort);
        if ('error' in result) {
          reject(result.error);
          if (result.error instanceof RequestTimeoutError) onTimeout?.();
        } else resolve(result.value);
      };
      const abort = () => {
        if (!state.subscribers.delete(finish)) return;
        signal?.removeEventListener('abort', abort);
        if (this.state === state && state.subscribers.size === 0) state.cancel();
        try {
          resolve(this.canceledValue());
        } catch (error) {
          reject(error);
        }
      };
      state.subscribers.add(finish);
      signal?.addEventListener('abort', abort);
      if (signal?.aborted) abort();
    });
  }

  async run(work: () => Promise<T>) {
    const pending = this.state;
    if (!('subscribers' in pending)) return;
    let result: SvgResult<T>;
    try {
      result = { value: await work() };
    } catch (error) {
      result = { error };
    }
    this.state = result;
    for (const finish of pending.subscribers) finish(result);
  }
}

import { preparePendingPollText } from '@/sources/nodeseek/pendingPolls';

export function observePendingPollText(
  metrics: { splitInputChars: number; sliceOutputChars: number; descriptorsRestored: boolean },
  budget: number
) {
  const checkBudget = () => {
    if (metrics.splitInputChars + metrics.sliceOutputChars > budget)
      throw new Error('Pending poll body was repeatedly scanned/copied');
  };
  function measure<T>(task: () => T) {
    const split = Object.getOwnPropertyDescriptor(String.prototype, 'split');
    const slice = Object.getOwnPropertyDescriptor(String.prototype, 'slice');
    if (!split?.value || !slice?.value) throw new Error('Missing native string methods');
    metrics.descriptorsRestored = false;
    try {
      // eslint-disable-next-line no-extend-native -- Scope observation to synchronous parsing or rendering.
      Object.defineProperty(String.prototype, 'split', {
        ...split,
        value(this: string, ...args: Parameters<string['split']>) {
          metrics.splitInputChars += this.length;
          checkBudget();
          return Reflect.apply(split.value, this, args);
        }
      });
      try {
        // eslint-disable-next-line no-extend-native -- Both descriptors are restored before returning to the caller.
        Object.defineProperty(String.prototype, 'slice', {
          ...slice,
          value(this: string, ...args: Parameters<string['slice']>) {
            const result: string = Reflect.apply(slice.value, this, args);
            metrics.sliceOutputChars += result.length;
            checkBudget();
            return result;
          }
        });
        try {
          return task();
        } finally {
          // eslint-disable-next-line no-extend-native -- Preserve the caller's exact descriptor.
          Object.defineProperty(String.prototype, 'slice', slice);
        }
      } finally {
        // eslint-disable-next-line no-extend-native -- Also unwind if installing the second observer failed.
        Object.defineProperty(String.prototype, 'split', split);
      }
    } finally {
      metrics.descriptorsRestored = String.prototype.split === split.value && String.prototype.slice === slice.value;
    }
  }
  return (content: string): ReturnType<typeof preparePendingPollText> => {
    const text = measure(() => preparePendingPollText(content));
    return { tokenIds: text.tokenIds, replace: (markers) => measure(() => text.replace(markers)) };
  };
}

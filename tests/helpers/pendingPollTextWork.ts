import { preparePendingPollText } from '@/sources/pendingNodeSeekPolls';

function watchStringMethod(name: 'split' | 'slice') {
  const before = Object.getOwnPropertyDescriptor(String.prototype, name);
  if (typeof before?.value !== 'function') throw new Error('Missing native string methods');
  return () => {
    const after = Object.getOwnPropertyDescriptor(String.prototype, name);
    return (
      after?.value === before.value &&
      after?.writable === before.writable &&
      after?.enumerable === before.enumerable &&
      after?.configurable === before.configurable
    );
  };
}

export function observePendingPollText(
  metrics: { splitInputChars: number; sliceOutputChars: number; descriptorsRestored: boolean },
  budget: number
) {
  const checkBudget = () => {
    if (metrics.splitInputChars + metrics.sliceOutputChars > budget)
      throw new Error('Pending poll body was repeatedly scanned/copied');
  };
  function measure<T>(task: () => T) {
    const splitUnchanged = watchStringMethod('split');
    const sliceUnchanged = watchStringMethod('slice');
    metrics.descriptorsRestored = false;
    try {
      return task();
    } finally {
      metrics.descriptorsRestored = splitUnchanged() && sliceUnchanged();
    }
  }
  return (content: string): ReturnType<typeof preparePendingPollText> => {
    // Only operations on this draft count. A synchronous marker lookup can run unrelated JS.
    const text = measure(() =>
      preparePendingPollText({
        length: content.length,
        indexOf: content.indexOf.bind(content),
        lastIndexOf: content.lastIndexOf.bind(content),
        split(separator) {
          metrics.splitInputChars += content.length;
          checkBudget();
          return content.split(separator);
        },
        slice(start, end) {
          const result = content.slice(start, end);
          metrics.sliceOutputChars += result.length;
          checkBudget();
          return result;
        }
      })
    );
    return { tokenIds: text.tokenIds, replace: (markers) => measure(() => text.replace(markers)) };
  };
}

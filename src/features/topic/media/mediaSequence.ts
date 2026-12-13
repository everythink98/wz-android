export function sameMediaSequence<T>(left: readonly T[], right: readonly T[]) {
  return left === right || (left.length === right.length && left.every((item, index) => item === right[index]));
}

// Missing visible rows follow the same ordinal, clamped to the end of a collapsed region.
export function projectRegionRows(
  previous: readonly string[],
  current: readonly string[] | undefined,
  missing: readonly string[]
) {
  if (!current?.length || !missing.length) return [];
  if (missing.length === 1) {
    const index = previous.indexOf(missing[0]);
    return index < 0 ? [] : [current[Math.min(index, current.length - 1)]];
  }
  const pending = new Set(missing);
  const rows: string[] = [];
  for (let index = 0; pending.size && index < previous.length; index++) {
    if (!pending.delete(previous[index])) continue;
    rows.push(current[Math.min(index, current.length - 1)]);
    if (index >= current.length - 1) break;
  }
  return rows;
}

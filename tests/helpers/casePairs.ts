export function casePairs<const A, const B>(
  first: readonly A[],
  second: readonly B[],
  groupBy: 'first' | 'second' = 'first'
): [A, B][] {
  return groupBy === 'first'
    ? first.flatMap((a) => second.map((b): [A, B] => [a, b]))
    : second.flatMap((b) => first.map((a): [A, B] => [a, b]));
}

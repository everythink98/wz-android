/** Keep the original array until one item changes. */
export function mapChanged<T, Result extends T>(items: T[], update: (item: T) => Result): Result[] {
  let result = items;
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const next = update(item);
    if (next === item) continue;
    if (result === items) result = [...items];
    result[index] = next;
  }
  // Every retained item was returned unchanged by update.
  return result as Result[];
}

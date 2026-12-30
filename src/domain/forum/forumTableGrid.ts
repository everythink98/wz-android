export const MAX_TABLE_COLUMNS = 80;

type ForumTableCell = { readonly column: number; readonly span: number };
export type ForumTableGrid = readonly (readonly ForumTableCell[])[];

function spanValue(raw: string | undefined, maximum: number, zero = 1) {
  const value = raw?.trim();
  if (!value || !/^\d+$/.test(value)) return 1;
  const span = Number.parseInt(value, 10);
  return span === 0 ? zero : Math.min(span, maximum);
}

/** Each row group has its own occupied columns. Never allocate a grid sized by HTML attributes. */
export function planForumTableSection<T>(
  rows: readonly (readonly T[])[],
  attribute: (cell: T, name: 'colspan' | 'rowspan') => string | undefined,
  limit = MAX_TABLE_COLUMNS
) {
  const maxColumns = Math.min(MAX_TABLE_COLUMNS, Math.max(1, limit));
  const occupiedUntil: number[] = [];
  return rows.map((cells, index) => {
    let blocked = 0;
    let columns = 0;
    for (let i = 0; i < occupiedUntil.length; i++) {
      if (occupiedUntil[i] > index) {
        blocked++;
        columns = i + 1;
      }
    }
    // Reserve a column for every real cell before honoring oversized spans.
    let gaps = Math.min(blocked, Math.max(0, maxColumns - cells.length));
    let extra = Math.max(0, maxColumns - cells.length - gaps);
    let cursor = 0;
    let spanToFollowingRows = 0;
    const positions = cells.map((cell) => {
      while (gaps > 0 && occupiedUntil[cursor] > index) {
        cursor++;
        gaps--;
      }
      const column = cursor;
      const requested = spanValue(attribute(cell, 'colspan'), 1 + extra);
      let span = 1;
      while (span < requested && !(occupiedUntil[column + span] > index)) span++;
      extra -= span - 1;
      cursor += span;
      const remaining = rows.length - index;
      const height = spanValue(attribute(cell, 'rowspan'), remaining, remaining);
      if (height > 1) {
        spanToFollowingRows = Math.max(spanToFollowingRows, height - 1);
        for (let i = column; i < cursor && i < maxColumns; i++) occupiedUntil[i] = index + height;
      }
      return { column, span };
    });
    return { columns: Math.min(maxColumns, Math.max(columns, cursor)), positions, spanToFollowingRows };
  });
}

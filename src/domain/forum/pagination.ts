export type PagePosition<Cursor = string> = { page: number; cursor?: Cursor };

export function pagePosition<Cursor = string>(
  page: number | null | undefined,
  cursor?: Cursor | null
): PagePosition<Cursor> | undefined {
  if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1) return undefined;
  return { page, ...(cursor ? { cursor } : {}) };
}

export function nextPagePosition<Cursor = string>(
  response: { hasMore?: boolean; nextPage?: number | null; nextCursor?: Cursor | null },
  requested: PagePosition<Cursor>,
  sameCursor: (left: Cursor, right: Cursor) => boolean = Object.is
): PagePosition<Cursor> | undefined {
  if (!response.hasMore) return undefined;
  const next = pagePosition(response.nextPage, response.nextCursor);
  if (!next || next.page < requested.page) return undefined;
  if (
    next.page === requested.page &&
    (!next.cursor || (requested.cursor !== undefined && sameCursor(next.cursor, requested.cursor)))
  )
    return undefined;
  return next;
}

export function nextPageCursor(
  hasMore: boolean | undefined,
  nextCursor: string | null | undefined,
  requestedCursor: string | null | undefined
) {
  return hasMore && nextCursor && nextCursor !== requestedCursor ? nextCursor : undefined;
}

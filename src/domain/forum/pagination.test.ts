import { describe, expect, it } from 'vitest';
import { nextPageCursor, nextPagePosition, pagePosition } from './pagination';

const cursors = [undefined, null, '', 'A', 'B'];
const lastSafePage = Number.MAX_SAFE_INTEGER;
const pageValues = [undefined, null, -1, 0, 1, 2, 3, 1.5, Infinity, NaN, lastSafePage, lastSafePage + 1];

describe('page continuation', () => {
  it.each([
    { page: 1, following: [2, 3, lastSafePage] },
    { page: 2, following: [3, lastSafePage] },
    { page: lastSafePage, following: [] }
  ])('advances from page $page only to a later page or a new cursor on the same page', ({ page, following }) => {
    for (const previousCursor of cursors) {
      const request = pagePosition(page, previousCursor)!;
      for (const nextPage of pageValues) {
        for (const nextCursor of cursors) {
          const laterPage = following.some((candidate) => candidate === nextPage);
          const samePageWithNewCursor = nextPage === page && Boolean(nextCursor) && nextCursor !== previousCursor;
          for (const hasMore of [false, true]) {
            const result = nextPagePosition({ hasMore, nextPage, nextCursor }, request);
            const expected =
              hasMore && (laterPage || samePageWithNewCursor)
                ? { page: nextPage, ...(nextCursor ? { cursor: nextCursor } : {}) }
                : undefined;
            expect(result, `page ${page}/${previousCursor} → ${nextPage}/${nextCursor}, more=${hasMore}`).toEqual(
              expected
            );
          }
        }
      }
    }
  });

  it.each([undefined, false, true])('requires an offered, different cursor when hasMore is %s', (hasMore) => {
    for (const previous of cursors) {
      for (const next of cursors) {
        const advances = hasMore && (next === 'A' || next === 'B') && next !== previous;
        expect(nextPageCursor(hasMore, next, previous), `${previous} → ${next}`).toBe(advances ? next : undefined);
      }
    }
  });
});

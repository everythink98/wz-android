import { describe, expect, it } from 'vitest';
import { createTestReply } from '../../../../tests/helpers/topicFixtures';
import { planQuoteReads, visibleAuthorRequests } from './quoteReads';

function reference(postNumber: number) {
  return { source: 'linuxdo' as const, topicId: '200', postNumber };
}

describe('active quote reads', () => {
  it('reads the referenced author once for duplicate visible excerpts', () => {
    const author = reference(42);
    const reads = planQuoteReads({
      source: 'linuxdo',
      replies: [],
      authorRequests: visibleAuthorRequests([author, { ...author }]),
      quoteRequests: {},
      expandedQuotes: {}
    });
    expect(reads.map((read) => read.reference)).toEqual([reference(42)]);
  });

  it('shares subscriptions across excerpts and keeps only active manual and accepted requests off screen', () => {
    const authorRequests = visibleAuthorRequests([reference(2), reference(3)]);
    const reads = planQuoteReads({
      source: 'linuxdo',
      // All open excerpts have a reference. A full reply scan here makes every tap pay for the thread.
      replies: [
        {
          ...createTestReply(1, 'alice', 'text'),
          get quotedPosts(): never {
            throw new Error('Unnecessary excerpt lookup');
          }
        }
      ],
      authorRequests,
      quoteRequests: {
        first: { reference: reference(2) },
        second: { reference: reference(2) },
        outside: { reference: reference(4) },
        closed: { reference: reference(5) },
        answer: { reference: reference(6), prefetch: 'accepted-answer' }
      },
      expandedQuotes: { first: true, second: true, outside: true, closed: false }
    });
    const byFloor = new Map(reads.map((read) => [read.reference.postNumber, read]));
    expect(reads).toHaveLength(4);
    expect(byFloor.get(2)).toMatchObject({ interactive: true, authorOnly: false });
    expect(byFloor.get(3)).toMatchObject({ interactive: false, authorOnly: true });
    expect(byFloor.get(4)).toMatchObject({ interactive: true, authorOnly: false });
    expect(byFloor.get(6)).toMatchObject({ interactive: false, authorOnly: false });
    const owner = Object.keys(authorRequests).find((key) => authorRequests[key].reference.postNumber === 2);
    expect(byFloor.get(2)?.requestedInstances).toHaveLength(3);
    expect(new Set(byFloor.get(2)?.requestedInstances)).toEqual(new Set([owner, 'first', 'second']));
  });
});

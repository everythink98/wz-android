import { describe, expect, it } from 'vitest';
import { planQuoteReads, visibleAuthorRequests } from './quoteReads';

function reference(postNumber: number) {
  return { source: 'linuxdo' as const, topicId: '200', postNumber };
}

describe('active quote reads', () => {
  it('reads the referenced author once for duplicate visible excerpts', () => {
    const author = reference(42);
    const reads = planQuoteReads(visibleAuthorRequests([author, { ...author }]), {});
    expect(reads.map((read) => read.reference)).toEqual([reference(42)]);
  });

  it('shares subscriptions across excerpts and keeps only active manual and accepted requests off screen', () => {
    const authorRequests = visibleAuthorRequests([reference(2), reference(3)]);
    const reads = planQuoteReads(authorRequests, {
      first: { reference: reference(2), state: 'expanded' },
      second: { reference: reference(2), state: 'expanded' },
      outside: { reference: reference(4), state: 'expanded' },
      closed: { reference: reference(5), state: 'collapsed' },
      answer: { reference: reference(6), state: 'accepted-answer' }
    });
    const byFloor = new Map(reads.map((read) => [read.reference.postNumber, read]));
    expect(reads).toHaveLength(4);
    expect(byFloor.get(2)).toMatchObject({ authorOnly: false });
    expect(byFloor.get(3)).toMatchObject({ requestedInstances: [], authorOnly: true });
    expect(byFloor.get(4)).toMatchObject({ authorOnly: false });
    expect(byFloor.get(6)).toMatchObject({ requestedInstances: [], authorOnly: false });
    expect(byFloor.get(2)?.requestedInstances).toEqual(['first', 'second']);
    expect(byFloor.get(4)?.requestedInstances).toEqual(['outside']);
  });

  it('retains revealed images on collapse while the author is visible without holding the read open', () => {
    const requests = { first: { reference: reference(2), state: 'collapsed' as const } };
    expect(planQuoteReads(visibleAuthorRequests([reference(2)]), requests)).toMatchObject([
      { authorOnly: false, requestedInstances: [] }
    ]);
    expect(planQuoteReads({}, requests)).toEqual([]);
  });
});

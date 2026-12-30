import { replyKey } from '@/domain/forum/feed';
import type { QuotedPostReference, Reply, Source } from '@/domain/forum/models';
import {
  quotedPostReferenceKey,
  quotedPostsForSource,
  replyQuotedPostInstanceKey,
  type ToggleTopicBodyQuoteOptions
} from '@/domain/forum/quotedPosts';

export type QuoteRequest = Pick<ToggleTopicBodyQuoteOptions, 'prefetch' | 'reference'>;
type AuthorRequest = { prefetch: 'author'; reference: QuotedPostReference };

export function visibleAuthorRequests(references: readonly QuotedPostReference[]) {
  const requests: Record<string, AuthorRequest> = {};
  for (const reference of references) {
    if (reference.source !== 'linuxdo') continue;
    requests['author:' + quotedPostReferenceKey(reference)] = { prefetch: 'author', reference };
  }
  return requests;
}

type QuoteRead = {
  key: string;
  reference: QuotedPostReference;
  requestedInstances: string[];
  interactive: boolean;
  authorOnly: boolean;
};

export function planQuoteReads({
  authorRequests,
  quoteRequests,
  expandedQuotes,
  replies,
  source
}: {
  authorRequests?: ReturnType<typeof visibleAuthorRequests>;
  quoteRequests: Record<string, QuoteRequest>;
  expandedQuotes: Record<string, boolean>;
  replies: readonly Reply[];
  source: Source;
}) {
  const active: Record<string, QuoteRequest | AuthorRequest> = {
    ...authorRequests,
    ...quoteRequests
  };
  // A tap already supplied its reference. Only restored expansions may need to look it up in the reply window.
  const missing = new Set(Object.keys(expandedQuotes).filter((key) => expandedQuotes[key] && !active[key]));
  for (const reply of replies) {
    if (!missing.size) break;
    if (!reply.quotedPosts?.length) continue;
    const key = replyKey(reply);
    for (const { reference, occurrence } of quotedPostsForSource(reply, source)) {
      const instance = replyQuotedPostInstanceKey(key, reference, occurrence);
      if (missing.delete(instance)) active[instance] = { reference };
    }
  }

  // Multiple excerpts share one read, while loading and expansion remain local to each excerpt.
  const byReference = new Map<string, QuoteRead>();
  const previouslyOpened = new Set<string>();
  for (const [instance, { reference, prefetch }] of Object.entries(active)) {
    const key = quotedPostReferenceKey(reference);
    if (!prefetch && !expandedQuotes[instance]) {
      previouslyOpened.add(key);
      continue;
    }
    let read = byReference.get(key);
    if (!read) {
      read = { key, reference, requestedInstances: [], interactive: false, authorOnly: true };
      byReference.set(key, read);
    }
    read.requestedInstances.push(instance);
    read.interactive ||= !prefetch;
    read.authorOnly &&= prefetch === 'author';
  }
  // A collapsed quote can still be visible as an author, with its images already revealed.
  for (const read of byReference.values()) if (previouslyOpened.has(read.key)) read.authorOnly = false;
  return [...byReference.values()];
}

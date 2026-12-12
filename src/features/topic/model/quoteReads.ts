import { replyKey } from '@/domain/forum/feed';
import type { QuotedPostReference, Reply, Source } from '@/domain/forum/models';
import {
  quotedPostReferenceKey,
  quotedPostsForSource,
  replyQuotedPostInstanceKey,
  type ToggleTopicBodyQuoteOptions
} from '@/domain/forum/quotedPosts';

export type QuoteRequest = Pick<ToggleTopicBodyQuoteOptions, 'prefetch' | 'reference'>;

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
  authorRequests?: Record<string, QuoteRequest>;
  quoteRequests: Record<string, QuoteRequest>;
  expandedQuotes: Record<string, boolean>;
  replies: readonly Reply[];
  source: Source;
}) {
  const active = { ...authorRequests, ...quoteRequests };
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
  for (const [instance, { reference, prefetch }] of Object.entries(active)) {
    const key = quotedPostReferenceKey(reference);
    let read = byReference.get(key);
    if (!read) {
      read = { key, reference, requestedInstances: [], interactive: false, authorOnly: true };
      byReference.set(key, read);
    }
    const expanded = Boolean(expandedQuotes[instance]);
    if (prefetch || expanded) read.requestedInstances.push(instance);
    read.interactive ||= !prefetch && expanded;
    read.authorOnly &&= prefetch === 'author';
  }
  return [...byReference.values()];
}

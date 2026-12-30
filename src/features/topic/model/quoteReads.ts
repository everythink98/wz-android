import type { QuotedPostReference } from '@/domain/forum/models';
import { quotedPostReferenceKey } from '@/domain/forum/quotedPosts';

export type QuoteRequest = {
  reference: QuotedPostReference;
  state: 'expanded' | 'collapsed' | 'accepted-answer';
};

export function visibleAuthorRequests(references: readonly QuotedPostReference[]) {
  const authors: Record<string, QuotedPostReference> = {};
  for (const reference of references) {
    if (reference.source === 'linuxdo') authors[quotedPostReferenceKey(reference)] = reference;
  }
  return authors;
}

type QuoteRead = {
  key: string;
  reference: QuotedPostReference;
  requestedInstances: string[];
  authorOnly: boolean;
};

// Visibility owns author reads. A tap owns one occurrence, including its target
// and the fact that the user has already revealed its images.
export function planQuoteReads(
  authors: ReturnType<typeof visibleAuthorRequests>,
  requests: Record<string, QuoteRequest>
) {
  const reads = new Map<string, QuoteRead>();
  for (const [key, reference] of Object.entries(authors)) {
    reads.set(key, { key, reference, requestedInstances: [], authorOnly: true });
  }
  for (const [instance, { reference, state }] of Object.entries(requests)) {
    const key = quotedPostReferenceKey(reference);
    let read = reads.get(key);
    if (!read) {
      if (state === 'collapsed') continue;
      read = { key, reference, requestedInstances: [], authorOnly: false };
      reads.set(key, read);
    }
    read.authorOnly = false;
    if (state === 'expanded') read.requestedInstances.push(instance);
  }
  return [...reads.values()];
}

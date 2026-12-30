import type { Reply } from '@/domain/forum/models';
import { searchTerms, stripHtml } from '@/domain/forum/text';

const CAPACITY = 4096;
const UTF16_LIMIT = 2 * 1024 * 1024;

export function createReplySearchCache() {
  const entries = new Map<Reply, { html: string; text: string }>();
  let size = 0;
  let previous: { terms: string[]; misses: WeakMap<Reply, string> } | undefined;

  function remove(reply: Reply) {
    const entry = entries.get(reply);
    if (!entry) return;
    entries.delete(reply);
    size -= entry.html.length + entry.text.length;
  }

  function read(reply: Reply, scan: boolean) {
    const html = reply.contentHtml;
    const saved = entries.get(reply);
    if (saved?.html === html) return saved.text;
    if (saved) remove(reply);
    const text = stripHtml(html).toLowerCase();
    const cost = html.length + text.length;
    if (cost > UTF16_LIMIT) return text;
    // A long scan keeps its working set. An individual lookup can displace the oldest entry.
    while (entries.size >= CAPACITY || size + cost > UTF16_LIMIT) {
      if (scan) return text;
      const first = entries.keys().next();
      if (first.done) break;
      remove(first.value);
    }
    entries.set(reply, { html, text });
    size += cost;
    return text;
  }

  return {
    text: (reply: Reply) => read(reply, false),
    scan(replies: Reply[], terms: string[]) {
      const narrowing = previous?.terms.every((old) => terms.some((term) => term.includes(old)));
      const skip = narrowing ? previous?.misses : undefined;
      const misses = new WeakMap<Reply, string>();
      const result = replies.filter((reply) => {
        if (skip?.get(reply) !== reply.contentHtml) {
          const text = read(reply, true);
          if (terms.every((term) => text.includes(term))) return true;
        }
        if (!entries.has(reply)) misses.set(reply, reply.contentHtml);
        return false;
      });
      previous = { terms, misses };
      return result;
    },
    retain(replies: Reply[]) {
      const retained = new Set(replies);
      for (const reply of entries.keys()) if (!retained.has(reply)) remove(reply);
    },
    clear() {
      entries.clear();
      previous = undefined;
      size = 0;
    }
  };
}

export function filterRepliesByQuery(
  replies: Reply[],
  query: string,
  cache?: ReturnType<typeof createReplySearchCache>
) {
  const terms = searchTerms(query.toLowerCase());
  return terms.length ? (cache ?? createReplySearchCache()).scan(replies, terms) : replies;
}

import type { Reply } from '@/domain/forum/models';
import { searchTerms, stripHtml } from '@/domain/forum/text';

const MAX_SEARCH_CACHE_ENTRIES = 4096;
const MAX_SEARCH_CACHE_UNITS = 2 * 1024 * 1024;

type SearchEntry = { html: string; text: string };
type SearchAccess = 'single' | 'scan';

export function createReplySearchCache() {
  const entries = new Map<Reply, SearchEntry>();
  let units = 0;
  function remove(reply: Reply, entry: SearchEntry) {
    units -= entry.html.length + entry.text.length;
    entries.delete(reply);
  }

  function text(reply: Reply, access: SearchAccess): string;
  function text(reply: Reply): string;
  function text(reply: Reply, access: SearchAccess = 'single') {
    const html = reply.contentHtml;
    const cached = entries.get(reply);
    if (cached?.html === html) return cached.text;
    if (cached) remove(reply, cached);
    const value = stripHtml(html).toLowerCase();
    const size = html.length + value.length;
    if (size > MAX_SEARCH_CACHE_UNITS) return value;
    while (units + size > MAX_SEARCH_CACHE_UNITS || entries.size >= MAX_SEARCH_CACHE_ENTRIES) {
      // Repeated scans visit rows in the same order. Eviction here would turn every following hit into a miss.
      if (access === 'scan') return value;
      const oldest = entries.entries().next().value;
      if (!oldest) break;
      remove(...oldest);
    }
    entries.set(reply, { html, text: value });
    units += size;
    return value;
  }

  return {
    text,
    retain(replies: Reply[]) {
      const sparse = entries.size < replies.length;
      let index = 0;
      for (const reply of entries.keys()) {
        if (sparse) index = replies.indexOf(reply, index);
        if (index >= 0 && reply === replies[index++]) continue;
        const current = new Set(replies);
        for (const [key, entry] of entries) if (!current.has(key)) remove(key, entry);
        break;
      }
    },
    clear() {
      entries.clear();
      units = 0;
    }
  };
}

export function filterRepliesByQuery(
  replies: Reply[],
  query: string,
  cache?: ReturnType<typeof createReplySearchCache>
) {
  const terms = searchTerms(query).map((term) => term.toLowerCase());
  if (terms.length === 0) return replies;
  const access = replies.length === 1 ? 'single' : 'scan';
  return replies.filter((reply) => {
    const text = cache ? cache.text(reply, access) : stripHtml(reply.contentHtml).toLowerCase();
    return terms.every((term) => text.includes(term));
  });
}

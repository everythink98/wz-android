import { decodeHtmlAttribute, decodeHtmlEntities } from './html';
import { htmlTagAttribute, transformHtmlSegments } from './htmlSegments';

export function escapeSearchTerm(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function searchTerms(query: string) {
  if (!query) return [];
  const terms = new Map<string, string>();
  for (const term of query.split(/\s+/)) {
    if (!term || term.startsWith('-')) continue;
    const key = term.toLowerCase();
    if (!terms.has(key)) terms.set(key, term);
  }
  return [...terms.values()].sort((left, right) => right.length - left.length);
}

export function stripHtml(html: string | undefined, { imageLabels = true }: { imageLabels?: boolean } = {}) {
  const preLineBreakToken = '\0WZ_PRE_NL\0';
  let preDepth = 0;
  const text = transformHtmlSegments(
    html || '',
    (segment) => decodeHtmlEntities(preDepth > 0 ? segment.replace(/\n/g, preLineBreakToken) : segment),
    (tag) => {
      const name = /^<(\/?pre|img|br|li|\/(?:p|div|blockquote|ul|ol|tr|h[1-6]))(?![a-z0-9:-])/i.exec(tag)?.[1];
      if (!name) return '';
      const lower = name.toLowerCase();
      if (lower === 'pre') {
        preDepth++;
        return '';
      }
      if (lower === '/pre') preDepth = Math.max(0, preDepth - 1);
      if (lower === 'img') {
        const label = imageLabels && (htmlTagAttribute(tag, 'alt') || htmlTagAttribute(tag, 'title'));
        return label ? ` ${decodeHtmlAttribute(label)} ` : ' ';
      }
      return '\n';
    },
    () => ''
  );
  // Match each run once, including wide columns that never reach a line break.
  const lines = text.replace(/[ \t\f\v\n]{2,}/g, (run) => (run.includes('\n') ? '\n' : run));
  return lines.replaceAll(preLineBreakToken, '\n').trim();
}

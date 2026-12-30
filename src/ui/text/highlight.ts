import { escapeHtmlText, visitDecodedHtmlText } from '@/domain/forum/html';
import { transformHtmlSegments } from '@/domain/forum/htmlSegments';
import { escapeSearchTerm, searchTerms } from '@/domain/forum/text';

import { forumRowLimits } from '@/domain/forum/forumRowTypes';
const HIGHLIGHT_MARKUP_CHARS = '<mark></mark>'.length;
const MAX_DOM_NODE_GROWTH_PER_HIGHLIGHT = 3;
const MAX_COMPILED_QUERY_CACHE = 8;

interface HighlightPart {
  text: string;
  highlighted: boolean;
}

const compiledQueryCache = new Map<string, RegExp | null>();

function compiledHighlightQuery(query: string) {
  const cached = compiledQueryCache.get(query);
  if (cached !== undefined) return cached;
  const terms = searchTerms(query);
  const compiled = terms.length ? new RegExp(`(${terms.map(escapeSearchTerm).join('|')})`, 'gi') : null;
  if (compiledQueryCache.size >= MAX_COMPILED_QUERY_CACHE) {
    const oldest = compiledQueryCache.keys().next().value;
    if (oldest !== undefined) compiledQueryCache.delete(oldest);
  }
  compiledQueryCache.set(query, compiled);
  return compiled;
}

// 高亮插入到序列化后的行。行间空白也是文本节点，不能套用排版时忽略空白的计数。
function highlightBudget(html: string) {
  let nodes = 0;
  const countText = (text: string) => {
    if (text) nodes++;
    return '';
  };
  transformHtmlSegments(html, countText, (tag) => {
    if (!tag.startsWith('</')) nodes++;
    return '';
  });
  return Math.max(0, Math.floor((forumRowLimits.nodes - nodes) / MAX_DOM_NODE_GROWTH_PER_HIGHLIGHT));
}

function isInsideSurrogatePair(text: string, offset: number) {
  if (offset <= 0 || offset >= text.length) return false;
  const previous = text.charCodeAt(offset - 1);
  const current = text.charCodeAt(offset);
  return previous >= 0xd800 && previous <= 0xdbff && current >= 0xdc00 && current <= 0xdfff;
}

function escapeHtmlDelimiters(text: string) {
  if (!text.includes('<') && !text.includes('>')) return text;
  return text.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Only references need a mapping between decoded text and the original HTML.
function decodeForHighlight(source: string) {
  const references: { start: number; end: number; html: string }[] = [];
  let decoded = '';
  let overhead = 0;
  visitDecodedHtmlText(source, (part, start, end, kind) => {
    if (kind !== 'text') {
      const html = kind === 'decoded-reference' ? source.slice(start, end) : escapeHtmlText(part);
      references.push({ start: decoded.length, end: decoded.length + part.length, html });
      overhead += html.length - (end - start);
    }
    decoded += part;
  });
  let index = 0;
  function emit(from: number, to: number) {
    let html = '';
    while (references[index]?.start < to) {
      const ref = references[index];
      if (from < ref.start) html += escapeHtmlDelimiters(decoded.slice(from, ref.start));
      html +=
        from <= ref.start && ref.end <= to
          ? ref.html
          : escapeHtmlText(decoded.slice(Math.max(from, ref.start), Math.min(to, ref.end)));
      if (to < ref.end) return html;
      from = ref.end;
      index++;
    }
    return html + escapeHtmlDelimiters(decoded.slice(from, to));
  }
  return { decoded, overhead, emit };
}

export function highlightTextParts(text: string, query: string): HighlightPart[] {
  if (!text || !query) return [{ text, highlighted: false }];
  const pattern = compiledHighlightQuery(query);
  if (!pattern) return [{ text, highlighted: false }];
  pattern.lastIndex = 0;
  const parts: HighlightPart[] = [];
  // A single capture alternates unmatched and matched spans, including empty gaps.
  for (const [index, part] of text.split(pattern).entries()) {
    if (part) parts.push({ text: part, highlighted: index % 2 === 1 });
  }
  return parts;
}

export function highlightHtml(html: string, query: string) {
  if (!html || !query) return html;
  let remainingChars = forumRowLimits.markup - html.length;
  if (remainingChars < HIGHLIGHT_MARKUP_CHARS) return html;
  const pattern = compiledHighlightQuery(query);
  if (!pattern) return html;
  pattern.lastIndex = 0;
  // Without entities every visible match is also a literal match in the source.
  if (!html.includes('&') && !pattern.test(html)) return html;
  let remainingHighlights: number | undefined;
  return transformHtmlSegments(
    html,
    (text) => {
      if (!text || remainingHighlights === 0 || remainingChars < HIGHLIGHT_MARKUP_CHARS) return text;
      const spans = text.includes('&') ? decodeForHighlight(text) : undefined;
      const decoded = spans?.decoded ?? text;
      const emit = spans?.emit ?? ((from: number, to: number) => escapeHtmlDelimiters(text.slice(from, to)));
      let output = '';
      let lastEnd = 0;
      pattern.lastIndex = 0;
      for (let match = pattern.exec(decoded); match; match = pattern.exec(decoded)) {
        const start = match.index;
        const end = pattern.lastIndex;
        if (isInsideSurrogatePair(decoded, start) || isInsideSurrogatePair(decoded, end)) continue;
        remainingHighlights ??= highlightBudget(html);
        if (remainingHighlights === 0) break;
        const overhead = lastEnd ? 0 : (spans?.overhead ?? 0) + (text.match(/[<>]/g)?.length ?? 0) * 3;
        const cost = HIGHLIGHT_MARKUP_CHARS + overhead;
        if (remainingChars < cost) break;
        remainingHighlights--;
        remainingChars -= cost;
        output += emit(lastEnd, start) + `<mark>${emit(start, end)}</mark>`;
        lastEnd = end;
      }
      return lastEnd ? output + emit(lastEnd, decoded.length) : text;
    },
    (tag) => tag,
    (rawText) => rawText
  );
}

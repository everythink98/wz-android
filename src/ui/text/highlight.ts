import { escapeHtmlText, parseForumContentHtml, visitDecodedHtmlText } from '@/domain/forum/html';
import { transformHtmlSegments } from '@/domain/forum/htmlSegments';
import { escapeSearchTerm, searchTerms } from '@/domain/forum/text';

const MAX_HIGHLIGHTED_HTML_CHARS = 16_384;
const MAX_HIGHLIGHTED_DOM_NODES = 80;
const HIGHLIGHT_MARKUP_CHARS = '<mark></mark>'.length;
const MAX_DOM_NODE_GROWTH_PER_HIGHLIGHT = 3;
const MAX_COMPILED_QUERY_CACHE = 8;
const MAX_DOM_NODE_COUNT_CACHE = 256;

interface HighlightPart {
  text: string;
  highlighted: boolean;
}

interface CompiledHighlightQuery {
  htmlPattern: RegExp;
  normalized: ReadonlySet<string>;
  splitPattern: RegExp;
}

const compiledQueryCache = new Map<string, CompiledHighlightQuery | null>();
const domNodeCountCache = new Map<string, number>();

function compiledHighlightQuery(query: string): CompiledHighlightQuery | null {
  const cached = compiledQueryCache.get(query);
  if (cached !== undefined) return cached;
  const terms = searchTerms(query);
  let compiled: CompiledHighlightQuery | null = null;
  if (terms.length) {
    const joined = terms.map(escapeSearchTerm).join('|');
    compiled = {
      htmlPattern: new RegExp(joined, 'gi'),
      normalized: new Set(terms.map((term) => term.toLowerCase())),
      splitPattern: new RegExp(`(${joined})`, 'gi')
    };
  }
  if (compiledQueryCache.size >= MAX_COMPILED_QUERY_CACHE) {
    const oldest = compiledQueryCache.keys().next().value;
    if (oldest !== undefined) compiledQueryCache.delete(oldest);
  }
  compiledQueryCache.set(query, compiled);
  return compiled;
}

function htmlDomNodeCount(html: string) {
  if (!html.includes('<')) return 1;
  const cached = domNodeCountCache.get(html);
  if (cached !== undefined) return cached;
  let result: number;
  try {
    const root = parseForumContentHtml(`<body>${html}</body>`);
    const first = root.childNodes[0];
    const body =
      first && 'rawTagName' in first && String(first.rawTagName).toLowerCase() === 'body'
        ? first
        : root.querySelector('body');
    const pending = [...(body?.childNodes || [])];
    let count = 0;
    while (pending.length) {
      if (count + pending.length >= MAX_HIGHLIGHTED_DOM_NODES) {
        count = MAX_HIGHLIGHTED_DOM_NODES;
        break;
      }
      const current = pending.pop()!;
      count += 1;
      if (current.childNodes?.length) pending.push(...current.childNodes);
    }
    result = count;
  } catch {
    result = MAX_HIGHLIGHTED_DOM_NODES;
  }
  if (domNodeCountCache.size >= MAX_DOM_NODE_COUNT_CACHE) {
    const oldest = domNodeCountCache.keys().next().value;
    if (oldest !== undefined) domNodeCountCache.delete(oldest);
  }
  domNodeCountCache.set(html, result);
  return result;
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
  const compiled = compiledHighlightQuery(query);
  if (!compiled) return [{ text, highlighted: false }];
  const { normalized, splitPattern } = compiled;
  splitPattern.lastIndex = 0;
  const parts: HighlightPart[] = [];
  for (const part of text.split(splitPattern)) {
    if (part) parts.push({ text: part, highlighted: normalized.has(part.toLowerCase()) });
  }
  return parts;
}

export function highlightHtml(html: string, query: string) {
  if (!html || !query) return html;
  let remainingChars = MAX_HIGHLIGHTED_HTML_CHARS - html.length;
  if (remainingChars < HIGHLIGHT_MARKUP_CHARS) return html;
  const compiled = compiledHighlightQuery(query);
  if (!compiled) return html;

  const pattern = compiled.htmlPattern;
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
        remainingHighlights ??= Math.floor(
          (MAX_HIGHLIGHTED_DOM_NODES - htmlDomNodeCount(html)) / MAX_DOM_NODE_GROWTH_PER_HIGHLIGHT
        );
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

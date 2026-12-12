import {
  escapeHtmlText,
  parseForumContentHtml,
  visitDecodedHtmlText,
  type HtmlTextSegmentKind
} from '@/domain/forum/html';
import { transformHtmlSegments } from '@/domain/forum/htmlSegments';
import { escapeSearchTerm, searchTerms } from '@/domain/forum/text';

const MAX_HIGHLIGHTED_HTML_CHARS = 16_384;
const MAX_HIGHLIGHTED_DOM_NODES = 80;
const HIGHLIGHT_MARKUP_CHARS = '<mark></mark>'.length;
const MAX_DOM_NODE_GROWTH_PER_HIGHLIGHT = 3;

interface HighlightPart {
  text: string;
  highlighted: boolean;
}

interface DecodedTextSpans {
  decoded: string;
  starts: number[];
  ends: number[];
  kinds: HtmlTextSegmentKind[];
  delimiterEscapeOverhead: number;
}

function htmlDomNodeCount(html: string) {
  if (!html.includes('<')) return 1;
  try {
    const body = parseForumContentHtml(`<body>${html}</body>`).querySelector('body');
    const pending = [...(body?.childNodes || [])];
    let count = 0;
    while (pending.length) {
      if (count + pending.length >= MAX_HIGHLIGHTED_DOM_NODES) return MAX_HIGHLIGHTED_DOM_NODES;
      const current = pending.pop()!;
      count += 1;
      pending.push(...(current.childNodes || []));
    }
    return count;
  } catch {
    return MAX_HIGHLIGHTED_DOM_NODES;
  }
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

function countDelimiterEscapeOverhead(text: string) {
  let extra = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 60 || code === 62) extra += 3;
  }
  return extra;
}

function decodeHtmlTextWithSpans(source: string): DecodedTextSpans {
  let decoded = '';
  const starts: number[] = [];
  const ends: number[] = [];
  const kinds: HtmlTextSegmentKind[] = [];
  let delimiterEscapeOverhead = 0;
  visitDecodedHtmlText(source, (part, start, end, kind) => {
    decoded += part;
    if (kind === 'text') delimiterEscapeOverhead += countDelimiterEscapeOverhead(part);
    if (kind === 'literal-reference') delimiterEscapeOverhead += 4;
    for (let offset = 0; offset < part.length; offset += 1) {
      starts.push(kind === 'text' ? start + offset : start);
      ends.push(kind === 'text' ? start + offset + 1 : end);
      kinds.push(kind);
    }
  });
  return { decoded, starts, ends, kinds, delimiterEscapeOverhead };
}

function emitDecodedRange(source: string, spans: DecodedTextSpans, from: number, to: number) {
  const { decoded, starts, ends, kinds } = spans;
  let output = '';
  let index = from;
  while (index < to) {
    if (kinds[index] !== 'text') {
      const spanStart = starts[index];
      const spanEnd = ends[index];
      let groupEnd = index + 1;
      while (groupEnd < to && starts[groupEnd] === spanStart && ends[groupEnd] === spanEnd) {
        groupEnd += 1;
      }
      const splitBefore = index > 0 && starts[index - 1] === spanStart && ends[index - 1] === spanEnd;
      const splitAfter = groupEnd < decoded.length && starts[groupEnd] === spanStart && ends[groupEnd] === spanEnd;
      output +=
        splitBefore || splitAfter || kinds[index] === 'literal-reference'
          ? escapeHtmlText(decoded.slice(index, groupEnd))
          : source.slice(spanStart, spanEnd);
      index = groupEnd;
      continue;
    }
    const ch = decoded[index];
    if (ch === '<') output += '&lt;';
    else if (ch === '>') output += '&gt;';
    else output += ch;
    index += 1;
  }
  return output;
}

export function highlightTextParts(text: string, query: string): HighlightPart[] {
  const terms = searchTerms(query);
  if (!text || !terms.length) return [{ text, highlighted: false }];
  const pattern = new RegExp(`(${terms.map(escapeSearchTerm).join('|')})`, 'gi');
  const normalized = new Set(terms.map((term) => term.toLowerCase()));
  const parts: HighlightPart[] = [];
  for (const part of text.split(pattern)) {
    if (part) parts.push({ text: part, highlighted: normalized.has(part.toLowerCase()) });
  }
  return parts;
}

export function highlightHtml(html: string, query: string) {
  if (!html || !query) return html;
  let remainingChars = MAX_HIGHLIGHTED_HTML_CHARS - html.length;
  if (remainingChars < HIGHLIGHT_MARKUP_CHARS) return html;
  const terms = searchTerms(query);
  if (!terms.length) return html;

  const pattern = new RegExp(terms.map(escapeSearchTerm).join('|'), 'gi');
  // Without entities every visible match is also a literal match in the source.
  if (!html.includes('&') && !pattern.test(html)) return html;
  let remainingHighlights = Math.floor(
    (MAX_HIGHLIGHTED_DOM_NODES - htmlDomNodeCount(html)) / MAX_DOM_NODE_GROWTH_PER_HIGHLIGHT
  );
  if (remainingHighlights === 0) return html;
  return transformHtmlSegments(
    html,
    (text) => {
      if (!text || remainingHighlights === 0 || remainingChars < HIGHLIGHT_MARKUP_CHARS) return text;
      const spans = text.includes('&') ? decodeHtmlTextWithSpans(text) : undefined;
      const decoded = spans?.decoded ?? text;
      const emit = (from: number, to: number) =>
        spans ? emitDecodedRange(text, spans, from, to) : escapeHtmlDelimiters(text.slice(from, to));
      pattern.lastIndex = 0;
      let output = '';
      let lastEnd = 0;
      for (let match = pattern.exec(decoded); match; match = pattern.exec(decoded)) {
        const start = match.index;
        const end = pattern.lastIndex;
        if (isInsideSurrogatePair(decoded, start) || isInsideSurrogatePair(decoded, end)) continue;
        if (remainingHighlights === 0) break;
        const overhead = lastEnd ? 0 : (spans?.delimiterEscapeOverhead ?? countDelimiterEscapeOverhead(text));
        const cost = HIGHLIGHT_MARKUP_CHARS + overhead;
        if (remainingChars < cost) break;
        remainingHighlights -= 1;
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

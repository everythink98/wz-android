// Bound start-hint scans to the current paragraph (blank line or block interrupt) and reuse per lexer.
const PARAGRAPH_INTERRUPT =
  /\n(?=[ \t]*(?:\n|$)| {0,3}(?:#{1,6}(?:[\t \n]|$)|>|`{3,}[^`\n]*\n|~{3,}[^\n]*\n|(?:[*+-]|1[.)])[\t ]))/g;

type MarkedStartContext = { lexer?: { state?: { top?: boolean } } };
type Paragraph = { source: string; paragraph: string; absent: Set<string> };
const cachedParagraphByLexer = new WeakMap<object, Paragraph>();

function blockParagraphPrefix(source: string) {
  const firstBreak = source.indexOf('\n');
  if (firstBreak < 0) return source;
  if (source.charCodeAt(firstBreak + 1) === 10) return source.slice(0, firstBreak);
  PARAGRAPH_INTERRUPT.lastIndex = firstBreak;
  const end = PARAGRAPH_INTERRUPT.exec(source)?.index;
  return end === undefined ? source : source.slice(0, end);
}

export function markdownBlockStart(marker: string | RegExp, hint?: string) {
  return function (this: MarkedStartContext | void, source: string) {
    const lexer = this?.lexer;
    if (lexer?.state?.top === false) return -1;
    let cached = lexer && cachedParagraphByLexer.get(lexer);
    const offset = cached ? cached.source.length - source.length : 0;
    // Interrupts start at a newline. Consuming a prefix inside the paragraph preserves its end.
    if (!cached || cached.source !== source) {
      cached =
        cached && offset > 0 && offset < cached.paragraph.length && cached.source.slice(offset) === source
          ? { source, paragraph: cached.paragraph.slice(offset), absent: cached.absent }
          : { source, paragraph: blockParagraphPrefix(source), absent: new Set() };
      if (lexer) cachedParagraphByLexer.set(lexer, cached);
    }
    const { paragraph } = cached;
    if (!paragraph) return -1;
    const literal = typeof marker === 'string' ? marker : hint;
    if (literal) {
      if (cached.absent.has(literal)) return -1;
      const position = paragraph.indexOf(literal);
      if (position < 0) cached.absent.add(literal);
      if (position < 0 || typeof marker === 'string') return position;
    }
    return paragraph.search(marker);
  };
}

import { parser as markdownParser } from '@lezer/markdown';
import { maskMarkdownCode } from '@/domain/forum/markdownCode';

// A block that cannot interrupt a paragraph needs a blank line when written after one.
const blockInterrupt = / {0,3}(?:#{1,6}(?:[\t \n]|$)|>|`{3,}[^`\n]*\n|~{3,}[^\n]*\n|(?:[*+-]|1[.)])[\t ])/;
const PARAGRAPH_INTERRUPT = new RegExp(String.raw`\n(?=[ \t]*(?:\n|$)|${blockInterrupt.source})`, 'g');
const leadingBlock = new RegExp('^' + blockInterrupt.source);

export function interruptsMarkdownParagraph(source: string) {
  return leadingBlock.test(source);
}

type MarkedStartContext = { lexer?: { state?: { top?: boolean } } };
type Paragraph = { source: string; paragraph: string; absent: Set<string> };
const blockByLexer = new WeakMap<object, { input: string; cached?: Paragraph }>();

// Marked gives block tokenizers the entire input but calls start() with source.slice(1).
// Use the full input for code spans at column zero and keep all offsets relative to the start hint.
export function readBlockStart(this: { lexer: object }, source: string) {
  const block = blockByLexer.get(this.lexer);
  if (block) block.input = source;
  else blockByLexer.set(this.lexer, { input: source });
  return undefined;
}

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
    const block = lexer && blockByLexer.get(lexer);
    const input = block?.input ?? source;
    let cached = block?.cached;
    const offset = cached ? cached.source.length - input.length : 0;
    // Interrupts start at a newline. Consuming a prefix inside the paragraph preserves its end.
    if (!cached || cached.source !== input) {
      if (cached && offset > 0 && offset < cached.paragraph.length && cached.source.slice(offset) === input) {
        cached = { source: input, paragraph: cached.paragraph.slice(offset), absent: cached.absent };
      } else {
        const paragraph = blockParagraphPrefix(input);
        const active = paragraph.includes('`') ? maskMarkdownCode(paragraph, false, markdownParser) : paragraph;
        cached = { source: input, paragraph: active.slice(input.length - source.length), absent: new Set() };
      }
      if (block) block.cached = cached;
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

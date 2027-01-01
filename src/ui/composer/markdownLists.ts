import type {
  JSONContent,
  MarkdownParseHelpers,
  MarkdownRendererHelpers,
  MarkdownToken,
  MarkdownTokenizer,
  RenderContext
} from '@tiptap/core';
import { getListMarker, parseListMarker, TaskList } from '@tiptap/extension-list';
import { interruptsMarkdownParagraph, markdownBlockStart } from './markdownBlockStart';

const letters = /[ivxlcdmIVXLCDM]+|[a-z]{1,2}|[A-Z]{1,2}/;
const marker = new RegExp(String.raw`^[ \t]*(\d+|${letters.source})[.)][ \t]+`);
const nestedLetter = markdownBlockStart(new RegExp(String.raw`\n {0,3}(?:${letters.source})[.)][ \t]`));
const endsLazyContinuation =
  /^(?:#{1,6}(?:\s|$)|[-+*]\s|```|~~~|\$\$|(?:-[ \t]*){3,}$|(?:_[ \t]*){3,}$|(?:\*[ \t]*){3,}$)/;

// Only markers before the item's content column are siblings. The block lexer
// owns everything inside the item, including nested lists, fences and forum cards.
export function orderedListTokenizer(): MarkdownTokenizer {
  let depth = 0;
  return {
    name: 'orderedList',
    level: 'block',
    start(this: ThisParameterType<typeof nestedLetter>, source) {
      return depth ? nestedLetter.call(this, source) : -1;
    },
    tokenize(source, _tokens, lexer) {
      const first = marker.exec(source);
      if (!first) return;
      const { type, start } = parseListMarker(first[1]!);
      const items: MarkdownToken[] = [];
      let column = first[0].length;
      let from = 0;
      let end = source.length;
      let sawBlankLine = false;
      let lines: string[] = [];

      function addItem(to: number) {
        const tokens = lexer.blockTokens(lines.join('\n').trimEnd());
        items.push({ type: 'list_item', raw: source.slice(from, to), tokens });
      }

      depth++;
      try {
        for (const { 0: line, index } of source.matchAll(/^[^\n]*/gm)) {
          const text = line.trimStart();
          const indent = line.length - text.length;
          const sibling = index === 0 ? first : indent < column && marker.exec(line);
          if (sibling) {
            if (index) addItem(index - 1);
            from = index;
            column = sibling[0].length;
            lines = [line.slice(column)];
            sawBlankLine = false;
          } else if (!text) {
            lines.push('');
            sawBlankLine = true;
          } else if (!indent && (sawBlankLine || endsLazyContinuation.test(line))) {
            end = index - 1;
            break;
          } else lines.push(line.slice(Math.min(column, indent)));
        }
        addItem(end);
      } finally {
        depth--;
      }
      return { type: 'list', ordered: true, start, typeMarker: type, items, raw: source.slice(0, end) };
    }
  };
}

// Use the same listItem parser as bullet lists. A tight list can supply inline
// tokens instead of a paragraph, so check the schema after parsing the items.
export function parseOrderedList(token: MarkdownToken, helpers: MarkdownParseHelpers) {
  if (!token.ordered) return [];
  const items = helpers.parseChildren(token.items ?? []);
  for (const item of items) {
    if (item.content?.[0]?.type !== 'paragraph')
      item.content = [helpers.createNode('paragraph'), ...(item.content ?? [])];
  }
  return helpers.createNode('orderedList', { start: token.start, type: token.typeMarker }, items);
}

export function renderListItem(node: JSONContent, helpers: MarkdownRendererHelpers, context: RenderContext) {
  const attrs = context.meta?.parentAttrs;
  const prefix =
    context.parentType === 'orderedList' ? getListMarker(attrs?.type, (attrs?.start ?? 1) - 1 + context.index) : '- ';
  const blocks = node.content ?? [];
  let body = '';
  for (const [index, block] of blocks.entries()) {
    const content = helpers.renderChild?.(block, index) ?? helpers.renderChildren([block]);
    const previous = blocks[index - 1];
    if (previous) {
      const afterText = previous.type === 'paragraph' && previous.content?.length;
      const separate = block.type === 'paragraph' || (afterText && !interruptsMarkdownParagraph(content));
      body += separate && !body.endsWith('\n') && !content.startsWith('\n') ? '\n\n' : '\n';
    }
    body += content;
  }
  return prefix + body.replace(/\n(?=[^\n])/g, '\n' + ' '.repeat(prefix.length));
}

// Avoid splitting the remaining document on every non-task line.
const taskTokenizer = TaskList.config.markdownTokenizer!;
export const ComposerTaskList = TaskList.extend({
  markdownTokenizer: {
    ...taskTokenizer,
    tokenize(source, tokens, lexer) {
      if (/^\s*[-+*]\s+\[[ xX]\]\s/.test(source)) return taskTokenizer.tokenize(source, tokens, lexer);
    }
  }
});

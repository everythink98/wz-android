const codeNodes = new Set(['InlineCode', 'FencedCode', 'CodeBlock']);

export function maskMarkdownCode(
  markdown: string,
  maskLinks = false,
  grammar?: typeof import('@lezer/markdown').parser
) {
  if (!/[`~\t]| {4}/.test(markdown) && !(maskLinks && /\][(\[:]/.test(markdown))) return markdown;
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- The native composer needs the grammar only for syntax-bearing drafts.
  const parser = grammar ?? (require('@lezer/markdown') as typeof import('@lezer/markdown')).parser;
  let cursor = 0;
  let masked = '';
  parser.parse(markdown).iterate({
    enter(node) {
      const link =
        maskLinks &&
        (node.name === 'LinkReference' ||
          ((node.name === 'Link' || node.name === 'Image') &&
            (node.node.getChild('LinkLabel') || node.node.getChildren('LinkMark').length > 2)));
      if (!codeNodes.has(node.name) && !link) return;
      masked += markdown.slice(cursor, node.from) + ' '.repeat(node.to - node.from);
      cursor = node.to;
      return false;
    }
  });
  return masked + markdown.slice(cursor);
}

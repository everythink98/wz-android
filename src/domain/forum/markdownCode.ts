const codeNodes = new Set(['InlineCode', 'FencedCode', 'CodeBlock']);

export function maskMarkdownCode(
  markdown: string,
  maskLinks = false,
  grammar?: typeof import('@lezer/markdown').parser
) {
  if (!/[`~\t]| {4}/.test(markdown) && !(maskLinks && /\][(\[:]/.test(markdown))) return markdown;
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- The native composer needs the grammar only for syntax-bearing drafts.
  const parser = grammar ?? (require('@lezer/markdown') as typeof import('@lezer/markdown')).parser;
  const ranges: { from: number; to: number }[] = [];
  parser.parse(markdown).iterate({
    enter(node) {
      const link =
        maskLinks &&
        (node.name === 'LinkReference' ||
          ((node.name === 'Link' || node.name === 'Image') &&
            (node.node.getChild('LinkLabel') || node.node.getChildren('LinkMark').length > 2)));
      if (!codeNodes.has(node.name) && !link) return;
      ranges.push({ from: node.from, to: node.to });
      return false;
    }
  });
  if (!ranges.length) return markdown;
  let cursor = 0;
  let masked = '';
  for (const { from, to } of ranges) {
    masked += markdown.slice(cursor, from);
    masked += ' '.repeat(to - from);
    cursor = to;
  }
  return masked + markdown.slice(cursor);
}

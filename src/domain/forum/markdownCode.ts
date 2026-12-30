const codeNodes = new Set(['InlineCode', 'FencedCode', 'CodeBlock']);

export function maskMarkdownCode(
  markdown: string,
  maskLinks = false,
  grammar?: typeof import('@lezer/markdown').parser,
  keepLink?: (from: number, to: number, labelFrom?: number) => boolean
) {
  if (!/[`~\t]| {4}/.test(markdown) && !(maskLinks && /\][(\[:]/.test(markdown))) return markdown;
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- The native composer needs the grammar only for syntax-bearing drafts.
  const parser = grammar ?? (require('@lezer/markdown') as typeof import('@lezer/markdown')).parser;
  let cursor = 0;
  let masked = '';
  parser.parse(markdown).iterate({
    enter(node) {
      const linkLike = maskLinks && (node.name === 'Link' || node.name === 'Image');
      const label = linkLike ? node.node.getChild('LinkLabel') : null;
      const link =
        maskLinks &&
        (node.name === 'LinkReference' || label || (linkLike && node.node.getChildren('LinkMark').length > 2));
      if (link && linkLike && keepLink?.(node.from, node.to, label?.from)) return;
      if (!codeNodes.has(node.name) && !link) return;
      masked += markdown.slice(cursor, node.from) + ' '.repeat(node.to - node.from);
      cursor = node.to;
      return false;
    }
  });
  return masked + markdown.slice(cursor);
}

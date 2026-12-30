import { parseHtml } from '@/domain/forum/html';

export function maxElementDepth(html: string): number {
  const body = parseHtml(`<body>${html}</body>`).querySelector('body');
  if (!body) throw new Error('Missing test document body');
  const pending = [{ node: body, depth: 0 }];
  let maxDepth = 0;
  while (pending.length) {
    const { node, depth } = pending.pop()!;
    maxDepth = Math.max(maxDepth, depth);
    for (const child of node.children) pending.push({ node: child, depth: depth + 1 });
  }
  return maxDepth;
}

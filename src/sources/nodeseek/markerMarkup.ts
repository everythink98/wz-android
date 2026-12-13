import type { HTMLElement, Node } from 'node-html-parser';
import { parseHtml } from '@/domain/forum/html';

// Both marker URLs need a question mark, possibly encoded as an HTML entity.
export function mayContainNodeSeekMarkers(html: unknown) {
  return typeof html !== 'string' || /[?&]/.test(html);
}

/** Visit markers in document order. Links are atomic and code is literal. */
export function replaceNodeSeekMarkers(
  root: HTMLElement,
  anchorHtml: (anchor: HTMLElement) => string | undefined,
  textHtml: (node: Node) => string | undefined
) {
  const stack: { element: HTMLElement; index: number; output?: Node[] }[] = [];
  function visit(element: HTMLElement) {
    const tag = element.rawTagName?.toLowerCase();
    if (tag === 'a') return anchorHtml(element);
    if (tag !== 'pre' && tag !== 'code') stack.push({ element, index: 0 });
  }

  const rootHtml = visit(root);
  if (rootHtml !== undefined) root.replaceWith(...parseHtml(rootHtml).childNodes);
  while (stack.length) {
    const frame = stack[stack.length - 1];
    const { element, index } = frame;
    const children = element.childNodes;
    if (index === children.length) {
      if (frame.output) element.childNodes = frame.output;
      stack.pop();
      continue;
    }

    const child = children[frame.index++];
    const html =
      child.nodeType === 1 ? visit(child as HTMLElement) : child.nodeType === 3 ? textHtml(child) : undefined;
    if (html === undefined) {
      frame.output?.push(child);
      continue;
    }
    const output = (frame.output ??= children.slice(0, index));
    child.parentNode = null;
    for (const replacement of parseHtml(html).childNodes) {
      replacement.parentNode = element;
      output.push(replacement);
    }
  }
}

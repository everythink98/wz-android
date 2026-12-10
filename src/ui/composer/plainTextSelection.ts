export function replaceComposerSelection(
  content: string,
  selection: { start: number; end: number } | undefined,
  insertion: string
) {
  const start = Math.max(0, Math.min(selection?.start ?? content.length, content.length));
  const end = Math.max(start, Math.min(selection?.end ?? content.length, content.length));
  return { content: content.slice(0, start) + insertion + content.slice(end), cursor: start + insertion.length };
}

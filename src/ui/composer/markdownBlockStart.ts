// Marked passes the whole remaining draft to each start hint. A paragraph stops at
// a blank line, but the block tokenizer still needs the full text to find its end.
export function markdownBlockStart(marker: string | RegExp) {
  return (source: string) => {
    const end = source.indexOf('\n\n');
    const paragraph = end < 0 ? source : source.slice(0, end);
    return typeof marker === 'string' ? paragraph.indexOf(marker) : paragraph.search(marker);
  };
}

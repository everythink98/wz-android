// The label is already Markdown. Only the destination and title have lost their
// delimiters and backslash escapes during parsing.
export function markdownLink(label: string, href: string | null | undefined, title?: string | null) {
  const url = (href ?? '').replace(/[\\<>]/g, '\\$&');
  const destination = (!url && title) || /[\s()<>]/.test(url) ? `<${url}>` : url;
  const suffix = title ? ` "${title.replace(/["\\]/g, '\\$&')}"` : '';
  return `[${label}](${destination}${suffix})`;
}

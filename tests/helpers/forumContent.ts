import { prepareForumContentHtml, requirePreparedForumContent } from '@/domain/forum/topicContentSplit';

export function compiledForumContent({
  html,
  ...options
}: Parameters<typeof prepareForumContentHtml>[1] & { html: string | undefined }) {
  const prepared = prepareForumContentHtml(html, options);
  return requirePreparedForumContent(prepared, html, options);
}

import { parseHtml } from '@/domain/forum/html';
import type { FeedResponse, TopicDetail } from '@/domain/forum/models';
import { parseYaohuoListDocument } from '@/sources/yaohuo/feedParser';
import { ensureYaohuoHtmlLoggedIn } from '@/sources/yaohuo/sessionParser';
import { parseYaohuoTopicDocument } from '@/sources/yaohuo/topicParser';

export function parseYaohuoListHtml(
  html: string,
  options: Parameters<typeof parseYaohuoListDocument>[2] & { url?: string } = {}
): FeedResponse {
  ensureYaohuoHtmlLoggedIn(html, options.url);
  return parseYaohuoListDocument(parseHtml(html), html, options);
}

export function parseYaohuoTopicHtml(html: string, location: { id: string; url?: string }): TopicDetail {
  ensureYaohuoHtmlLoggedIn(html, location.url);
  return parseYaohuoTopicDocument(parseHtml(html), html, location);
}

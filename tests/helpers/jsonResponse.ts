export function jsonResponse(value: unknown) {
  return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
}

// Leave the content type to Response when the site fixture has no JSON header.
export function jsonTextResponse(value: unknown) {
  return new Response(JSON.stringify(value));
}

export function linuxDoListResponse(topicList: { topics: readonly unknown[]; more_topics_url?: string | null }) {
  return jsonResponse({ topic_list: topicList });
}

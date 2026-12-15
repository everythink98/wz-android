export function jsonResponse(value: unknown, init?: ResponseInit) {
  const headers = new Headers(init?.headers);
  if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  return new Response(JSON.stringify(value), { ...init, headers });
}

// Leave the content type to Response when the site fixture has no JSON header.
export function jsonTextResponse(value: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(value), init);
}

export function htmlResponse(body: string, init?: ResponseInit) {
  const headers = new Headers(init?.headers);
  if (!headers.has('content-type')) headers.set('content-type', 'text/html; charset=utf-8');
  return new Response(body, { ...init, headers });
}

export function withResponseUrl(response: Response, url: string) {
  Object.defineProperty(response, 'url', { value: url, configurable: true });
  return response;
}

export function linuxDoListResponse(topics: readonly unknown[], moreTopicsUrl?: string | null) {
  return jsonResponse({ topic_list: { topics, more_topics_url: moreTopicsUrl } });
}

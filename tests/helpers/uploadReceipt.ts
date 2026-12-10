export function mockUploadReceipt(response: Response, requestedUrl: string) {
  if (
    ['api.nodeimage.com', 'aapi.helioho.st', 'tc.qdqqd.com', 'linux.do'].includes(new URL(requestedUrl).hostname) &&
    !Object.hasOwn(response, 'url')
  ) {
    Object.defineProperty(response, 'url', { value: requestedUrl, configurable: true });
  }
  return response;
}

export function mockYaohuoUploadCapability(url: string) {
  return mockUploadReceipt(
    new Response(null, {
      status: 204,
      headers: { 'access-control-allow-origin': 'https://www.yaohuo.me', 'access-control-allow-methods': 'POST' }
    }),
    url
  );
}

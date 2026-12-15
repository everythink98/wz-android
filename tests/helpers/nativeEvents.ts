export function layoutEvent(width: number, height: number, y = 0) {
  return { nativeEvent: { layout: { x: 0, y, width, height } } };
}

export function webViewMessage(body: unknown, url?: string) {
  const data = JSON.stringify(body);
  return { nativeEvent: url === undefined ? { data } : { url, data } };
}

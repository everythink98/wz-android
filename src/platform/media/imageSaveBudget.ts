export const MAX_SAVED_RASTER_BYTES = 128 * 1024 * 1024;

export function assertInlineRasterSize(base64: string, maxBytes: number) {
  // Most inline images fit even if every character represents data.
  if (Math.floor((base64.length * 3) / 4) <= maxBytes) return;
  let dataCharacters = base64.length;
  for (const ignored of base64.matchAll(/[\s=]+/gu)) dataCharacters -= ignored[0].length;
  if (Math.floor((dataCharacters * 3) / 4) > maxBytes) throw new Error('图片文件过大');
}

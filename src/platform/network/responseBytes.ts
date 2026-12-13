import { toByteArray } from 'base64-js';

export function decodeLooseBase64(value: string): Uint8Array {
  const standard = decodeStandardBase64(value);
  if (standard) return standard;
  const unpadded = value.split('=', 1)[0].replace(/[^A-Za-z0-9+/_-]/g, '');
  if (unpadded.length < 2) return new Uint8Array();
  return toByteArray(unpadded.padEnd(Math.ceil(unpadded.length / 4) * 4, '='));
}

export function decodeStandardBase64(value: string): Uint8Array | null {
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  if (typeof atob === 'function') {
    try {
      // Decode whole quartets in bounded chunks so a large SVG needs no full binary string.
      const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
      const bytes = new Uint8Array((value.length / 4) * 3 - padding);
      let offset = 0;
      for (let start = 0; start < value.length; start += 8192) {
        const binary = atob(value.slice(start, start + 8192));
        for (let i = 0, n = binary.length; i < n; i++) bytes[offset++] = binary.charCodeAt(i);
      }
      if (offset === bytes.length) return bytes;
    } catch {
      // Fall back if the host rejects a non-canonical final quartet.
    }
  }
  return toByteArray(value);
}

const MINIMUM_CODE_POINT_BY_WIDTH = [0, 0, 0x80, 0x800, 0x10000];

function utf8SequenceWidth(lead: number): number {
  return lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
}

// Some older decoders ignore view offsets or strip a leading BOM.
const UTF8_VIEW = Uint8Array.of(1, 0xef, 0xbb, 0xbf, 0, 0xe4, 0xb8, 0xad, 1).subarray(1, -1);

function responseDecoder(large: boolean) {
  try {
    const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    if (!strict.fatal || !strict.ignoreBOM) return;
    // Avoid the cost of a native exception on a short malformed block.
    const decoder = large ? strict : new TextDecoder('utf-8', { ignoreBOM: true });
    if (decoder.ignoreBOM && decoder.decode(UTF8_VIEW) === '\ufeff\0中') return decoder;
  } catch {
    // TextDecoder or its options may be unavailable.
  }
}

// Preserve a leading BOM and one replacement per malformed byte in remote data.
export function decodeResponseUtf8(bytes: Uint8Array): string {
  const blockSize = 2048;
  const large = bytes.length > 2 * blockSize;
  const decoder = bytes.length >= 256 && responseDecoder(large);
  if (!decoder) return decodeBytewise(bytes);
  try {
    // Each byte of a truncated final sequence needs its own replacement.
    let start = bytes.length - 1;
    while (start > bytes.length - 4 && (bytes[start] & 0xc0) === 0x80) start--;
    const lead = bytes[start];
    const truncated = lead >= 0xc2 && lead <= 0xf4 && start + utf8SequenceWidth(lead) > bytes.length;
    const input = truncated ? bytes.subarray(0, start) : bytes;
    const text = decoder.decode(input);
    // A replacement spanning several bytes always shortens the decoded string.
    if (large || text.length === input.length || !text.includes('\ufffd')) {
      return truncated ? text + '\ufffd'.repeat(bytes.length - start) : text;
    }
  } catch {
    // Strict decoding rejected the response.
  }
  if (!large) return decodeBytewise(bytes);
  // Retry once in blocks of at most 2048 + 3 bytes. Keep any four-byte code point intact.
  let output = '';
  for (let start = 0; start < bytes.length;) {
    let end = start + blockSize;
    while (end < bytes.length && end < start + blockSize + 3 && (bytes[end] & 0xc0) === 0x80) end++;
    output += decodeResponseUtf8(bytes.subarray(start, end));
    start = end;
  }
  return output;
}

function decodeBytewise(bytes: Uint8Array): string {
  let output = '';
  const chunk: number[] = [];
  const length = bytes.length;
  for (let index = 0; index < length; index++) {
    const first = bytes[index];
    let codePoint = first;
    if (first >= 0xc2 && first <= 0xf4) {
      const width = utf8SequenceWidth(first);
      codePoint = first & (0x7f >> width);
      let size = 1;
      while (size < width && index + size < length && (bytes[index + size] & 0xc0) === 0x80) {
        codePoint = codePoint * 64 + (bytes[index + size] & 0x3f);
        size++;
      }
      const scalar = codePoint <= 0x10ffff && (codePoint < 0xd800 || codePoint > 0xdfff);
      if (size === width && codePoint >= MINIMUM_CODE_POINT_BY_WIDTH[width] && scalar) index += size - 1;
      else codePoint = 0xfffd;
    } else if (first >= 0x80) codePoint = 0xfffd;
    chunk.push(codePoint);
    // Keep large responses below Hermes's variadic argument limit.
    if (chunk.length === 2048) {
      output += String.fromCodePoint.apply(null, chunk);
      chunk.length = 0;
    }
  }
  return output + String.fromCodePoint.apply(null, chunk);
}

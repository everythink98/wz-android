import { describe, expect, it } from 'vitest';
import { resolveSafeHttpUrl, resolveSafeImageUrl, resolveSafeLinkUrl } from './safeUrls';

const BASE_URL = 'https://linux.do/t/topic/123';
const SAFE_DATA_PNG = 'data:image/png;base64,iVBORw0KGgo=';

describe('safeUrls protocol allowlist helpers', () => {
  it('resolves valid http, https, and relative URLs', () => {
    expect(resolveSafeHttpUrl('https://www.nodeseek.com/post-1-1')).toBe('https://www.nodeseek.com/post-1-1');
    expect(resolveSafeHttpUrl('http://example.com/path?a=1')).toBe('http://example.com/path?a=1');
    expect(resolveSafeHttpUrl('/uploads/img.png', BASE_URL)).toBe('https://linux.do/uploads/img.png');
    expect(resolveSafeHttpUrl('//cdn.example.com/a.jpg', BASE_URL)).toBe('https://cdn.example.com/a.jpg');
    expect(resolveSafeLinkUrl('/t/456', BASE_URL)).toBe('https://linux.do/t/456');
  });

  it('allows mailto: in resolveSafeLinkUrl while blocking it in resolveSafeHttpUrl and resolveSafeImageUrl', () => {
    expect(resolveSafeLinkUrl('mailto:user@example.com')).toBe('mailto:user@example.com');
    expect(resolveSafeLinkUrl('  MAILTO:user@example.com  ')).toBe('mailto:user@example.com');
    expect(resolveSafeHttpUrl('mailto:user@example.com')).toBeUndefined();
    expect(resolveSafeImageUrl('mailto:user@example.com')).toBeUndefined();
  });

  it('blocks javascript:, vbscript:, data:, file:, and malformed URLs', () => {
    const dangerous = [
      'javascript:alert(1)',
      '  JaVaScRiPt:alert(1)',
      'java\tscript:alert(1)',
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      'data:image/svg+xml,<svg onload=alert(1)>',
      'file:///etc/passwd',
      'blob:https://linux.do/123',
      '',
      '   ',
      undefined,
      null
    ];

    for (const candidate of dangerous) {
      expect(resolveSafeHttpUrl(candidate, BASE_URL), `http ${String(candidate)}`).toBeUndefined();
      expect(resolveSafeLinkUrl(candidate, BASE_URL), `link ${String(candidate)}`).toBeUndefined();
      expect(resolveSafeImageUrl(candidate, BASE_URL), `image ${String(candidate)}`).toBeUndefined();
    }
  });

  it('allows validated raster data:image URLs only in resolveSafeImageUrl', () => {
    expect(resolveSafeImageUrl(SAFE_DATA_PNG, BASE_URL)).toBe(SAFE_DATA_PNG);
    expect(resolveSafeHttpUrl(SAFE_DATA_PNG, BASE_URL)).toBeUndefined();
    expect(resolveSafeLinkUrl(SAFE_DATA_PNG, BASE_URL)).toBeUndefined();
  });
});

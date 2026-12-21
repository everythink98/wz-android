export function isSvgContentType(value: string | null) {
  return /(?:^|;|\s)(?:image|application)\/svg\+xml(?:;|\s|$)/i.test(value || '');
}

export function avatarImageType(value: string | null) {
  if (/(?:^|;|\s)image\/(?:png|jpe?g|webp|gif|avif|bmp)(?:;|\s|$)/i.test(value || '')) return 'bitmap';
  const type = value?.split(';', 1)[0].trim().toLowerCase();
  return !type || type === 'application/octet-stream' || isSvgContentType(type) ? 'probe' : 'unsupported';
}

export function hasNoStoreDirective(headers: Headers) {
  return /(?:^|,)\s*no-store\s*(?:,|$)/i.test(headers.get('cache-control') || '');
}

export function positiveHeaderNumber(value: string | null) {
  const parsed = value ? Number(value) : 0;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

const mediaReferrerPolicies = [
  'no-referrer',
  'no-referrer-when-downgrade',
  'origin',
  'origin-when-cross-origin',
  'same-origin',
  'strict-origin',
  'strict-origin-when-cross-origin',
  'unsafe-url'
] as const;
export type MediaReferrerPolicy = (typeof mediaReferrerPolicies)[number];

export interface MediaReferrerContext {
  documentUrl: string;
  documentPolicy?: MediaReferrerPolicy;
}

export function normalizeForumImageUrl(value: string) {
  const clean = String(value || '').trim();
  return clean.startsWith('//') ? `https:${clean}` : clean;
}

const MEDIA_REFERRER_POLICIES = new Set(mediaReferrerPolicies);

export function normalizeMediaReferrerPolicy(value: unknown): MediaReferrerPolicy | undefined {
  const candidate = String(value || '').toLowerCase() as MediaReferrerPolicy;
  return MEDIA_REFERRER_POLICIES.has(candidate) ? candidate : undefined;
}

export function normalizeMediaReferrerPolicyHeader(value: unknown): MediaReferrerPolicy | undefined {
  const candidates = String(value || '').split(',');
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const candidate = normalizeMediaReferrerPolicy(candidates[index].trim());
    if (candidate) return candidate;
  }
  return undefined;
}

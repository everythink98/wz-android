import { sha256Hex } from './sha256';

type ProxyTransport = {
  protocol: string;
  host: string;
  port: number;
  username?: string;
  password?: string;
};

function encodeCanonicalFields(fields: readonly (string | undefined)[]): string {
  return fields.map((field) => (field === undefined ? 'u' : `s${field.length}:${field}`)).join('|');
}

/**
 * Produces an opaque transport apply identity covering protocol, host, port, username, and password
 * (excluding display name and profile ID so cosmetic metadata edits do not restart the relay).
 */
export function buildProxyApplyFingerprint(profile: ProxyTransport | null | undefined): string {
  if (!profile) return '';
  const payload = encodeCanonicalFields([
    profile.protocol,
    profile.host,
    String(profile.port),
    profile.username,
    profile.password
  ]);
  return `apply:${sha256Hex(payload).slice(0, 32)}`;
}

import { sha256Hex } from './sha256';

export type NetworkProxyScopeMode = 'system' | 'proxy';

export type NetworkProxyScopeProfile = {
  id?: string;
  protocol: string;
  host: string;
  port: number;
  username?: string;
  password?: string;
};

export type NetworkProxyScopeState = {
  enabled: boolean;
  activeId: string | null;
  profiles: readonly (NetworkProxyScopeProfile & { id: string })[];
};

function encodeCanonicalFields(fields: readonly (string | undefined)[]): string {
  return fields.map((field) => (field === undefined ? 'u' : `s${field.length}:${field}`)).join('|');
}

/**
 * Produces a deterministic, opaque, non-secret fingerprint for UI/route change detection.
 * Never embeds raw credentials, hosts, or ports in the returned key.
 */
export function buildProxyScopeFingerprint(
  profile: NetworkProxyScopeProfile | null | undefined,
  mode: NetworkProxyScopeMode = profile ? 'proxy' : 'system'
): string {
  if (mode === 'system' || !profile) return 'system';
  const payload = encodeCanonicalFields([
    mode,
    profile.id ?? '',
    profile.protocol,
    profile.host,
    String(profile.port),
    profile.username,
    profile.password
  ]);
  return `proxy:${sha256Hex(payload).slice(0, 32)}`;
}

/**
 * Produces an opaque transport apply identity covering protocol, host, port, username, and password
 * (excluding display name and profile ID so cosmetic metadata edits do not restart the relay).
 */
export function buildProxyApplyFingerprint(profile: NetworkProxyScopeProfile | null | undefined): string {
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

/**
 * Derives an opaque, non-secret scope key for the active network proxy configuration.
 */
export function getNetworkProxyScopeKey(state: NetworkProxyScopeState): string {
  if (!state.enabled || !state.activeId) return 'system';
  const active = state.profiles.find((profile) => profile.id === state.activeId) ?? null;
  return buildProxyScopeFingerprint(active, 'proxy');
}

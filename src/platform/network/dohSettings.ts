export type DohService = {
  name: string;
  url: string;
  seeds?: string[];
};

export type DohPreset = DohService & { note?: string; relay?: string; manualOnly?: true };
// Preserve the service indices used by the comparison harness.
export const dohPresets: readonly DohPreset[] = [
  { name: 'DNSPod', url: 'https://doh.pub/dns-query' },
  {
    name: '腾讯 DNS',
    url: 'https://dns.pub/dns-query',
    note: 'dns.pub 支持情况未核实，建议使用 DNSPod',
    manualOnly: true
  },
  { name: 'Cloudflare', url: 'https://cloudflare-dns.com/dns-query' },
  {
    name: 'Canadian Shield',
    url: 'https://private.canadianshield.cira.ca/dns-query',
    note: 'CIRA 仅限加拿大居民个人非商业使用',
    manualOnly: true
  },
  { name: '阿里 DNS', url: 'https://dns.alidns.com/dns-query' },
  { name: 'Quad9', url: 'https://dns.quad9.net/dns-query', note: '过滤恶意域名，法国出口受限' },
  { name: 'Google', url: 'https://dns.google/dns-query' },
  { name: 'Edge Smart DoH', url: 'https://edge.1molchuan.top/dns-query', note: '调整部分站点的解析结果' },
  { name: 'Cloudflare DNS', url: 'https://cf-doh.yormb.cn/cloudflare/dns-query', relay: 'Yormb' },
  { name: 'Google Public DNS', url: 'https://cf-doh.yormb.cn/google/dns-query', relay: 'Yormb' },
  { name: '360 安全 DNS', url: 'https://doh.360.cn/dns-query' },
  { name: 'DNS.SB', url: 'https://doh.dns.sb/dns-query' },
  { name: 'AdGuard DNS', url: 'https://unfiltered.adguard-dns.com/dns-query', note: '无过滤版' }
];

export type DohOptions = { echUrl?: string; dohServices?: DohService[]; presetSeeds?: Record<string, string[]> };
export type DohSettings = DohOptions & { dohUrl?: string; forceDoh?: boolean };
export type DohRoute = {
  protocol: 'doh';
  endpoint: string;
  echEndpoint?: string;
  seeds?: string[];
  echSeeds?: string[];
};

// Keep existing HTTPS profiles readable, including resolvers on a private network.
export function normalizeDohUrl(value: unknown) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length <= 512 && /^https:\/\/[^/?#@\\\s]+(?:\/[^?#\\\s]*)?$/iu.test(text)) {
    try {
      const url = new URL(text);
      if (url.hostname && !url.username && !url.password && url.port !== '0' && url.href.length <= 512) return url.href;
    } catch {
      // A malformed URL must not turn an encrypted route into system DNS.
    }
  }
  throw new Error('请填写有效的 HTTPS 地址，不含账号、查询参数或片段。');
}

function publicAddress(input: string): string | undefined {
  if (input.includes(':')) {
    if (!/^[\da-f:]+$/i.test(input)) return;
    try {
      const value = new URL('https://[' + input + ']/').hostname.replace(/^\[|\]$/g, '').toLowerCase();
      if (/^[23][\da-f]{3}:/.test(value) && !value.startsWith('2001:db8:')) return value;
    } catch {
      return;
    }
  } else if (/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(input)) {
    const octets = input.split('.').map(Number);
    const [a, b, c, d] = octets;
    if (
      octets.some((n) => n > 255) ||
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && (c === 2 || (c === 0 && d !== 9 && d !== 10))))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    )
      return;
    return input;
  }
}

function normalizeSeeds(value: unknown, host: string) {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new Error('请填写有效的公网 IPv4 或 IPv6 地址。');
  const seeds = new Set<string>();
  for (const item of value) {
    const ip = typeof item === 'string' && publicAddress(item);
    if (!ip) throw new Error('请填写有效的公网 IPv4 或 IPv6 地址。');
    seeds.add(ip);
  }
  if (!seeds.size) return;
  if (seeds.size > 8) throw new Error('最多填写 8 个引导 IP。');
  if (host.includes(':') || /^[\d.]+$/.test(host)) throw new Error('使用引导 IP 时，服务地址请填写域名。');
  return [...seeds];
}

function seedList(value: string) {
  return value.split(/[,，\s]+/).filter(Boolean);
}

export function editPresetSeeds(current: DohOptions['presetSeeds'], url: string, input: string) {
  const seeds = normalizeSeeds(seedList(input), new URL(url).hostname);
  const next = { ...current };
  if (seeds) next[url] = seeds;
  else delete next[url];
  return Object.keys(next).length ? next : undefined;
}

function normalizedService(service: DohService, others: readonly DohService[]): DohService {
  const name = typeof service?.name === 'string' ? service.name.trim() : '';
  if (!name || name.length > 40 || /[\p{Cc}]/u.test(name)) throw new Error('请填写 1 到 40 个字符的名称。');
  if (name.includes('://')) throw new Error('名称中请勿填写服务地址。');
  const url = normalizeDohUrl(service.url);
  const seeds = normalizeSeeds(service.seeds, new URL(url).hostname);
  for (const list of [dohPresets, others]) {
    if (list.some((entry) => entry.url === url)) throw new Error('该地址已有服务，请直接选择。');
    if (list.some((entry) => entry.name.toLowerCase() === name.toLowerCase()))
      throw new Error('名称已存在，请换一个名称。');
  }
  return { name, url, ...(seeds ? { seeds } : {}) };
}

export function editDohService(
  name: string,
  address: string,
  seeds: string,
  others: readonly DohService[],
  original?: string
) {
  if (address.trim() !== original && /[@\p{Cc}]/u.test(address.trim()))
    throw new Error('请填写有效的 HTTPS 地址，不含账号、查询参数或片段。');
  const url = normalizeDohUrl(address);
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (url !== original) {
    const literal = host.includes(':') || /^[\d.]+$/.test(host);
    if (
      literal
        ? !publicAddress(host)
        : host === 'localhost' ||
          host.endsWith('.localhost') ||
          host.length > 253 ||
          !host.split('.').every((part) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(part))
    ) {
      throw new Error('请使用公网域名或公网 IP。');
    }
  }
  return normalizedService(
    { name: name.trim() || host, url, seeds: seedList(seeds) },
    others.filter((entry) => entry.url !== original)
  );
}

export function customDohServices({ dohUrl, echUrl, dohServices: entries }: DohSettings): DohService[] {
  const dohServices = [...(entries ?? [])];
  // A legacy custom endpoint has no separate address-book record. Only show its host.
  for (const url of [dohUrl, echUrl]) {
    if (url && !dohPresets.some((s) => s.url === url) && !dohServices.some((s) => s.url === url)) {
      const host = new URL(url).host;
      let name = host.length <= 40 ? host : '自定义服务';
      for (let i = 2; [...dohPresets, ...dohServices].some((s) => s.name.toLowerCase() === name.toLowerCase()); i++)
        name = '自定义服务 ' + i;
      dohServices.push({ name, url });
    }
  }
  return dohServices;
}

export function normalizeDohSettings(input: DohSettings): DohSettings {
  if (input.forceDoh !== undefined && (typeof input.forceDoh !== 'boolean' || input.dohUrl === undefined))
    throw new Error('强制使用 DoH 的设置无效。');
  const entries: DohService[] = [];
  if (input.dohServices !== undefined) {
    if (!Array.isArray(input.dohServices)) throw new Error('服务列表无效。');
    for (const service of input.dohServices) entries.push(normalizedService(service, entries));
  }
  const presetSeeds: Record<string, string[]> = {};
  if (input.presetSeeds !== undefined) {
    if (!input.presetSeeds || typeof input.presetSeeds !== 'object' || Array.isArray(input.presetSeeds))
      throw new Error('预设引导 IP 无效。');
    for (const [url, values] of Object.entries(input.presetSeeds)) {
      if (!dohPresets.some((service) => service.url === url)) throw new Error('未知的预设服务。');
      const addresses = normalizeSeeds(values, new URL(url).hostname);
      if (addresses) presetSeeds[url] = addresses;
    }
  }
  return {
    ...(input.dohUrl !== undefined ? { dohUrl: normalizeDohUrl(input.dohUrl) } : {}),
    ...(input.echUrl !== undefined ? { echUrl: normalizeDohUrl(input.echUrl) } : {}),
    ...(entries.length ? { dohServices: entries } : {}),
    ...(Object.keys(presetSeeds).length ? { presetSeeds } : {}),
    ...(input.forceDoh ? { forceDoh: true } : {})
  };
}

function serviceSeeds({ dohServices, presetSeeds }: DohSettings, url: string) {
  return presetSeeds?.[url] ?? dohServices?.find((entry) => entry.url === url)?.seeds;
}

export type DohCandidate = { endpoint: string; seeds?: string[] };

export function dohCandidates(settings: DohSettings): DohCandidate[] {
  const services = [...dohPresets, ...customDohServices(settings)];
  const seen = new Set<string>();
  const candidates: DohCandidate[] = [];
  for (const service of services) {
    if (seen.has(service.url)) continue;
    seen.add(service.url);
    if ('manualOnly' in service && service.manualOnly) continue;
    const seeds = serviceSeeds(settings, service.url);
    candidates.push({ endpoint: service.url, ...(seeds ? { seeds } : {}) });
  }
  return candidates;
}

export function dohRoute(settings: DohSettings): DohRoute {
  const { dohUrl, echUrl } = settings;
  if (!dohUrl) throw new Error('请选择 DoH 服务。');
  const seeds = serviceSeeds(settings, dohUrl);
  const echSeeds = echUrl && serviceSeeds(settings, echUrl);
  return {
    protocol: 'doh',
    endpoint: dohUrl,
    ...(seeds ? { seeds } : {}),
    ...(echUrl ? { echEndpoint: echUrl } : {}),
    ...(echSeeds ? { echSeeds } : {})
  };
}

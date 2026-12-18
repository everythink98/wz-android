import { fromByteArray } from 'base64-js';
import { LRUCache } from 'lru-cache';
import { decodeLooseBase64, decodeResponseUtf8, decodeStandardBase64 } from '@/platform/network/responseBytes';
import { hasNoStoreDirective, isSvgContentType, positiveHeaderNumber } from './imageResponseHeaders';
import type { ImageURISource } from 'react-native';
import { normalizeImagePreviewUrl } from './imageRequestSource';
import { fetchWithTimeout, RequestTimeoutError, withAbortableTimeout, type Fetcher } from '@/platform/network/request';
import { fetchBoundedSvgDocument, renderSvgPoster, type SvgPosterRenderResult } from './svgPosterRenderer';
import { MAX_SVG_DOCUMENT_BYTES, SVG_POSTER_TIMEOUT_MS } from './svgPosterRendererResult';
import { isImageDiagnosticHeader } from './imageLoadDiagnostics';
import { SharedSvgRequest } from './sharedSvgRequest';

const COMPATIBLE_SVG_ARTIFACT_CACHE_LIMIT = 32;
const COMPATIBLE_SVG_MAX_WORK_ITEMS = 32;
const COMPATIBLE_SVG_WORK_CONCURRENCY = 2;
const COMPATIBLE_SVG_TIMEOUT_MS = 10_000;

const compatibleSvgArtifactCache = new LRUCache<string, CompatibleSvgArtifact>({
  max: COMPATIBLE_SVG_ARTIFACT_CACHE_LIMIT
});
const compatibleSvgArtifactRequests = new Map<string, SharedSvgRequest<CompatibleSvgArtifact | null>>();
const compatibleSvgPosterRefreshes = new Map<CompatibleSvgArtifact, SharedSvgRequest<CompatibleSvgArtifact>>();
const compatibleSvgWorkQueue: (() => Promise<void>)[] = [];
let activeCompatibleSvgWorkItems = 0;
let nextPosterRevision = 1;

export type CompatibleSvgArtifact = Readonly<{
  animated: boolean;
  noStore?: boolean;
  dimensions: Readonly<{ height: number; width: number }>;
  documentDataUri: string;
  posterRevision: number;
  posterSource: ImageURISource;
  requestIdentity: string;
}>;

type CompatibleSvgArtifactWithoutPoster = Omit<CompatibleSvgArtifact, 'posterRevision' | 'posterSource'>;

type CompatibleSvgArtifactOptions = Readonly<{
  fetcher?: Fetcher;
  renderPoster?: typeof renderSvgPoster;
  signal?: AbortSignal;
  onTimeout?: () => void;
}>;

export function compatibleImageRequestIdentity(source: ImageURISource) {
  const { uri, cacheKey, headers } = source as ImageURISource & { cacheKey?: unknown };
  let identity = `${normalizeImagePreviewUrl(uri || '')}\u0000${typeof cacheKey === 'string' ? cacheKey : ''}`;
  if (!headers) return identity;
  const ordered: [string, string][] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (!isImageDiagnosticHeader(name)) ordered.push([name.toLowerCase(), String(value)]);
  }
  ordered.sort(([left], [right]) => left.localeCompare(right));
  for (const [name, value] of ordered) identity += `\u0000${name}:${value}`;
  return identity;
}

export function cachedCompatibleSvgArtifact(source: ImageURISource) {
  return cachedCompatibleSvgArtifactForIdentity(compatibleImageRequestIdentity(source));
}

export function cachedCompatibleSvgArtifactForIdentity(identity: string) {
  return compatibleSvgArtifactCache.peek(identity) ?? null;
}

export function promoteCachedCompatibleSvgArtifact(identity: string) {
  return compatibleSvgArtifactCache.get(identity) ?? null;
}

export function recoverCompatibleSvgArtifact(
  source: ImageURISource,
  options: CompatibleSvgArtifactOptions = {}
): Promise<CompatibleSvgArtifact | null> {
  if (options.signal?.aborted) return Promise.resolve(null);
  const requestIdentity = compatibleImageRequestIdentity(source);
  const cached = promoteCachedCompatibleSvgArtifact(requestIdentity);
  if (cached) return Promise.resolve(cached);
  return runCompatibleSvgRequest(
    compatibleSvgArtifactRequests,
    requestIdentity,
    options,
    () => null,
    (deadlineAt, signal) => loadCompatibleSvgArtifact(source, requestIdentity, options, deadlineAt, signal),
    (artifact) => {
      if (artifact) rememberCompatibleSvgArtifact(requestIdentity, artifact);
      return artifact;
    }
  );
}

export function refreshCompatibleSvgPoster(
  artifact: CompatibleSvgArtifact,
  options: Omit<CompatibleSvgArtifactOptions, 'fetcher'> = {}
): Promise<CompatibleSvgArtifact> {
  if (options.signal?.aborted) return Promise.reject(new Error('SVG 海报重建已取消'));
  return runCompatibleSvgRequest(
    compatibleSvgPosterRefreshes,
    artifact,
    options,
    () => {
      throw new Error('SVG 海报重建已取消');
    },
    async (deadlineAt, signal) => {
      if (signal.aborted) return null;
      const svgBase64 = svgBase64FromDocumentDataUri(artifact.documentDataUri);
      const remainingMs = remainingCompatibleSvgTime(deadlineAt);
      if (remainingMs <= 0) throw new RequestTimeoutError();
      const poster = await (options.renderPoster || renderSvgPoster)(
        svgBase64,
        artifact.noStore ? null : stableSvgPosterKey(artifact.requestIdentity),
        remainingMs,
        signal
      );
      return signal.aborted ? null : artifactWithPoster(artifact, poster);
    },
    (refreshed) => {
      if (!refreshed) throw new Error('SVG 海报重建超时');
      if (compatibleSvgArtifactCache.peek(artifact.requestIdentity) === artifact) {
        rememberCompatibleSvgArtifact(artifact.requestIdentity, refreshed);
      }
      return refreshed;
    }
  );
}

function runCompatibleSvgRequest<Key, T>(
  requests: Map<Key, SharedSvgRequest<T>>,
  key: Key,
  { signal, onTimeout }: Pick<CompatibleSvgArtifactOptions, 'signal' | 'onTimeout'>,
  canceledValue: () => NoInfer<T>,
  run: (deadlineAt: number, signal: AbortSignal) => Promise<CompatibleSvgArtifact | null>,
  onResult: (result: CompatibleSvgArtifact | null) => T
) {
  const pending = requests.get(key);
  if (pending) return pending.subscribe(signal, onTimeout);
  if (activeCompatibleSvgWorkItems + compatibleSvgWorkQueue.length >= COMPATIBLE_SVG_MAX_WORK_ITEMS) {
    return Promise.reject(new Error('SVG 兼容队列已满'));
  }
  const controller = new AbortController();
  const deadlineAt = Date.now() + SVG_POSTER_TIMEOUT_MS;
  const remove = () => {
    if (requests.get(key) === request) requests.delete(key);
  };
  const request = new SharedSvgRequest<T>(() => {
    remove();
    controller.abort();
    const queuedIndex = compatibleSvgWorkQueue.indexOf(start);
    if (queuedIndex >= 0) compatibleSvgWorkQueue.splice(queuedIndex, 1);
  }, canceledValue);
  const start = () =>
    request.run(async () => {
      try {
        const timeoutMs = remainingCompatibleSvgTime(deadlineAt);
        if (timeoutMs <= 0) throw new RequestTimeoutError();
        const result = await withAbortableTimeout((workSignal) => run(deadlineAt, workSignal), {
          signal: controller.signal,
          timeoutMs
        });
        return controller.signal.aborted ? canceledValue() : onResult(result);
      } finally {
        remove();
      }
    });
  requests.set(key, request);
  compatibleSvgWorkQueue.push(start);
  const subscription = request.subscribe(signal, onTimeout);
  drainCompatibleSvgWorkQueue();
  return subscription;
}

async function loadCompatibleSvgArtifact(
  source: ImageURISource,
  requestIdentity: string,
  options: CompatibleSvgArtifactOptions,
  deadlineAt: number,
  signal: AbortSignal
): Promise<CompatibleSvgArtifact | null> {
  const uri = normalizeImagePreviewUrl(source.uri || '');
  if (!/^https?:\/\//i.test(uri)) {
    return null;
  }
  const headers = {
    ...(source.headers || {}),
    Accept: 'image/svg+xml,image/*,*/*;q=0.8'
  };
  const fetchTimeoutMs = Math.min(COMPATIBLE_SVG_TIMEOUT_MS, remainingCompatibleSvgTime(deadlineAt));
  if (fetchTimeoutMs <= 0) throw new RequestTimeoutError();
  const nativeDocument = options.fetcher
    ? undefined
    : await fetchBoundedSvgDocument(uri, headers, fetchTimeoutMs, signal);
  if (signal.aborted) {
    return null;
  }
  const encoded = nativeDocument?.base64;
  const standard = encoded && decodeStandardBase64(encoded);
  const document =
    nativeDocument === undefined
      ? await fetchCompatibleSvgBytes(uri, headers, options.fetcher || fetch, fetchTimeoutMs, signal)
      : nativeDocument && {
          bytes: standard || decodeLooseBase64(nativeDocument.base64),
          noStore: nativeDocument.noStore === true
        };
  const bytes = document?.bytes;
  if (signal.aborted || !bytes || bytes.length > MAX_SVG_DOCUMENT_BYTES) {
    return null;
  }
  // A padded final group may contain non-zero unused bits. Preserve canonical output for loose input.
  const tail = bytes.length % 3;
  const svgBase64 =
    standard && (!tail || encoded.endsWith(fromByteArray(bytes.subarray(-tail)))) ? encoded : fromByteArray(bytes);
  const remainingMs = remainingCompatibleSvgTime(deadlineAt);
  if (remainingMs <= 0) throw new RequestTimeoutError();
  const poster = await (options.renderPoster || renderSvgPoster)(
    svgBase64,
    document.noStore ? null : stableSvgPosterKey(requestIdentity),
    remainingMs,
    signal
  );
  if (signal.aborted) return null;
  return artifactWithPoster(
    {
      animated: isAnimatedSvg(decodeResponseUtf8(bytes)),
      noStore: document.noStore,
      dimensions: { height: poster.documentHeight, width: poster.documentWidth },
      documentDataUri: `data:image/svg+xml;base64,${svgBase64}`,
      requestIdentity
    },
    poster
  );
}

async function fetchCompatibleSvgBytes(
  uri: string,
  headers: Record<string, string>,
  fetcher: Fetcher,
  timeoutMs: number,
  signal: AbortSignal
) {
  const response = await fetchWithTimeout(
    uri,
    { headers: Object.fromEntries(Object.entries(headers).filter(([name]) => !isImageDiagnosticHeader(name))) },
    {
      fetcher,
      signal,
      timeoutMs
    }
  );
  if (!response.ok || !isSvgContentType(response.headers.get('content-type'))) {
    return null;
  }
  const contentLength = positiveHeaderNumber(response.headers.get('content-length'));
  if (contentLength > MAX_SVG_DOCUMENT_BYTES) {
    return null;
  }
  return {
    bytes: await boundedResponseBytes(response),
    noStore: hasNoStoreDirective(response.headers)
  };
}

function artifactWithPoster(
  artifact: CompatibleSvgArtifactWithoutPoster | CompatibleSvgArtifact,
  poster: SvgPosterRenderResult
): CompatibleSvgArtifact {
  const posterRevision = nextPosterRevision;
  nextPosterRevision += 1;
  return {
    ...artifact,
    dimensions: { height: poster.documentHeight, width: poster.documentWidth },
    posterRevision,
    posterSource: {
      cacheKey: `wz-svg-poster:${artifact.noStore ? 'transient' : poster.uri}:${posterRevision}`,
      height: poster.height,
      uri: poster.uri,
      width: poster.width
    } as ImageURISource
  };
}

function drainCompatibleSvgWorkQueue() {
  while (activeCompatibleSvgWorkItems < COMPATIBLE_SVG_WORK_CONCURRENCY && compatibleSvgWorkQueue.length > 0) {
    const start = compatibleSvgWorkQueue.shift();
    if (!start) return;
    activeCompatibleSvgWorkItems += 1;
    // Notify every subscriber first. A timeout may withdraw the rest of its preview from this queue.
    void start().finally(() => {
      activeCompatibleSvgWorkItems -= 1;
      drainCompatibleSvgWorkQueue();
    });
  }
}

function remainingCompatibleSvgTime(deadlineAt: number) {
  return Math.max(0, deadlineAt - Date.now());
}

async function boundedResponseBytes(response: Response) {
  const blob = await response.blob();
  try {
    if (blob.size > MAX_SVG_DOCUMENT_BYTES) {
      return null;
    }
    return new Uint8Array(await readBlobArrayBuffer(blob));
  } finally {
    (blob as Blob & { close?: () => void }).close?.();
  }
}

function readBlobArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  const directReader = (blob as Blob & { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer;
  if (typeof directReader === 'function') {
    return directReader.call(blob);
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(reader.result);
      } else {
        reject(new Error('SVG 响应读取失败'));
      }
    };
    reader.onerror = () => reject(reader.error || new Error('SVG 响应读取失败'));
    reader.onabort = () => reject(new Error('SVG 响应读取已取消'));
    reader.readAsArrayBuffer(blob);
  });
}

function svgBase64FromDocumentDataUri(value: string) {
  const prefix = 'data:image/svg+xml;base64,';
  const encoded = value.startsWith(prefix) ? value.slice(prefix.length) : '';
  if (!encoded || !/^[a-z0-9+/]+={0,2}$/i.test(encoded)) {
    throw new Error('SVG artifact 内容无效');
  }
  return encoded;
}

function rememberCompatibleSvgArtifact(identity: string, artifact: CompatibleSvgArtifact) {
  if (artifact.noStore) compatibleSvgArtifactCache.delete(identity);
  else compatibleSvgArtifactCache.set(identity, artifact);
}

// Keep an unterminated tail intact without rescanning it from every opener.
function isAnimatedSvg(svg: string) {
  const strip = (token: string, end: string) => (end ? '' : token);
  const animationSource = svg.replace(/<!--[\s\S]*?(-->|$)/g, strip).replace(/\/\*[\s\S]*?(\*\/|$)/g, strip);
  if (/<(?:[A-Za-z_][\w.-]*:)?(?:animate(?:color|motion|transform)?|discard|set)(?=[\s/>])/i.test(animationSource)) {
    return true;
  }
  const cssAnimation = /(?:^|[;{"'])[^\S\r\n\u2028\u2029]*(?:-\w+-)?(animation(?:-name)?)\s*:\s*([^;}"']*)/gim;
  for (const declaration of animationSource.matchAll(cssAnimation)) {
    const property = declaration[1].toLowerCase();
    const value = declaration[2].replace(/!important\s*$/i, '').trim();
    if (property.endsWith('-name')) {
      if (value.split(',').some((name) => !CSS_ANIMATION_NAME_RESET_TOKENS.has(name.trim().toLowerCase()))) {
        return true;
      }
      continue;
    }
    const withoutTimingFunctions = value.replace(
      /\b(?:cubic-bezier|linear|scroll|steps|view)\([^)]*(\)|$)/gi,
      (token, end) => (end ? ' ' : token)
    );
    const withoutNumbers = withoutTimingFunctions.replace(
      /(^|[\s,(])[-+]?(?:\d*\.)?\d+(?:e[-+]?\d+)?(?:ms|s)?(?=$|[\s,)])/gi,
      '$1'
    );
    const identifiers = withoutNumbers.match(/-?[A-Za-z_][\w-]*/g) || [];
    if (identifiers.some((identifier) => !CSS_ANIMATION_NON_NAME_TOKENS.has(identifier.toLowerCase()))) {
      return true;
    }
  }
  return false;
}

const CSS_ANIMATION_NAME_RESET_TOKENS = new Set(['inherit', 'initial', 'none', 'revert', 'revert-layer', 'unset']);

const CSS_ANIMATION_NON_NAME_TOKENS = new Set([
  'accumulate',
  'add',
  'alternate',
  'alternate-reverse',
  'auto',
  'backwards',
  'both',
  'ease',
  'ease-in',
  'ease-in-out',
  'ease-out',
  'forwards',
  'infinite',
  'inherit',
  'initial',
  'linear',
  'none',
  'normal',
  'paused',
  'replace',
  'reverse',
  'revert',
  'revert-layer',
  'running',
  'step-end',
  'step-start',
  'unset'
]);

export function stableImageRequestKey(value: string) {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca6b);
  }
  return `${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`;
}

function stableSvgPosterKey(value: string) {
  return `svg-${stableImageRequestKey(value)}`;
}

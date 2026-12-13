import { fromByteArray } from 'base64-js';
import { LRUCache } from 'lru-cache';
import { decodeLooseBase64, decodeResponseUtf8, decodeStandardBase64 } from '@/platform/network/responseBytes';
import { hasNoStoreDirective, isSvgContentType, positiveHeaderNumber } from './imageResponseHeaders';
import type { ImageURISource } from 'react-native';
import { normalizeImagePreviewUrl } from './imageRequestSource';
import { fetchWithTimeout, type Fetcher } from '@/platform/network/request';
import { fetchBoundedSvgDocument, renderSvgPoster, type SvgPosterRenderResult } from './svgPosterRenderer';
import { MAX_SVG_DOCUMENT_BYTES, SVG_POSTER_TIMEOUT_MS } from './svgPosterRendererResult';
import { isImageDiagnosticHeader } from './imageLoadDiagnostics';

const COMPATIBLE_SVG_ARTIFACT_CACHE_LIMIT = 32;
const COMPATIBLE_SVG_MAX_WORK_ITEMS = 32;
const COMPATIBLE_SVG_WORK_CONCURRENCY = 2;
const COMPATIBLE_SVG_TIMEOUT_MS = 10_000;

const compatibleSvgArtifactCache = new LRUCache<string, CompatibleSvgArtifact>({
  max: COMPATIBLE_SVG_ARTIFACT_CACHE_LIMIT
});
const compatibleSvgArtifactRequests = new Map<string, CompatibleSvgSharedRequest<CompatibleSvgArtifact | null>>();
const compatibleSvgPosterRefreshes = new Map<
  CompatibleSvgArtifact,
  CompatibleSvgSharedRequest<CompatibleSvgArtifact>
>();
const compatibleSvgWorkQueue: CompatibleSvgWorkItem[] = [];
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
  renderPoster?: (svgBase64: string, cacheKey: string | null, timeoutMs: number) => Promise<SvgPosterRenderResult>;
  signal?: AbortSignal;
}>;

type CompatibleSvgConsumer<T> = {
  abortListener?: () => void;
  reject: (error: unknown) => void;
  resolve: (value: T) => void;
  signal?: AbortSignal;
};

type CompatibleSvgSharedRequest<T> = {
  consumers: Set<CompatibleSvgConsumer<T>>;
  onEmpty: () => void;
  settled: boolean;
};

type CompatibleSvgSettlement<T> = { error: unknown } | { value: T };

type CompatibleSvgScheduledWork = Readonly<{
  cancel: () => void;
  promise: Promise<CompatibleSvgArtifact | null>;
}>;

type CompatibleSvgWorkItem = {
  abortController: AbortController;
  deadlineAt: number;
  reject: (error: unknown) => void;
  resolve: (artifact: CompatibleSvgArtifact | null) => void;
  run: (deadlineAt: number, signal: AbortSignal) => Promise<CompatibleSvgArtifact | null>;
};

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
  if (options.signal?.aborted) {
    return Promise.resolve(null);
  }
  const requestIdentity = compatibleImageRequestIdentity(source);
  const cached = promoteCachedCompatibleSvgArtifact(requestIdentity);
  if (cached) {
    return Promise.resolve(cached);
  }
  const { subscription, request, promise, remove } = startCompatibleSvgRequest(
    compatibleSvgArtifactRequests,
    requestIdentity,
    options.signal,
    () => null,
    (deadlineAt, signal) => loadCompatibleSvgArtifact(source, requestIdentity, options, deadlineAt, signal)
  );
  if (!request) return subscription;
  void promise
    .then(
      (artifact) => {
        if (artifact && request.consumers.size > 0 && compatibleSvgArtifactRequests.get(requestIdentity) === request) {
          rememberCompatibleSvgArtifact(requestIdentity, artifact);
        }
        settleCompatibleSvgRequest(request, { value: artifact });
      },
      (error: unknown) => settleCompatibleSvgRequest(request, { error })
    )
    .finally(remove);
  return subscription;
}

export function refreshCompatibleSvgPoster(
  artifact: CompatibleSvgArtifact,
  options: Pick<CompatibleSvgArtifactOptions, 'renderPoster' | 'signal'> = {}
): Promise<CompatibleSvgArtifact> {
  if (options.signal?.aborted) {
    return Promise.reject(new Error('SVG 海报重建已取消'));
  }
  const { subscription, request, promise, remove } = startCompatibleSvgRequest(
    compatibleSvgPosterRefreshes,
    artifact,
    options.signal,
    () => {
      throw new Error('SVG 海报重建已取消');
    },
    async (deadlineAt, signal) => {
      if (signal.aborted) return null;
      const svgBase64 = svgBase64FromDocumentDataUri(artifact.documentDataUri);
      const remainingMs = remainingCompatibleSvgTime(deadlineAt);
      if (remainingMs <= 0) return null;
      const poster = await (options.renderPoster || renderSvgPoster)(
        svgBase64,
        artifact.noStore ? null : stableSvgPosterKey(artifact.requestIdentity),
        remainingMs
      );
      return artifactWithPoster(artifact, poster);
    }
  );
  if (!request) return subscription;
  void promise
    .then((refreshed) => {
      if (!refreshed) {
        throw new Error('SVG 海报重建超时');
      }
      if (request.consumers.size > 0 && compatibleSvgArtifactCache.peek(artifact.requestIdentity) === artifact) {
        rememberCompatibleSvgArtifact(artifact.requestIdentity, refreshed);
      }
      return refreshed;
    })
    .then(
      (refreshed) => settleCompatibleSvgRequest(request, { value: refreshed }),
      (error: unknown) => settleCompatibleSvgRequest(request, { error })
    )
    .finally(remove);
  return subscription;
}

function startCompatibleSvgRequest<Key, T>(
  requests: Map<Key, CompatibleSvgSharedRequest<T>>,
  key: Key,
  signal: AbortSignal | undefined,
  canceledValue: () => NoInfer<T>,
  run: CompatibleSvgWorkItem['run']
) {
  const pending = requests.get(key);
  if (pending && !pending.settled) {
    return { subscription: subscribeCompatibleSvgRequest(pending, signal, canceledValue) };
  }
  const remove = () => {
    if (requests.get(key) === request) requests.delete(key);
  };
  // The last consumer can leave synchronously during subscription or while the work starts.
  let cancelWork: (() => void) | undefined;
  const request: CompatibleSvgSharedRequest<T> = {
    consumers: new Set(),
    settled: false,
    onEmpty: () => {
      remove();
      cancelWork?.();
    }
  };
  const subscription = subscribeCompatibleSvgRequest(request, signal, canceledValue);
  requests.set(key, request);
  const work = scheduleCompatibleSvgWork(run);
  cancelWork = work.cancel;
  if (!request.consumers.size) request.onEmpty();
  return { subscription, request, promise: work.promise, remove };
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
  if (fetchTimeoutMs <= 0) {
    return null;
  }
  const nativeDocument = options.fetcher ? undefined : await fetchBoundedSvgDocument(uri, headers, fetchTimeoutMs);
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
  if (signal.aborted || remainingMs <= 0) {
    return null;
  }
  const poster = await (options.renderPoster || renderSvgPoster)(
    svgBase64,
    document.noStore ? null : stableSvgPosterKey(requestIdentity),
    remainingMs
  );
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

function subscribeCompatibleSvgRequest<T>(
  request: CompatibleSvgSharedRequest<T>,
  signal: AbortSignal | undefined,
  canceledValue: () => T
): Promise<T> {
  if (signal?.aborted) {
    try {
      return Promise.resolve(canceledValue());
    } catch (error) {
      return Promise.reject(error);
    }
  }
  return new Promise<T>((resolve, reject) => {
    const consumer: CompatibleSvgConsumer<T> = { reject, resolve, signal };
    const abortListener = () => {
      if (!request.consumers.delete(consumer)) return;
      signal?.removeEventListener('abort', abortListener);
      try {
        resolve(canceledValue());
      } catch (error) {
        reject(error);
      }
      if (request.consumers.size === 0) {
        request.onEmpty();
      }
    };
    consumer.abortListener = abortListener;
    request.consumers.add(consumer);
    signal?.addEventListener('abort', abortListener, { once: true });
    if (signal?.aborted) {
      abortListener();
    }
  });
}

function settleCompatibleSvgRequest<T>(request: CompatibleSvgSharedRequest<T>, settlement: CompatibleSvgSettlement<T>) {
  if (request.settled) return;
  request.settled = true;
  for (const consumer of request.consumers) {
    if (consumer.abortListener) {
      consumer.signal?.removeEventListener('abort', consumer.abortListener);
    }
    if ('error' in settlement) {
      consumer.reject(settlement.error);
    } else {
      consumer.resolve(settlement.value);
    }
  }
  request.consumers.clear();
}

function scheduleCompatibleSvgWork(run: CompatibleSvgWorkItem['run']): CompatibleSvgScheduledWork {
  if (activeCompatibleSvgWorkItems + compatibleSvgWorkQueue.length >= COMPATIBLE_SVG_MAX_WORK_ITEMS) {
    return {
      cancel: () => undefined,
      promise: Promise.reject(new Error('SVG 兼容队列已满'))
    };
  }
  let item!: CompatibleSvgWorkItem;
  const promise = new Promise<CompatibleSvgArtifact | null>((resolve, reject) => {
    item = {
      abortController: new AbortController(),
      deadlineAt: Date.now() + SVG_POSTER_TIMEOUT_MS,
      reject,
      resolve,
      run
    };
    compatibleSvgWorkQueue.push(item);
    drainCompatibleSvgWorkQueue();
  });
  return {
    cancel: () => {
      item.abortController.abort();
      const queuedIndex = compatibleSvgWorkQueue.indexOf(item);
      if (queuedIndex < 0) return;
      compatibleSvgWorkQueue.splice(queuedIndex, 1);
      item.resolve(null);
    },
    promise
  };
}

function drainCompatibleSvgWorkQueue() {
  while (activeCompatibleSvgWorkItems < COMPATIBLE_SVG_WORK_CONCURRENCY && compatibleSvgWorkQueue.length > 0) {
    const item = compatibleSvgWorkQueue.shift();
    if (!item) {
      return;
    }
    if (item.abortController.signal.aborted) {
      item.resolve(null);
      continue;
    }
    if (remainingCompatibleSvgTime(item.deadlineAt) <= 0) {
      item.resolve(null);
      continue;
    }
    activeCompatibleSvgWorkItems += 1;
    void item
      .run(item.deadlineAt, item.abortController.signal)
      .then(item.resolve, item.reject)
      .finally(() => {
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

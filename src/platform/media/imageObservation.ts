import { diagnosticRef } from '@/platform/diagnostics/diagnosticPolicy';

type Holder = 'body' | 'preview' | 'preview-underlay' | 'glide' | 'fresco';
type Transition =
  | 'registered'
  | 'admitted'
  | 'detached'
  | 'displayed'
  | 'failed'
  | 'released'
  | 'visible'
  | 'prefetch'
  | 'outside'
  | 'mounted'
  | 'loaded'
  | 'request'
  | 'timeout';
type Details = {
  attempt?: number;
  traceId?: string;
  appSessionId?: string;
  cache?: 'memory' | 'disk' | 'none';
  kind?:
    | 'base'
    | 'inline'
    | 'sticker'
    | 'stickerAnimation'
    | 'stickerWithoutPreview'
    | 'nativeSticker'
    | 'poster'
    | 'original';
};
type Event = Details & { time: number; sequence: number; holder: Holder; owner: number; transition: Transition };
const limit = 256;

function capture(mediaRef: string | 'next') {
  return { mediaRef, events: [] as Event[], owners: new WeakMap<object, number>(), ownerCount: 0, sequence: 0 };
}
let current: ReturnType<typeof capture> | undefined;

export function observingImage() {
  return current !== undefined;
}

// Never retain a component, request, header or URI. No allocation in the coordinator while tracing is off.
export function observeImage(
  owner: object,
  identity: string,
  holder: Holder,
  transition: Transition,
  details?: Details
) {
  const active = current;
  if (!active) return;
  const ref =
    /^media-[1-9]\d*$/.test(identity) && details?.traceId
      ? identity
      : diagnosticRef('media', identity.split('\0', 1)[0].split('#', 1)[0]);
  if (active.mediaRef === 'next') active.mediaRef = ref;
  if (ref !== active.mediaRef) return;
  let id = active.owners.get(owner);
  if (id === undefined) active.owners.set(owner, (id = ++active.ownerCount));
  if (active.events.length === limit) active.events.shift();
  active.events.push({ sequence: ++active.sequence, time: Date.now(), holder, owner: id, transition, ...details });
}

export function beginImageObservation(mediaRef: string | 'next' = 'next') {
  if (mediaRef !== 'next' && !/^media-[1-9]\d{0,9}$/.test(mediaRef)) throw new Error('只接受当前进程的图片诊断编号');
  const active = capture(mediaRef);
  current = active;
  function snapshot() {
    return {
      mediaRef: active.mediaRef,
      dropped: active.sequence - active.events.length,
      events: active.events.map((event) => ({ ...event }))
    };
  }
  return {
    snapshot,
    stop() {
      if (current === active) current = undefined;
      return snapshot();
    },
    async inspect() {
      const data = snapshot();
      const requests = new Set(
        data.events
          .filter((event) => event.traceId && event.appSessionId)
          .map((event) => [event.appSessionId, event.traceId].join('/'))
      );
      const native = await import('@/platform/diagnostics/nativeReadNetworkDiagnostics')
        .then((module) => module.readNativeReadNetworkDiagnosticEvents())
        .catch(() => undefined);
      const transfers = native
        ?.filter(
          (event) =>
            event.mediaRef === data.mediaRef &&
            requests.has([event.appSessionId, event.traceId].join('/')) &&
            event.nativePhase === 'response-body-end' &&
            Number(event.byteCount) > 0
        )
        .map(({ time, traceId, byteCount }) => ({ time, traceId, byteCount }));
      return {
        ...data,
        network: transfers === undefined ? 'unavailable' : transfers.length ? 'body-observed' : 'unconfirmed',
        transfers
      };
    }
  };
}

// A debugger may start one bounded observation without a custom instrumentation build.
if (typeof __DEV__ !== 'undefined' && __DEV__) {
  const runtime = globalThis as typeof globalThis & { observeWzImage?: typeof beginImageObservation };
  runtime.observeWzImage = beginImageObservation;
}

type Listener = (event: unknown) => void;

class FakeEventTarget {
  private readonly listeners = new Map<string, Set<Listener>>();

  addEventListener(type: string, listener: Listener | null) {
    if (!listener) return;
    let bucket = this.listeners.get(type);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(type, bucket);
    }
    bucket.add(listener);
  }

  removeEventListener(type: string, listener: Listener | null) {
    if (!listener) return;
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event: unknown = { type }) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }

  listenerCount(type?: string) {
    if (type) return this.listeners.get(type)?.size ?? 0;
    let total = 0;
    for (const bucket of this.listeners.values()) total += bucket.size;
    return total;
  }
}

export class FakeUploadXhr extends FakeEventTarget {
  readonly upload = new FakeEventTarget();
  readyState = 0;
  status = 0;
  statusText = '';
  timeout = -1;
  responseType = '';
  responseText = '';
  response: unknown = '';
  withCredentials = true;

  method = '';
  url = '';
  asyncFlag: boolean | undefined;
  sendCount = 0;
  sentBody: unknown = undefined;
  incrementalEventsAtSend = false;
  abortCount = 0;
  readonly requestHeaders: Record<string, string> = {};
  rawResponseHeaders: string | null = '';
  responseUrlReadStates: number[] = [];
  private _responseURL: string | undefined = undefined;
  throwOnSend: Error | null = null;
  private _incrementalEvents = false;

  get responseURL(): string | undefined {
    this.responseUrlReadStates.push(this.readyState);
    return this._responseURL;
  }

  override addEventListener(type: string, listener: Listener | null) {
    if (type === 'readystatechange' || type === 'progress') {
      this._incrementalEvents = true;
    }
    super.addEventListener(type, listener);
  }

  open(method: string, url: string, async?: boolean) {
    this.method = method;
    this.url = url;
    this.asyncFlag = async;
    this.readyState = 1;
    this.dispatch('readystatechange');
  }

  setRequestHeader(name: string, value: string) {
    const key = name.toLowerCase();
    const existing = this.requestHeaders[key];
    this.requestHeaders[key] = existing !== undefined ? `${existing}, ${value}` : value;
  }

  getAllResponseHeaders() {
    return this.rawResponseHeaders;
  }

  send(body?: unknown) {
    this.sendCount += 1;
    this.sentBody = body;
    this.incrementalEventsAtSend = this._incrementalEvents;
    if (this.throwOnSend) {
      throw this.throwOnSend;
    }
  }

  // Simulates RN 0.88.1 XMLHttpRequest.abort() synchronously emitting readystatechange(DONE) and 'abort'.
  abort() {
    this.abortCount += 1;
    if (this.sendCount && this.readyState !== 4) this.finish('abort');
  }

  // Simulates RN 0.88.1 __didUploadProgress (always hardcodes lengthComputable=true, never emits upload.onload).
  emitUploadProgress(loaded: number, total: number) {
    this.upload.dispatch('progress', {
      type: 'progress',
      lengthComputable: true,
      loaded,
      total
    });
  }

  // Simulates RN 0.88.1 __didReceiveResponse: fires HEADERS_RECEIVED BEFORE setting responseURL.
  emitReceiveResponse(status: number, rawHeaders: string | null, responseURL?: string, statusText = '') {
    this.status = status;
    this.statusText = statusText;
    this.rawResponseHeaders = rawHeaders;
    this.readyState = 2;
    this.dispatch('readystatechange');
    this._responseURL = responseURL;
  }

  emitLoadingChunk(chunk: string) {
    this.responseText += chunk;
    this.response = this.responseText;
    this.readyState = 3;
    this.dispatch('readystatechange');
  }

  completeWith(status: number, body: string, url: string) {
    this.emitReceiveResponse(status, 'content-type: application/json\r\n', url);
    this.responseText = body;
    this.response = body;
    this.finish('load');
  }

  finish(event: 'load' | 'timeout' | 'abort') {
    this.readyState = 4;
    this.dispatch('readystatechange');
    this.dispatch(event);
    this.dispatch('loadend');
  }

  asXhr(): XMLHttpRequest {
    return this as unknown as XMLHttpRequest;
  }
}

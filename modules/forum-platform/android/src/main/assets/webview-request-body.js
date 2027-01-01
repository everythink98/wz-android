// The embedder supplies the window's upload policy in a private scope at document start.
// A message transfers bytes only. Chromium must separately dispatch the request.
(() => {
  const bridge = window.WzRequestBody;
  if (window !== top || !bridge || typeof crypto.randomUUID !== 'function') return;
  const limit = 65536;
  const marker = 'X-WZ-Body';
  const pending = new Map();
  const writes = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  const nativeFetch = window.fetch;
  const xhr = XMLHttpRequest.prototype;
  const { open, send, abort, setRequestHeader } = xhr;
  const requests = new WeakMap();
  const utf8 = new TextEncoder();

  bridge.onmessage = ({ data }) => {
    const id = data.startsWith('!') ? data.slice(1) : data;
    pending.get(id)?.(data === id);
  };
  function discard(id) {
    pending.get(id)?.(false);
    try { bridge.postMessage(id); } catch {}
  }
  function target(method, input) {
    if (!writes.has(method)) return;
    const url = new URL(input, typeof document === 'undefined' ? location.href : document.baseURI);
    url.hash = '';
    if (allowedOrigins.includes(url.origin) && !url.username && !url.password) return url;
  }
  // A worker can forward the request without ever entering the window callback.
  // Only the window can redeem its marker. Decide before staging, including after XHR.open().
  function workerOwnsBody(url) {
    return allowWorkerUploads && url.origin === location.origin && !!window.navigator?.serviceWorker?.controller;
  }
  function packet({ id, method, url, kind }, bytes, offset, last) {
    const head = utf8.encode(JSON.stringify([id, method, url, kind, offset, last]));
    const data = new Uint8Array(4 + head.length + bytes.length);
    new DataView(data.buffer).setUint32(0, head.length);
    data.set(head, 4);
    data.set(bytes, 4 + head.length);
    return new Promise((resolve, reject) => {
      function finish(ok) {
        clearTimeout(timer);
        pending.delete(id);
        if (ok) resolve();
        else reject(new TypeError('WebView request body transfer failed'));
      }
      const timer = setTimeout(() => finish(false), 30000);
      pending.set(id, finish);
      try { bridge.postMessage(data.buffer); } catch { finish(false); }
    });
  }

  async function* chunks(reader) {
    if (!reader) return;
    let used = 0;
    let buffer = new Uint8Array(limit);
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        for (let i = 0; i < value.length;) {
          const take = Math.min(limit - used, value.length - i);
          buffer.set(value.subarray(i, i + take), used);
          used += take;
          i += take;
          if (used === limit) {
            yield buffer;
            buffer = new Uint8Array(limit);
            used = 0;
          }
        }
      }
      if (used) yield buffer.subarray(0, used);
    } finally {
      reader.releaseLock();
    }
  }

  // Stage the first part before dispatch. For larger bodies each further
  // acknowledgement is issued by the native writer as it drains the queue.
  async function transfer(request, url, kind, dispatch, observe) {
    const { method, signal } = request;
    signal.throwIfAborted();
    const id = crypto.randomUUID();
    const info = { id, method, url: url.href, kind };
    const reader = (kind === 'fetch' ? request.clone() : request).body?.getReader();
    const parts = chunks(reader);
    let canceled = false;
    const cancel = () => {
      if (canceled) return;
      canceled = true;
      // Interrupt the pending read before awaiting generator cleanup. Until
      // fetch takes the other stream branch, we own its cancellation too.
      reader?.cancel().catch(() => {});
      if (kind === 'fetch' && !request.body?.locked) request.body?.cancel().catch(() => {});
      discard(id);
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const first = (await parts.next()).value ?? new Uint8Array();
      const next = first.length === limit ? await parts.next() : {done:true};
      signal.throwIfAborted();
      const complete = next.done && observe?.(first);
      await packet(info, first, 0, next.done);
      signal.throwIfAborted();
      const result = dispatch(id);
      if (complete) result.then(response => complete(response.status)).catch(() => {});
      if (next.done) return await result;
      async function pump(part) {
        let offset = first.length;
        while (!part.done) {
          const bytes = part.value;
          part = await parts.next();
          if (canceled) return;
          await packet(info, bytes, offset, part.done);
          offset += bytes.length;
        }
      }
      return (await Promise.all([result, pump(next)]))[0];
    } catch (error) {
      cancel();
      signal.throwIfAborted();
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
      await parts.return();
    }
  }

  // Only report field presence on complete, bounded same-origin forms.
  function observeForm(request, url) {
    if (request.method !== 'POST' || url.origin !== location.origin) return;
    try {
      const observer = window.__WZ_FORM_POST_OBSERVER__;
      if (!observer) return;
      const type = request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
      if (type !== 'application/x-www-form-urlencoded' && type !== 'text/plain') return;
      const key = utf8.encode(observer.field + '=');
      const begin = observer.reserve();
      return bytes => {
        // Look at the start of each field without decoding or retaining its value.
        for (let i = 0; i + key.length <= bytes.length; i++) {
          if ((i === 0 || bytes[i-1] === 38) && key.every((b, j) => bytes[i+j] === b)) {
            try { return begin(); } catch { return; }
          }
        }
      };
    } catch { /* An optional observer cannot veto a browser request. */ }
  }

  // Worker-bound bodies stay in Chromium. Observe only a bounded copy in
  // parallel, so neither a stalled stream nor an observer can delay dispatch.
  async function observeWorkerForm(request, observe) {
    const reader = request.clone().body?.getReader();
    if (!reader) return;
    const bytes = new Uint8Array(limit);
    let used = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return observe(bytes.subarray(0, used));
        if (value.length > limit - used) {
          reader.cancel().catch(() => {});
          return;
        }
        bytes.set(value, used);
        used += value.length;
      }
    } finally {
      reader.releaseLock();
    }
  }

  window.fetch = async function(input, init) {
    const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
    const url = target(method, input instanceof Request ? input.url : input);
    const mode = init?.mode ?? input?.mode ?? 'cors';
    if (!url || init?.body?.getReader || mode === 'no-cors' || (url.origin !== location.origin && mode !== 'cors') ||
      (workerOwnsBody(url) && !window.__WZ_FORM_POST_OBSERVER__)) {
      return nativeFetch.apply(this, arguments);
    }
    const request = new Request(input, init);
    const observe = observeForm(request, url);
    if (workerOwnsBody(url)) {
      if (!observe) return nativeFetch.call(this, request);
      const observed = observeWorkerForm(request, observe);
      const response = nativeFetch.call(this, request);
      Promise.all([observed, response]).then(([complete, result]) => complete?.(result.status)).catch(() => {});
      return response;
    }
    return transfer(request, url, 'fetch', id => {
      request.headers.set(marker, id);
      return nativeFetch.call(this, request);
    }, observe);
  };
  window.fetch.__wzTransfersBodies = true;

  xhr.open = function(method, input, async) {
    requests.get(this)?.controller.abort();
    requests.delete(this);
    const result = open.apply(this, arguments);
    const verb = String(method).toUpperCase();
    const url = async !== false && target(verb, input);
    if (url) requests.set(this, { method: verb, url, typed: false, controller: new AbortController(), phase: 'opened' });
    return result;
  };
  xhr.setRequestHeader = function(name) {
    const result = setRequestHeader.apply(this, arguments);
    const state = requests.get(this);
    if (state && name.toLowerCase() === 'content-type') state.typed = true;
    return result;
  };
  function finishHandoff(xhr, state, event) {
    // The browser hasn't received send() yet, so its abort() cannot notify the page.
    // Mark this request terminal before handlers can abort again or open a new request.
    state.phase = 'ended';
    state.controller.abort();
    abort.call(xhr);
    xhr.dispatchEvent(new ProgressEvent(event));
    xhr.dispatchEvent(new ProgressEvent('loadend'));
  }
  xhr.abort = function() {
    const state = requests.get(this);
    if (state?.phase === 'staging') return finishHandoff(this, state, 'abort');
    if (state?.phase === 'sent') state.controller.abort();
    return abort.apply(this, arguments);
  };
  xhr.send = function(data) {
    const state = requests.get(this);
    if (!state) return send.apply(this, arguments);
    if (state.phase !== 'opened') throw new DOMException('Request already sent', 'InvalidStateError');
    if (workerOwnsBody(state.url)) {
      requests.delete(this);
      return send.apply(this, arguments);
    }
    if (data?.nodeType === 9) return send.apply(this, arguments);
    const request = new Request(state.url, {method: state.method, body: data, signal: state.controller.signal});
    state.phase = 'staging';
    transfer(request, state.url, 'xhr', id => {
      if (requests.get(this) !== state || state.phase !== 'staging') return;
      const type = request.headers.get('Content-Type');
      if (type && !state.typed) setRequestHeader.call(this, 'Content-Type', type);
      setRequestHeader.call(this, marker, id);
      // send() returns immediately. Keep the bridge attached until loadend,
      // including a reopen that aborts the old request without a loadend.
      return new Promise(resolve => {
        const cancel = () => state.controller.abort();
        const finish = () => {
          this.removeEventListener('timeout', cancel);
          this.removeEventListener('error', cancel);
          this.removeEventListener('loadend', finish);
          request.signal.removeEventListener('abort', finish);
          if (requests.get(this) === state) requests.delete(this);
          resolve();
        };
        this.addEventListener('timeout', cancel);
        this.addEventListener('error', cancel);
        this.addEventListener('loadend', finish);
        request.signal.addEventListener('abort', finish);
        state.phase = 'sent';
        try {
          send.call(this, data);
        } catch (error) {
          state.phase = 'staging';
          throw error;
        }
      });
    }).catch(() => {
      if (requests.get(this) !== state) return;
      if (state.phase === 'staging') finishHandoff(this, state, 'error');
      else if (state.phase === 'sent') this.abort();
    });
  };

  if (typeof HTMLFormElement === 'undefined') return;
  // Forms cannot set headers. Submit an empty same-window navigation with a
  // one-time reference. Neither fields nor the reference reach the wrong URL.
  const clean = location.href.replace(/[?&]__wz_form=[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?=#|$)/, '');
  if (clean !== location.href) history.replaceState(history.state, '', clean);
  if (!window.navigation) return;
  const {submit} = HTMLFormElement.prototype;
  const frameFor = (form, button) => button?.getAttribute('formtarget') ??
    form.getAttribute('target') ?? document.querySelector('base[target]')?.target;
  function ordinaryPost(form, button) {
    if (!(form instanceof HTMLFormElement) || !form.isConnected || button?.type === 'image') return false;
    const attr = name => button?.getAttribute('form' + name) ?? form.getAttribute(name);
    return attr('method')?.toLowerCase() === 'post' &&
      (attr('enctype') || 'application/x-www-form-urlencoded').toLowerCase() === 'application/x-www-form-urlencoded' &&
      (form.acceptCharset || 'utf-8').toLowerCase() === 'utf-8' &&
      !Array.from(form.elements).some(control =>
        control.matches('input[type=file],input[type=password],[autocomplete~="one-time-code" i]'));
  }

  // WebView can build NavigateEvent.formData a second time without the
  // submitter. Keep the browser's first entry list after submit dispatch.
  // Page reads during submit are unrelated. Holding the list by reference
  // preserves edits made by formdata listeners without firing them again.
  const submissions = new WeakMap();
  window.addEventListener('submit', event => {
    if (!event.isTrusted) return;
    if (event.submitter?.name) submissions.set(event.target, {submit: event});
    else submissions.delete(event.target);
  }, true);
  window.addEventListener('formdata', event => {
    const form = event.target;
    const entry = submissions.get(form);
    if (!entry || entry.data || !event.isTrusted || entry.submit.eventPhase !== Event.NONE) return;
    const button = entry.submit.submitter;
    if (entry.submit.defaultPrevented || !ordinaryPost(form, button) ||
      (frameFor(form, button) || '_self').toLowerCase() !== '_self') return submissions.delete(form);
    entry.data = event.formData;
  }, true);

  let pendingForm;
  const replaced = handoff => handoff.next?.defaultPrevented === false;
  window.navigation.addEventListener('navigate', async event => {
    if (!event.isTrusted) return;
    const source = event.sourceElement;
    const form = source instanceof HTMLFormElement ? source : source?.form;
    const button = source === form ? null : source;
    const entry = submissions.get(form);
    submissions.delete(form);
    if (event.defaultPrevented || event.destination.sameDocument || event.downloadRequest != null) return;
    const frame = form instanceof HTMLFormElement && frameFor(form, button);
    // A browser-handled navigation can replace an outstanding handoff too.
    // Read defaultPrevented at acknowledgement, after later page listeners have run.
    const sameWindow = !frame || /^_(self|top|parent)$/i.test(frame) || frame === window.name;
    if (sameWindow && pendingForm && !replaced(pendingForm)) pendingForm.next = event;
    if (frame && frame.toLowerCase() !== '_self') return;
    if (!event.canIntercept || !event.cancelable || !event.formData) return;
    if (!ordinaryPost(form, button)) return;
    const url = target('POST', event.destination.url);
    if (!url || url.origin !== location.origin || url.searchParams.has('__wz_form') || workerOwnsBody(url)) return;
    const submitted = entry && entry.submit.submitter === button ? entry.data : null;
    // Never guess a button's position or add back a field removed by the page.
    if (button?.name && !submitted) return;
    const fields = new URLSearchParams();
    const crlf = value => value.replace(/\r\n?|\n/g, '\r\n');
    for (const [name, value] of submitted || event.formData) {
      if (typeof value !== 'string') return;
      fields.append(crlf(name), crlf(value));
    }
    const bytes = utf8.encode(fields.toString());
    if (bytes.length > limit) return;
    event.preventDefault();
    if (!event.defaultPrevented) return;
    const id = crypto.randomUUID();
    // Only a new accepted navigation can replace a form waiting for the
    // bridge. Never revoke an already dispatched POST or a parallel fetch.
    if (pendingForm) discard(pendingForm.id);
    const handoff = { id };
    pendingForm = handoff;
    try {
      await packet({id, method:'POST',url:url.href,kind:'form'}, bytes, 0, true);
      if (pendingForm !== handoff) return;
      if (!form.isConnected || replaced(handoff)) return discard(id);
      const navigation = document.createElement('form');
      navigation.method = 'post';
      navigation.target = '_self';
      navigation.action = url.href + (url.href.includes('?') ? '&' : '?') + '__wz_form=' + id;
      document.body.appendChild(navigation);
      try { submit.call(navigation); } finally { navigation.remove(); }
    } catch {
      if (pendingForm !== handoff) return;
      discard(id);
      if (!replaced(handoff)) form.dispatchEvent(new Event('error'));
    } finally {
      if (pendingForm === handoff) pendingForm = undefined;
    }
  });
})();

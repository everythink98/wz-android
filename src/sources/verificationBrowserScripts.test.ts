import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import {
  LINUXDO_DOH_LOGIN_START_SCRIPT,
  LINUXDO_SESSION_INIT_OBSERVER_SCRIPT,
  SESSION_DOCUMENT_READY
} from './verificationBrowserScripts';

const script = readFileSync('modules/forum-platform/android/src/main/assets/webview-request-body.js', 'utf8');

function page(origin = 'https://one.example', origins = [origin], observerFirst = false, locked = false) {
  let next = 0;
  const staged: {
    id: string;
    method: string;
    url: string;
    kind: string;
    offset: number;
    last: boolean;
    body: Uint8Array;
  }[] = [];
  const wire: Request[] = [];
  const cancellations: string[] = [];
  const bridge = {
    onmessage: undefined as undefined | ((e: { data: string }) => void),
    postMessage(message: ArrayBuffer | string) {
      if (typeof message === 'string') {
        cancellations.push(message);
        return;
      }
      const bytes = new Uint8Array(message);
      const header = new DataView(message).getUint32(0);
      const [id, method, url, kind, offset, last] = JSON.parse(new TextDecoder().decode(bytes.slice(4, 4 + header)));
      staged.push({ id, method, url, kind, offset, last, body: bytes.slice(4 + header) });
      queueMicrotask(() => bridge.onmessage?.({ data: id }));
    }
  };
  class Xhr extends EventTarget {
    headers = new Headers();
    open(_method: string, _url: string) {
      this.headers = new Headers();
    }
    setRequestHeader(name: string, value: string) {
      this.headers.append(name, value);
    }
    send(_data: unknown) {}
    abort() {
      if (!this.headers.has('X-WZ-Body')) return;
      this.headers.delete('X-WZ-Body');
      this.dispatchEvent(new Event('abort'));
      this.dispatchEvent(new Event('loadend'));
    }
  }
  const sent = vi.fn();
  Xhr.prototype.send = sent;
  const location = new URL(origin + '/');
  const respond = vi.fn(async () => new Response('ok'));
  const window = {
    dispatchEvent: vi.fn(),
    navigator: { serviceWorker: { controller: null as object | null } },
    WzRequestBody: bridge,
    location,
    fetch: vi.fn(async (input: RequestInfo, init?: RequestInit) => {
      wire.push(new Request(input, init));
      return respond();
    })
  };
  Object.assign(window, { top: window });
  const browser = {
    allowWorkerUploads: !locked,
    window,
    top: window,
    location,
    XMLHttpRequest: Xhr,
    URL,
    Request,
    Headers,
    Blob,
    AbortController,
    Uint8Array,
    DataView,
    TextEncoder,
    URLSearchParams,
    Event,
    ProgressEvent: Event,
    setTimeout,
    clearTimeout,
    crypto: { randomUUID: () => '00000000-0000-4000-8000-' + String(++next).padStart(12, '0') }
  };
  if (observerFirst) runInNewContext(LINUXDO_SESSION_INIT_OBSERVER_SCRIPT, browser);
  runInNewContext('const allowedOrigins = ' + JSON.stringify(origins) + ';\n' + script, browser);
  return {
    window,
    staged,
    wire,
    cancellations,
    Xhr,
    sent,
    respond,
    observeSession: () => runInNewContext(LINUXDO_SESSION_INIT_OBSERVER_SCRIPT, browser)
  };
}

it('observes initialization without handing a controlled worker a window-only body marker', async () => {
  const origin = 'https://linux.do';
  const { window, wire, staged, observeSession } = page(origin);
  window.navigator.serviceWorker.controller = {};
  observeSession();
  const form = new Request(origin + '/initialize', {
    method: 'POST',
    body: new URLSearchParams({ visitor_id: 'sample' })
  });
  await window.fetch(form);
  expect(wire).toHaveLength(1);
  expect(wire[0].headers.has('X-WZ-Body')).toBe(false);
  expect(await wire[0].text()).toBe('visitor_id=sample');
  expect(staged).toEqual([]);
  await vi.waitFor(() => expect(window.dispatchEvent).toHaveBeenCalledOnce());
});

it('keeps locked submissions and other origins on the window bridge', async () => {
  const origin = 'https://linux.do';
  const other = 'https://two.example';
  for (const [locked, observed, target] of [
    [true, false, origin],
    [false, false, other]
  ] as const) {
    const { window, staged, wire } = page(origin, [origin, other], observed, locked);
    window.navigator.serviceWorker.controller = {};
    await window.fetch(target + '/submit', { method: 'POST', body: new URLSearchParams({ visitor_id: 'test' }) });
    expect(staged).toHaveLength(1);
    expect(wire).toHaveLength(1);
    expect(wire[0].headers.get('X-WZ-Body')).toBe(staged[0].id);
  }
});

it.each(['https://one.example', 'https://two.example'])(
  'preserves binary bytes and correlates parallel writes to %s',
  async (origin) => {
    const { staged, window, wire } = page(origin);
    const url = origin + '/upload';
    const bodies = [1, 2].map((n) => new Uint8Array([n, 0, 255]));
    await Promise.all(bodies.map((body) => window.fetch(url, { method: 'POST', body })));
    expect(wire).toHaveLength(bodies.length);
    expect(staged).toHaveLength(bodies.length);
    const unmatched = new Map(staged.map((packet) => [packet.id, packet]));
    const sent = [];
    for (const request of wire) {
      const id = request.headers.get('X-WZ-Body') ?? '';
      expect(id).toBeTruthy();
      const body = new Uint8Array(await request.arrayBuffer());
      expect(unmatched.get(id)).toEqual({
        id,
        method: request.method,
        url: request.url,
        kind: 'fetch',
        offset: 0,
        last: true,
        body
      });
      unmatched.delete(id);
      sent.push({ method: request.method, url: request.url, body });
    }
    expect(sent).toEqual(expect.arrayContaining(bodies.map((body) => ({ method: 'POST', url, body }))));
  }
);

it('keeps XHR content types and does not send a canceled request after asynchronous encoding', async () => {
  const { Xhr, sent, staged } = page();
  const xhr = new Xhr();
  xhr.open('POST', '/api');
  xhr.setRequestHeader('Content-Type', 'application/json');
  xhr.send('{"item":1}');
  await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
  expect(xhr.headers.get('Content-Type')).toBe('application/json');
  expect(new TextDecoder().decode(staged[0].body)).toBe('{"item":1}');
  xhr.open('POST', '/later');
  xhr.send('canceled');
  xhr.abort();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(sent).toHaveBeenCalledTimes(1);
});

it.each(['abort', 'reopen', 'timeout', 'error', 'loadend'])('observes an in-flight XHR until %s', async (event) => {
  const { Xhr, sent, cancellations } = page();
  const xhr = new Xhr();
  xhr.open('POST', '/write');
  xhr.send('one');
  await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
  const marker = xhr.headers.get('X-WZ-Body');
  expect(marker).toBeTruthy();
  if (event === 'timeout' || event === 'error') xhr.dispatchEvent(new Event(event));
  if (event !== 'abort' && event !== 'reopen') xhr.dispatchEvent(new Event('loadend'));
  if (event === 'reopen') xhr.open('POST', '/other');
  xhr.abort();
  expect(cancellations).toEqual(event === 'loadend' ? [] : [marker]);
});

it('cancels the staged fetch just once when the browser also rejects the request', async () => {
  const { window, respond, wire, cancellations } = page();
  const controller = new AbortController();
  respond.mockImplementationOnce(
    () =>
      new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason)))
  );
  const result = window.fetch('https://one.example/write', { method: 'POST', body: 'x', signal: controller.signal });
  await vi.waitFor(() => expect(wire).toHaveLength(1));
  controller.abort();
  await expect(result).rejects.toBe(controller.signal.reason);
  expect(cancellations).toEqual([wire[0].headers.get('X-WZ-Body')]);
});

it.each([true, false])('does not attach a superseded login to a reused XHR (observer first: %s)', async (first) => {
  const { Xhr, window, observeSession, sent } = page('https://linux.do', undefined, first);
  if (!first) observeSession();
  const xhr = new Xhr();
  xhr.open('POST', '/init');
  xhr.send('visitor_id=old');
  await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
  xhr.open('GET', '/other');
  xhr.send(null);
  Object.assign(xhr, { status: 200 });
  xhr.dispatchEvent(new Event('loadend'));
  expect(window.dispatchEvent).not.toHaveBeenCalled();

  xhr.open('POST', '/init');
  xhr.send('visitor_id=current');
  await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(3));
  xhr.dispatchEvent(new Event('loadend'));
  expect(window.dispatchEvent).toHaveBeenCalledOnce();
});

it('uses the transferred form for a Request without a second body read, even when the observer starts first', async () => {
  for (const first of [false, true]) {
    const { window, observeSession, staged, wire } = page('https://linux.do', undefined, first);
    if (!first) observeSession();
    const init = new Request('https://linux.do/variable', {
      method: 'POST',
      body: new URLSearchParams({ visitor_id: 'sample' })
    });
    const clone = vi.spyOn(init, 'clone');
    const read = vi.spyOn(init, 'text');
    await window.fetch(init);
    expect(wire).toHaveLength(1);
    expect(staged).toHaveLength(1);
    expect(new TextDecoder().decode(staged[0].body)).toBe('visitor_id=sample');
    expect(clone).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(window.dispatchEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: 'wz-linuxdo-session-initialization'
      })
    );
  }
});

it('ignores unrelated, cross-origin, oversized and failed forms and a stale success', async () => {
  const origin = 'https://linux.do';
  const other = 'https://two.example';
  const { window, observeSession, respond, wire } = page(origin, [origin, other]);
  observeSession();
  const send = (body: string, url = origin, type = 'application/x-www-form-urlencoded') =>
    window.fetch(new Request(url + '/random', { method: 'POST', headers: { 'Content-Type': type }, body }));
  await send('not_visitor_id=one&data=visitor_id=ignored');
  await send('visitor_id=two', other);
  await send('visitor_id=three', origin, 'application/json');
  await send('visitor_id=' + 'a'.repeat(65536));
  let finish!: (response: Response) => void;
  respond.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const older = send('a=b&visitor_id=old');
  await vi.waitFor(() => expect(wire).toHaveLength(5));
  respond.mockResolvedValueOnce(new Response('', { status: 403 }));
  expect((await send('visitor_id=new')).status).toBe(403);
  finish(new Response('ok'));
  await older;
  expect(window.dispatchEvent).not.toHaveBeenCalled();
  await send('a=b&visitor_id=ok');
  expect(window.dispatchEvent).toHaveBeenCalledOnce();
  expect(wire).toHaveLength(7);
});

it('does not let a broken page observer block a write', async () => {
  const { window, wire } = page();
  Object.assign(window, {
    __WZ_FORM_POST_OBSERVER__: {
      field: 'key',
      reserve: () => {
        throw new Error();
      }
    }
  });
  await window.fetch('https://one.example/form', { method: 'POST', body: 'key=value' });
  expect(wire).toHaveLength(1);
});

it.each([65536, 65537, 4 * 1024 * 1024 + 1])(
  'transfers %i bytes in contiguous packets for one browser request',
  async (size) => {
    const { window, wire, staged } = page();
    const data = new Uint8Array(size);
    for (let i = 0; i < data.length; i += 65536) data[i] = i / 65536;
    await window.fetch('https://one.example/upload', { method: 'POST', body: data });
    expect(wire).toHaveLength(1);
    const id = wire[0].headers.get('X-WZ-Body');
    expect(id).toBeTruthy();
    let offset = 0;
    for (const { body, ...header } of staged) {
      expect(body.byteLength).toBeGreaterThan(0);
      expect(body.byteLength).toBeLessThanOrEqual(65536);
      expect(header).toEqual({
        id,
        method: wire[0].method,
        url: wire[0].url,
        kind: 'fetch',
        offset,
        last: offset + body.byteLength === size
      });
      offset += body.byteLength;
    }
    expect(Buffer.concat(staged.map(({ body }) => body)).equals(Buffer.from(data))).toBe(true);
  }
);

it('releases a stalled Request body on abort before any packet reaches the bridge', async () => {
  const { window, wire, staged } = page();
  const controller = new AbortController();
  const cancel = vi.fn();
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const init = {
    method: 'POST',
    duplex: 'half',
    signal: controller.signal,
    body: new ReadableStream<Uint8Array>({
      start: (stream) => {
        source = stream;
      },
      cancel
    })
  };
  const result = window.fetch(new Request('https://one.example/write', init));
  controller.abort();
  try {
    await expect(Promise.race([result, new Promise<void>((resolve) => setImmediate(resolve))])).rejects.toBe(
      controller.signal.reason
    );
    expect(cancel).toHaveBeenCalledOnce();
    expect(staged).toHaveLength(0);
    expect(wire).toHaveLength(0);
  } finally {
    if (!cancel.mock.calls.length) source.close();
    await result.catch(() => {});
  }
});

function formPage({ sourceElement = true, deferAck = false, omitButton = false } = {}) {
  const dom = new JSDOM(
    '<form method="post" action="/send?x=1"><input name="a" value="one"><input name="a" value="two"><button name="action" value="save"></button></form>',
    { url: 'https://one.example/' }
  );
  const { window } = dom;
  const nativeSend = vi.spyOn(window.XMLHttpRequest.prototype, 'send').mockImplementation(() => {});
  const form = window.document.querySelector('form')!;
  const button = form.querySelector('button')!;
  const sent: string[] = [];
  // jsdom provides submit and FormData, but doesn't dispatch formdata or navigate.
  function entries(target: HTMLFormElement, submitter?: HTMLButtonElement) {
    const formData = new window.FormData(target, submitter);
    target.dispatchEvent(Object.assign(new window.Event('formdata', { bubbles: true }), { formData }));
    return formData;
  }
  type Navigation = { destination: { url: string }; preventDefault(): void };
  const listeners: ((event: Navigation) => void)[] = [];
  const navigation = {
    addEventListener(type: string, listener: (event: Navigation) => void) {
      if (type === 'navigate') listeners.push(listener);
    }
  };
  function navigate(target: HTMLFormElement, submitter?: HTMLButtonElement) {
    const url = new URL(submitter?.getAttribute('formaction') ?? target.action, window.document.baseURI);
    const event = {
      isTrusted: true,
      canIntercept: url.origin === window.location.origin,
      cancelable: true,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      destination: { url: url.href },
      sourceElement: sourceElement ? (submitter ?? target) : undefined,
      formData: target.method === 'post' ? entries(target, omitButton ? undefined : submitter) : null
    };
    for (const listener of listeners) listener(event);
    if (!event.defaultPrevented) sent.push(url.href);
    return !event.defaultPrevented;
  }
  window.HTMLFormElement.prototype.submit = function () {
    navigate(this);
  };
  const packets: string[] = [];
  const ids: string[] = [];
  const cancellations: string[] = [];
  const bridge = {
    onmessage: undefined as undefined | ((e: { data: string }) => void),
    postMessage(buffer: ArrayBuffer | string) {
      if (typeof buffer === 'string') {
        cancellations.push(buffer);
        return;
      }
      const size = new DataView(buffer).getUint32(0);
      const [id] = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, size)));
      ids.push(id);
      packets.push(new TextDecoder().decode(new Uint8Array(buffer, 4 + size)));
      if (!deferAck) queueMicrotask(() => bridge.onmessage?.({ data: id }));
    }
  };
  // Model browser-generated submit/formdata events while preserving jsdom's
  // real dispatch phase, cancellation and page listeners.
  const view = {
    WzRequestBody: bridge,
    navigation,
    name: window.name,
    navigator: window.navigator,
    addEventListener(type: string, listener: (event: Partial<SubmitEvent & FormDataEvent>) => void, capture: boolean) {
      window.addEventListener(
        type,
        (event) =>
          listener({
            isTrusted: true,
            target: event.target,
            submitter: (event as SubmitEvent).submitter,
            formData: (event as FormDataEvent).formData,
            get eventPhase() {
              return event.eventPhase;
            },
            get defaultPrevented() {
              return event.defaultPrevented;
            }
          }),
        capture
      );
    }
  };
  const browser = {
    window: view,
    top: view,
    location: window.location,
    document: window.document,
    history: window.history,
    HTMLFormElement: window.HTMLFormElement,
    Event: window.Event,
    ProgressEvent: window.ProgressEvent,
    AbortController,
    XMLHttpRequest: window.XMLHttpRequest,
    FormData: window.FormData,
    URL,
    Request,
    Headers,
    Uint8Array,
    DataView,
    TextEncoder,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    crypto,
    allowedOrigins: [window.location.origin],
    allowWorkerUploads: true
  };
  runInNewContext(script, browser);
  const submit = () => {
    if (!form.dispatchEvent(new window.SubmitEvent('submit', { submitter: button, bubbles: true, cancelable: true })))
      return false;
    // WebView 138 constructs the actual POST entries first, then constructs
    // NavigateEvent.formData again without the submitter.
    entries(form, button);
    return navigate(form, button);
  };
  return {
    window,
    nativeSend,
    form,
    button,
    entries,
    navigate,
    submit,
    navigation,
    sent,
    packets,
    ids,
    cancellations,
    ack: (data: string) => bridge.onmessage?.({ data })
  };
}

it.each(['immediate', 'awaiting-ack', 'rejected'])(
  'terminates a staging XHR once (%s) and isolates its replacement',
  async (stage) => {
    const { window, nativeSend, ids, cancellations, ack } = formPage({ deferAck: true });
    const xhr = new window.XMLHttpRequest();
    const events: string[] = [];
    for (const type of ['abort', 'error', 'loadend']) xhr.addEventListener(type, () => events.push(type));
    xhr.open('POST', '/first');
    xhr.send('body');
    if (stage !== 'immediate') await vi.waitFor(() => expect(ids).toHaveLength(1));
    const old = ids[0];
    if (stage === 'rejected') ack('!' + old);
    else xhr.abort();
    const expected = [stage === 'rejected' ? 'error' : 'abort', 'loadend'];
    await vi.waitFor(() => expect(events).toEqual(expected));
    xhr.abort();
    expect(nativeSend).not.toHaveBeenCalled();
    expect(cancellations).toHaveLength(1);
    xhr.open('POST', '/second');
    xhr.send('fresh');
    if (old) ack(old);
    await vi.waitFor(() => expect(ids).toHaveLength(old ? 2 : 1));
    ack(ids.at(-1)!);
    await vi.waitFor(() => expect(nativeSend).toHaveBeenCalledOnce());
    expect(nativeSend).toHaveBeenCalledWith('fresh');
    xhr.dispatchEvent(new window.ProgressEvent('loadend'));
    expect(events).toEqual([...expected, 'loadend']);
    window.close();
  }
);

it.each([true, false])('only navigates the latest pending form (old receipt first: %s)', async (oldFirst) => {
  const { form, submit, sent, ids, cancellations, ack } = formPage({ deferAck: true });
  submit();
  form.action = '/next';
  submit();
  expect(ids).toHaveLength(2);
  for (const id of oldFirst ? ids : [...ids].reverse()) {
    ack(id);
    await Promise.resolve();
  }
  expect(sent).toEqual(['https://one.example/next?__wz_form=' + ids[1]]);
  expect(cancellations).toEqual([ids[0]]);
});

it.each(['multipart', 'foreign', 'get', 'top-window', 'canceled', 'other-window'] as const)(
  'retires an unacknowledged form only if a browser navigation replaces it (%s)',
  async (kind) => {
    const { form, submit, sent, ids, cancellations, navigation, ack } = formPage({ deferAck: true });
    submit();
    const next = kind === 'foreign' ? 'https://two.example/next' : 'https://one.example/next';
    form.action = next;
    if (kind === 'get') form.method = 'get';
    if (kind === 'top-window') form.target = '_top';
    if (kind === 'multipart' || kind === 'top-window' || kind === 'canceled') form.enctype = 'multipart/form-data';
    if (kind === 'other-window') form.target = '_blank';
    if (kind === 'canceled') {
      navigation.addEventListener('navigate', (event) => {
        if (event.destination.url === next) event.preventDefault();
      });
    }
    submit();
    expect(ids).toHaveLength(1);
    ack(ids[0]);
    await Promise.resolve();
    const original = 'https://one.example/send?x=1&__wz_form=' + ids[0];
    const retained = kind === 'canceled' || kind === 'other-window';
    const expected = kind === 'canceled' ? [] : [next];
    if (retained) expected.push(original);
    expect(sent).toEqual(expected);
    expect(cancellations).toEqual(retained ? [] : [ids[0]]);
  }
);

it('leaves an already dispatched form intact when another navigation starts', async () => {
  const { form, submit, sent, ids, cancellations, ack } = formPage({ deferAck: true });
  submit();
  ack(ids[0]);
  await Promise.resolve();
  form.action = '/next';
  form.enctype = 'multipart/form-data';
  submit();
  expect(sent).toEqual(['https://one.example/send?x=1&__wz_form=' + ids[0], 'https://one.example/next']);
  expect(cancellations).toEqual([]);
});

it('discards the pending body when its form is removed before acknowledgement', async () => {
  const { form, submit, sent, ids, cancellations, ack } = formPage({ deferAck: true });
  submit();
  form.remove();
  ack(ids[0]);
  await Promise.resolve();
  expect(sent).toHaveLength(0);
  expect(cancellations).toEqual([ids[0]]);
});

it('honors window cancellation registered after the bridge and forwards only accepted submissions', async () => {
  const { window, form, submit, sent, packets } = formPage();
  const cancelNext = () => window.addEventListener('submit', (event) => event.preventDefault(), { once: true });
  cancelNext();
  expect(submit()).toBe(false);
  form.addEventListener('submit', cancelNext, { once: true });
  expect(submit()).toBe(false);
  window.document.addEventListener('submit', cancelNext, { once: true });
  expect(submit()).toBe(false);
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  expect({ packets, sent }).toEqual({ packets: [], sent: [] });
  expect(submit()).toBe(false);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(packets).toEqual(['a=one&a=two&action=save']);
});

it('forwards same-window URL-encoded POSTs with the submitter and repeated fields, including programmatic submit', async () => {
  const { form, button, submit, sent, packets } = formPage();
  button.setAttribute('formaction', '/save');
  expect(submit()).toBe(false);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toMatch(/^https:\/\/one.example\/save\?__wz_form=[a-f0-9-]+$/);
  expect(packets).toEqual(['a=one&a=two&action=save']);
  form.submit();
  await vi.waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]).toContain('/send?x=1&__wz_form=');
  expect(packets[1]).toBe('a=one&a=two');
  expect(form.action).toBe('https://one.example/send?x=1');
});

it('uses the actual POST entries when WebView omits a named button from the navigation', async () => {
  const { form, button, submit, entries, packets, sent } = formPage({ omitButton: true });
  const second = form.querySelectorAll('input')[1];
  button.name = 'a';
  button.value = 'one';
  form.insertBefore(button, second);
  form.addEventListener('submit', () => {
    entries(form); // A page read during submit is not the browser's POST.
    second.value = 'changed';
  });
  let count = 0;
  form.addEventListener('formdata', (event) => {
    (event as FormDataEvent).formData.append('sequence', String(++count));
  });
  expect(submit()).toBe(false);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toContain('/send?x=1&__wz_form=');
  expect(packets).toEqual(['a=one&a=one&a=changed&sequence=2']);
  expect(count).toBe(3);
});

it('respects page edits to the submitted fields and never adds back a removed button', async () => {
  const { form, button, submit, packets, sent } = formPage({ omitButton: true });
  form.addEventListener('formdata', (event) => {
    const data = (event as FormDataEvent).formData;
    if (data.has(button.name)) {
      data.delete(button.name);
      data.append('intent', 'confirm');
    }
  });
  expect(submit()).toBe(false);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(packets).toEqual(['a=one&a=two&intent=confirm']);
});

it('keeps disabled buttons out and never reuses a past entry list for an unmatched navigation', async () => {
  const { form, button, submit, navigate, packets, sent } = formPage({ omitButton: true });
  button.disabled = true;
  expect(submit()).toBe(false);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  button.disabled = false;
  expect(navigate(form, button)).toBe(true);
  expect(sent[1]).toBe('https://one.example/send?x=1');
  expect(packets).toEqual(['a=one&a=two']);
});

it('leaves canceled, credential, other-window and foreign form submissions alone', () => {
  const { form, submit, packets } = formPage();
  form.addEventListener('submit', (e) => e.preventDefault(), { once: true });
  expect(submit()).toBe(false);
  form.target = '_blank';
  expect(submit()).toBe(true);
  form.target = '_self';
  form.action = 'https://other.example/';
  expect(submit()).toBe(true);
  form.action = '/submit';
  form.id = 'login';
  const external = form.ownerDocument.createElement('input');
  external.setAttribute('form', 'login');
  external.setAttribute('autocomplete', 'one-time-code');
  external.name = 'code';
  form.ownerDocument.body.append(external);
  expect(submit()).toBe(true);
  external.remove();
  form.querySelector('input')!.type = 'password';
  expect(submit()).toBe(true);
  expect(packets).toEqual([]);
});

it('signals DOM readiness without reporting a login or waiting for all subresources', () => {
  const { window } = new JSDOM('', { url: 'https://linux.do/latest' });
  const postMessage = vi.fn();
  Object.assign(window, { ReactNativeWebView: { postMessage } });
  runInNewContext(LINUXDO_DOH_LOGIN_START_SCRIPT, {
    window,
    top: window,
    location: window.location,
    document: window.document,
    XMLHttpRequest: window.XMLHttpRequest
  });
  expect(postMessage).not.toHaveBeenCalled();
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  expect(postMessage).toHaveBeenCalledExactlyOnceWith(SESSION_DOCUMENT_READY);
});

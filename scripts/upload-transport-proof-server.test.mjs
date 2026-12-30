import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startUploadTransportProofServers, uploadProofPorts } from './upload-transport-proof-server.mjs';

test('validates standalone server port arguments without losing ephemeral loopback assignment', () => {
  assert.deepEqual(uploadProofPorts('0', '0', { allowDynamic: true }), { portA: 0, portB: 0 });
  for (const options of [
    { portA: '39082x' },
    { portB: '39082.9' },
    { portA: '65536' },
    { portA: '39083' },
    { portB: '' }
  ]) {
    assert.throws(() => uploadProofPorts(options.portA, options.portB, { allowDynamic: true }), /port/);
  }
});

async function startTestServers(t) {
  const servers = await startUploadTransportProofServers({ portA: 0, portB: 0 });
  t.after(() => servers.close());
  return servers;
}

function pendingUpload(servers, path, payload) {
  const controller = new AbortController();
  const result = new Promise((resolve) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: servers.portA,
        path,
        method: 'POST',
        headers: { 'Content-Length': payload.length },
        signal: controller.signal
      },
      () => resolve('unexpected-response')
    );
    req.on('error', resolve);
    req.end(payload);
  });
  return { controller, result };
}

test('binds strictly to 127.0.0.1 and tracks warmup, small-fast-200, metrics, header audit, and reset', async (t) => {
  const servers = await startTestServers(t);
  assert.equal(servers.serverA.address().address, '127.0.0.1');
  assert.equal(servers.serverB.address().address, '127.0.0.1');

  const warmup = await fetch(`${servers.baseUrlA}/warmup`);
  assert.equal(warmup.status, 200);
  assert.deepEqual(await warmup.json(), { ok: true, warmup: true });

  const upload = await fetch(`${servers.baseUrlA}/small-fast-200`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-API-Key': 'never-store-this-secret',
      'X-WZ-Upload-Single-Shot': '1'
    },
    body: 'hello-upload'
  });
  assert.equal(upload.status, 200);
  const uploadJson = await upload.json();
  assert.equal(uploadJson.ok, true);
  assert.equal(uploadJson.receivedBodyBytes, 12);

  const metricsResponse = await fetch(`${servers.baseUrlA}/metrics`);
  const metrics = await metricsResponse.json();
  assert.equal(metrics.serverA.postCount, 1);
  assert.equal(metrics.serverA.postCounts['/small-fast-200'], 1);
  assert.equal(metrics.serverA.totalXWzHeaders, 1);
  assert.equal(metrics.serverB.receivedBytes, 0);
  assert.equal(metrics.serverB.requestCount, 0);
  const postRecord = metrics.serverA.requests.find((item) => item.path === '/small-fast-200');
  assert.ok(postRecord);
  assert.deepEqual(postRecord.xWzHeaders, ['x-wz-upload-single-shot']);
  assert.equal(postRecord.hasApiKeyHeader, true);
  assert.equal(postRecord.hasCookieHeader, false);
  assert.equal(JSON.stringify(metrics).includes('never-store-this-secret'), false);

  const resetResponse = await fetch(`${servers.baseUrlA}/reset`, { method: 'POST' });
  assert.equal(resetResponse.status, 200);
  const afterReset = await (await fetch(`${servers.baseUrlA}/metrics`)).json();
  assert.equal(afterReset.serverA.postCount, 0);
  assert.equal(afterReset.serverA.requests.length, 0);
  assert.equal(afterReset.serverA.totalXWzHeaders, 0);
});

test('headers-200-then-drop-mid-body flushes 200 headers + partial JSON then destroys socket mid-body', async (t) => {
  const servers = await startTestServers(t);
  const payload = Buffer.alloc(1024, 0x61);

  const rawResult = await new Promise((resolve, reject) => {
    const socket = connect(servers.portA, '127.0.0.1');
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', () => {
      // Expected TCP reset/close on abrupt server destroy.
    });
    socket.once('close', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    socket.once('connect', () => {
      const reqHeaders =
        'POST /headers-200-then-drop-mid-body?pauseMs=60 HTTP/1.1\r\n' +
        `Host: 127.0.0.1:${servers.portA}\r\n` +
        `Content-Length: ${payload.length}\r\n` +
        'Connection: close\r\n\r\n';
      socket.write(reqHeaders);
      socket.write(payload);
    });
    setTimeout(() => reject(new Error('Timed out waiting for socket drop')), 5000).unref();
  });

  assert.match(rawResult, /^HTTP\/1\.1 200 OK\r\n/u);
  assert.match(rawResult, /Content-Length: 200\r\n/iu);
  assert.ok(rawResult.endsWith('{"data":"https://partial'));

  const metrics = servers.getMetrics();
  assert.equal(metrics.serverA.postCounts['/headers-200-then-drop-mid-body'], 1);
  assert.equal(metrics.serverA.requests[0].receivedBodyBytes, 1024);
  assert.equal(metrics.serverA.requests[0].drainComplete, true);
});

test('slow-upload-exceeds-fixed-timeout throttles body reading over loopback and returns 200 JSON', async (t) => {
  const servers = await startTestServers(t);
  const body = Buffer.alloc(512 * 1024, 0x42);
  const startedAt = Date.now();
  const response = await fetch(
    `${servers.baseUrlA}/slow-upload-exceeds-fixed-timeout?targetMs=300&chunkBytes=16384&intervalMs=40`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body
    }
  );
  const elapsed = Date.now() - startedAt;
  assert.equal(response.status, 200);
  const json = await response.json();
  assert.equal(json.ok, true);
  assert.equal(json.receivedBodyBytes, body.length);
  assert.ok(elapsed >= 250, `Expected throttled upload duration >= 250ms, got ${elapsed}ms`);
});

test('hang-after-upload-write drains body, stays silent, and detects client abort disconnect', async (t) => {
  const servers = await startTestServers(t);
  const { controller, result } = pendingUpload(servers, '/hang-after-upload-write', Buffer.alloc(4096, 0x43));

  await delay(120);
  const midMetrics = servers.getMetrics();
  assert.equal(midMetrics.serverA.postCounts['/hang-after-upload-write'], 1);
  assert.equal(midMetrics.serverA.requests[0].drainComplete, true);
  assert.equal(midMetrics.serverA.requests[0].statusSent, null);

  controller.abort();
  assert.equal((await result).name, 'AbortError');

  await delay(100);
  const afterMetrics = servers.getMetrics();
  assert.equal(afterMetrics.serverA.disconnectCount, 1);
  assert.equal(afterMetrics.serverA.requests[0].disconnectedByClient, true);
});

test('redirect matrix targets Server B and raw sink accurately distinguishes zero-forward vs forwarded bytes', async (t) => {
  const servers = await startTestServers(t);

  for (const status of [307, 308, 301, 302, 303]) {
    const response = await fetch(`${servers.baseUrlA}/redirect-${status}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'X-API-Key': 'secret-api-key' },
      body: `payload-${status}`
    });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('location'), `http://127.0.0.1:${servers.portB}/sink`);
    await response.text();
  }

  const manualMetrics = servers.getMetrics();
  assert.equal(manualMetrics.serverA.postCount, 5);
  assert.equal(manualMetrics.serverB.connectionCount, 0);
  assert.equal(manualMetrics.serverB.requestCount, 0);
  assert.equal(manualMetrics.serverB.receivedBytes, 0);

  // Negative check: actually following redirect hits Server B and records raw bytes & sanitized header names only.
  const followed = await fetch(`${servers.baseUrlA}/redirect-307`, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'X-API-Key': 'secret-api-key' },
    body: 'forwarded-body'
  });
  assert.equal(followed.status, 200);
  assert.deepEqual(await followed.json(), { sink: true });

  const followedMetrics = servers.getMetrics();
  assert.equal(followedMetrics.serverB.connectionCount, 1);
  assert.equal(followedMetrics.serverB.requestCount, 1);
  assert.ok(followedMetrics.serverB.receivedBytes > 0);
  assert.equal(JSON.stringify(followedMetrics.serverB).includes('secret-api-key'), false);
});

test('serves 408, 503 Retry-After:0, drop-after-receive, cf-challenge-403, cancel-mid-upload, and stall-mid-upload', async (t) => {
  const servers = await startTestServers(t);

  for (const [path, body, status, retryAfter] of [
    ['/status-408', 'a', 408, null],
    ['/status-408?retryAfter=0', 'b', 408, '0'],
    ['/status-503-retry-after-0', 'c', 503, '0']
  ]) {
    const response = await fetch(servers.baseUrlA + path, { method: 'POST', body });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('retry-after'), retryAfter);
    await response.text();
  }

  await assert.rejects(
    () => fetch(`${servers.baseUrlA}/drop-after-receive`, { method: 'POST', body: 'drop-payload' }),
    /fetch failed/i
  );

  const cf = await fetch(`${servers.baseUrlA}/cf-challenge-403`, { method: 'POST', body: 'cf-payload' });
  assert.equal(cf.status, 403);
  assert.equal(cf.headers.get('cf-mitigated'), 'challenge');
  assert.equal(cf.headers.get('retry-after'), '12');
  assert.match(cf.headers.get('content-type') || '', /^text\/html/i);
  await cf.text();

  const largeBody = Buffer.alloc(1024 * 1024, 0x55);
  const cancel = pendingUpload(servers, '/cancel-mid-upload?targetMs=10000&chunkBytes=16384&intervalMs=50', largeBody);
  await delay(100);
  cancel.controller.abort();
  assert.equal((await cancel.result).name, 'AbortError');
  await delay(100);

  // Stall mid-upload pauses socket after initial bytes and /reset cleanly closes it.
  const closed = new Promise((resolve) =>
    servers.serverA.once('request', (request) => request.socket.once('close', resolve))
  );
  const stall = pendingUpload(servers, '/stall-mid-upload?initialBytes=16384', largeBody);
  await delay(100);
  const beforeReset = servers.getMetrics();
  assert.equal(beforeReset.serverA.postCounts['/drop-after-receive'], 1);
  assert.equal(beforeReset.serverA.postCounts['/cf-challenge-403'], 1);
  assert.equal(beforeReset.serverA.postCounts['/cancel-mid-upload'], 1);
  assert.equal(beforeReset.serverA.postCounts['/stall-mid-upload'], 1);
  const waiting = beforeReset.serverA.requests.find((request) => request.path === '/stall-mid-upload');
  assert.equal(waiting.statusSent, null);
  assert.equal(waiting.drainComplete, false);

  try {
    servers.reset();
    const disconnect = await Promise.race([stall.result, delay(5000, null, { ref: false })]);
    assert.ok(disconnect, 'reset did not disconnect the stalled upload');
    assert.match(disconnect.code, /^(ECONNRESET|EPIPE)$/);
    await closed;
    const next = servers.getMetrics();
    assert.deepEqual(next.serverA.requests, []);
    assert.equal(next.serverA.disconnectCount, 0);
    assert.equal(next.serverA.postCount, 0);
  } finally {
    stall.controller.abort();
  }
});

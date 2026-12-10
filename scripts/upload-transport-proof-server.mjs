import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { parseArgs } from 'node:util';

export const DEFAULT_ORIGIN_PORT = 39082;
export const DEFAULT_SINK_PORT = 39083;

const REDIRECT_STATUS_BY_PATH = new Map([
  ['/redirect-301', 301],
  ['/redirect-302', 302],
  ['/redirect-303', 303],
  ['/redirect-307', 307],
  ['/redirect-308', 308]
]);

function clampInteger(raw, fallback, min, max) {
  const parsed = raw === null ? Number.NaN : Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function listenLoopback(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Expected TCP address on 127.0.0.1'));
        return;
      }
      resolve(address.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

// Local loopback-only dual-server proof harness (Origin Server A + Cross-Origin Sink Server B).
// Never forwards traffic outside 127.0.0.1 and never stores raw credential/token header values.
export async function startUploadTransportProofServers({
  portA = DEFAULT_ORIGIN_PORT,
  portB = DEFAULT_SINK_PORT
} = {}) {
  const activeSinkSockets = new Set();
  const activeTestSockets = new Set();
  const activeTestTimers = new Set();
  const abortTestWaiters = new Set();

  let sinkState = {
    connectionCount: 0,
    requestCount: 0,
    receivedBytes: 0,
    connections: []
  };

  let originState = {
    nextRequestId: 0,
    postCount: 0,
    postCounts: {},
    totalXWzHeaders: 0,
    disconnectCount: 0,
    requests: []
  };

  const trackTimer = (callback, ms) => {
    const timer = setTimeout(() => {
      activeTestTimers.delete(timer);
      callback();
    }, ms);
    activeTestTimers.add(timer);
    return () => {
      clearTimeout(timer);
      activeTestTimers.delete(timer);
    };
  };

  const cancellableDelay = (ms, socket) =>
    new Promise((resolve) => {
      if (socket.destroyed) {
        resolve(false);
        return;
      }
      let settled = false;
      const finish = (completed) => {
        if (settled) return;
        settled = true;
        cancelTimer();
        socket.off('close', onClose);
        abortTestWaiters.delete(onAbort);
        resolve(completed);
      };
      const onClose = () => finish(false);
      const onAbort = () => finish(false);
      const cancelTimer = trackTimer(() => finish(true), ms);
      socket.once('close', onClose);
      abortTestWaiters.add(onAbort);
    });

  const serverB = createNetServer((socket) => {
    activeSinkSockets.add(socket);
    socket.once('close', () => activeSinkSockets.delete(socket));
    sinkState.connectionCount += 1;
    let countedRequest = false;
    const connectionRecord = {
      bytes: 0,
      firstLine: null,
      headerNames: []
    };
    sinkState.connections.push(connectionRecord);
    let headerBuffer = '';
    let responded = false;

    socket.on('data', (chunk) => {
      sinkState.receivedBytes += chunk.length;
      connectionRecord.bytes += chunk.length;
      if (!countedRequest) {
        countedRequest = true;
        sinkState.requestCount += 1;
      }
      if (headerBuffer.length < 8192) {
        headerBuffer += chunk.toString('latin1', 0, Math.min(chunk.length, 8192 - headerBuffer.length));
        const headerEnd = headerBuffer.indexOf('\r\n\r\n');
        if (headerEnd >= 0 && !connectionRecord.firstLine) {
          const lines = headerBuffer.slice(0, headerEnd).split('\r\n');
          connectionRecord.firstLine = lines[0]?.slice(0, 120) ?? null;
          connectionRecord.headerNames = [
            ...new Set(
              lines
                .slice(1)
                .map((line) => line.split(':')[0]?.trim().toLowerCase())
                .filter(Boolean)
            )
          ].sort();
        }
      }
      if (!responded && headerBuffer.includes('\r\n\r\n')) {
        responded = true;
        socket.end(
          'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 13\r\nConnection: close\r\n\r\n{"sink":true}'
        );
      }
    });
    socket.on('error', () => {
      // Peer disconnect/reset on sink socket is expected during teardown.
    });
  });

  const actualPortB = await listenLoopback(serverB, portB);
  let actualPortA = 0;

  const reset = (excludeSocket = null) => {
    for (const timer of [...activeTestTimers]) {
      clearTimeout(timer);
      activeTestTimers.delete(timer);
    }
    for (const abort of [...abortTestWaiters]) {
      abort();
    }
    for (const socket of [...activeTestSockets]) {
      if (socket === excludeSocket) continue;
      socket.destroy();
      activeTestSockets.delete(socket);
    }
    for (const socket of [...activeSinkSockets]) {
      socket.destroy();
      activeSinkSockets.delete(socket);
    }
    sinkState = {
      connectionCount: 0,
      requestCount: 0,
      receivedBytes: 0,
      connections: []
    };
    originState = {
      nextRequestId: 0,
      postCount: 0,
      postCounts: {},
      totalXWzHeaders: 0,
      disconnectCount: 0,
      requests: []
    };
  };

  const getMetrics = () => ({
    serverA: {
      port: actualPortA,
      postCount: originState.postCount,
      postCounts: { ...originState.postCounts },
      totalXWzHeaders: originState.totalXWzHeaders,
      disconnectCount: originState.disconnectCount,
      requests: originState.requests.map((entry) => ({
        ...entry,
        headerNames: [...entry.headerNames],
        xWzHeaders: [...entry.xWzHeaders]
      }))
    },
    serverB: {
      port: actualPortB,
      connectionCount: sinkState.connectionCount,
      requestCount: sinkState.requestCount,
      receivedBytes: sinkState.receivedBytes,
      connections: sinkState.connections.map((entry) => ({
        ...entry,
        headerNames: [...entry.headerNames]
      }))
    }
  });

  const drainBody = (req, record) =>
    new Promise((resolve) => {
      if (req.readableEnded) {
        record.drainComplete = true;
        resolve(true);
        return;
      }
      let settled = false;
      const finish = (complete) => {
        if (settled) return;
        settled = true;
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onAbort);
        req.off('close', onClose);
        resolve(complete);
      };
      const onData = (chunk) => {
        record.receivedBodyBytes += chunk.length;
        record.bodyChunks += 1;
      };
      const onEnd = () => {
        record.drainComplete = true;
        finish(true);
      };
      const onAbort = () => finish(false);
      const onClose = () => finish(record.drainComplete);
      req.on('data', onData);
      req.once('end', onEnd);
      req.once('error', onAbort);
      req.once('close', onClose);
      req.resume();
    });

  const readUpToBytes = (req, record, minBytes) =>
    new Promise((resolve) => {
      if (req.readableEnded) {
        record.drainComplete = true;
        resolve('end');
        return;
      }
      if (minBytes <= 0) {
        resolve('step');
        return;
      }
      let stepBytes = 0;
      let settled = false;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onAbort);
        req.off('close', onClose);
        if (outcome === 'step') {
          req.pause();
        }
        resolve(outcome);
      };
      const onData = (chunk) => {
        record.receivedBodyBytes += chunk.length;
        record.bodyChunks += 1;
        stepBytes += chunk.length;
        if (stepBytes >= minBytes) {
          finish('step');
        }
      };
      const onEnd = () => {
        record.drainComplete = true;
        finish('end');
      };
      const onAbort = () => finish('aborted');
      const onClose = () => finish(record.drainComplete ? 'end' : 'aborted');
      req.on('data', onData);
      req.once('end', onEnd);
      req.once('error', onAbort);
      req.once('close', onClose);
      req.resume();
    });

  const throttleDrainBody = async (req, record, { targetMs, chunkBytes, intervalMs }) => {
    req.pause();
    while (!req.destroyed && !req.readableEnded) {
      const elapsed = Date.now() - record.startedAt;
      if (elapsed >= targetMs) {
        return drainBody(req, record);
      }
      const stepOutcome = await readUpToBytes(req, record, chunkBytes);
      if (stepOutcome === 'end') return true;
      if (stepOutcome === 'aborted') return false;
      const remaining = targetMs - (Date.now() - record.startedAt);
      if (remaining <= 0) {
        return drainBody(req, record);
      }
      const waited = await cancellableDelay(Math.min(intervalMs, remaining), req.socket);
      if (!waited) return false;
    }
    return record.drainComplete;
  };

  const serverA = createHttpServer(async (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    if (pathname === '/metrics' && req.method === 'GET') {
      const payload = JSON.stringify(getMetrics());
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(payload)),
        Connection: 'close'
      });
      res.end(payload);
      return;
    }

    if (pathname === '/reset' && req.method === 'POST') {
      req.resume();
      req.once('end', () => {
        reset(req.socket);
        const payload = JSON.stringify({ ok: true, reset: true });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payload)),
          Connection: 'close'
        });
        res.end(payload);
      });
      return;
    }

    // Pause immediately before any async boundary on throttled/stalling routes so HTTP parser backpressure engages.
    if (
      pathname === '/slow-upload-exceeds-fixed-timeout' ||
      pathname === '/cancel-mid-upload' ||
      pathname === '/stall-mid-upload'
    ) {
      req.pause();
    }

    const headerNames = Object.keys(req.headers)
      .map((name) => name.toLowerCase())
      .sort();
    const xWzHeaders = headerNames.filter((name) => name.startsWith('x-wz-'));
    const record = {
      id: ++originState.nextRequestId,
      method: req.method || 'UNKNOWN',
      path: pathname,
      query: parsedUrl.search,
      headerNames,
      xWzHeaders,
      hasCookieHeader: headerNames.includes('cookie'),
      hasApiKeyHeader: headerNames.includes('x-api-key'),
      contentLengthHeader: typeof req.headers['content-length'] === 'string' ? req.headers['content-length'] : null,
      receivedBodyBytes: 0,
      bodyChunks: 0,
      drainComplete: false,
      aborted: false,
      disconnectedByClient: false,
      statusSent: null,
      startedAt: Date.now(),
      endedAt: null,
      durationMs: null
    };
    originState.requests.push(record);
    if (record.method === 'POST') {
      originState.postCount += 1;
      originState.postCounts[pathname] = (originState.postCounts[pathname] ?? 0) + 1;
    }
    originState.totalXWzHeaders += xWzHeaders.length;

    const socket = req.socket;
    activeTestSockets.add(socket);
    let serverInitiatedClose = false;
    let closeObserved = false;
    const markFinished = () => {
      if (record.endedAt === null) {
        record.endedAt = Date.now();
        record.durationMs = record.endedAt - record.startedAt;
      }
    };
    const onUnexpectedClose = () => {
      activeTestSockets.delete(socket);
      socket.off('close', onUnexpectedClose);
      res.off('close', onUnexpectedClose);
      if (closeObserved) return;
      closeObserved = true;
      if (!res.writableEnded && !serverInitiatedClose) {
        record.disconnectedByClient = true;
        record.aborted = !record.drainComplete;
        originState.disconnectCount += 1;
        markFinished();
      }
    };
    const cleanupRequestListeners = () => {
      activeTestSockets.delete(socket);
      socket.off('close', onUnexpectedClose);
      res.off('close', onUnexpectedClose);
      markFinished();
    };
    res.once('finish', cleanupRequestListeners);
    res.once('close', onUnexpectedClose);
    socket.once('close', onUnexpectedClose);

    const sendJson = (status, bodyObject, extraHeaders = {}) => {
      const payload = JSON.stringify(bodyObject);
      record.statusSent = status;
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(payload)),
        ...extraHeaders
      });
      res.end(payload);
      markFinished();
    };

    try {
      if (pathname === '/warmup' && req.method === 'GET') {
        await drainBody(req, record);
        sendJson(200, { ok: true, warmup: true }, { Connection: 'keep-alive' });
        return;
      }

      if (pathname === '/headers-200-then-drop-mid-body') {
        const drained = await drainBody(req, record);
        if (!drained || socket.destroyed) return;
        const pauseMs = clampInteger(parsedUrl.searchParams.get('pauseMs'), 200, 10, 5000);
        socket.setNoDelay(true);
        record.statusSent = 200;
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Length': '200',
          Connection: 'close'
        });
        res.flushHeaders();
        res.write('{"data":"https://partial');
        const waited = await cancellableDelay(pauseMs, socket);
        if (!waited || socket.destroyed) return;
        serverInitiatedClose = true;
        markFinished();
        socket.destroy();
        return;
      }

      if (pathname === '/slow-upload-exceeds-fixed-timeout') {
        const targetMs = clampInteger(parsedUrl.searchParams.get('targetMs'), 5500, 100, 30000);
        const chunkBytes = clampInteger(parsedUrl.searchParams.get('chunkBytes'), 32768, 1024, 262144);
        const intervalMs = clampInteger(parsedUrl.searchParams.get('intervalMs'), 120, 10, 2000);
        const drained = await throttleDrainBody(req, record, { targetMs, chunkBytes, intervalMs });
        if (!drained || socket.destroyed) return;
        sendJson(200, {
          ok: true,
          data: `http://127.0.0.1:${actualPortA}/uploaded/slow.bin`,
          receivedBodyBytes: record.receivedBodyBytes,
          durationMs: Date.now() - record.startedAt
        });
        return;
      }

      if (pathname === '/hang-after-upload-write') {
        const drained = await drainBody(req, record);
        if (!drained || socket.destroyed) return;
        // Hold socket silently with zero response bytes until client aborts or /reset cleans up.
        await new Promise((resolve) => {
          const finish = () => {
            socket.off('close', finish);
            res.off('close', finish);
            abortTestWaiters.delete(finish);
            resolve();
          };
          socket.once('close', finish);
          res.once('close', finish);
          abortTestWaiters.add(finish);
        });
        return;
      }

      if (REDIRECT_STATUS_BY_PATH.has(pathname)) {
        const statusCode = REDIRECT_STATUS_BY_PATH.get(pathname);
        const drained = await drainBody(req, record);
        if (!drained || socket.destroyed) return;
        const location = `http://127.0.0.1:${actualPortB}/sink`;
        sendJson(statusCode, { ok: false, status: statusCode, location }, { Location: location });
        return;
      }

      if (pathname === '/status-408') {
        const drained = await drainBody(req, record);
        if (!drained || socket.destroyed) return;
        const retryAfter = parsedUrl.searchParams.get('retryAfter');
        const extraHeaders = retryAfter !== null ? { 'Retry-After': retryAfter } : {};
        sendJson(408, { ok: false, status: 408, retryAfter }, extraHeaders);
        return;
      }

      if (pathname === '/status-503-retry-after-0') {
        const drained = await drainBody(req, record);
        if (!drained || socket.destroyed) return;
        sendJson(503, { ok: false, status: 503, retryAfter: '0' }, { 'Retry-After': '0' });
        return;
      }

      if (pathname === '/drop-after-receive') {
        const drained = await drainBody(req, record);
        if (!drained || socket.destroyed) return;
        serverInitiatedClose = true;
        markFinished();
        socket.destroy();
        return;
      }

      if (pathname === '/cancel-mid-upload') {
        const targetMs = clampInteger(parsedUrl.searchParams.get('targetMs'), 30000, 500, 60000);
        const chunkBytes = clampInteger(parsedUrl.searchParams.get('chunkBytes'), 32768, 1024, 262144);
        const intervalMs = clampInteger(parsedUrl.searchParams.get('intervalMs'), 150, 10, 2000);
        const drained = await throttleDrainBody(req, record, { targetMs, chunkBytes, intervalMs });
        if (!drained || socket.destroyed) return;
        sendJson(200, { ok: true, note: 'completed-before-cancel' });
        return;
      }

      if (pathname === '/stall-mid-upload') {
        const initialBytes = clampInteger(parsedUrl.searchParams.get('initialBytes'), 16384, 0, 262144);
        const stepOutcome = await readUpToBytes(req, record, initialBytes);
        if (stepOutcome === 'aborted' || socket.destroyed) return;
        // Keep request stream paused indefinitely so backpressure stalls client upload until stallTimeoutMs aborts.
        req.pause();
        socket.pause();
        await new Promise((resolve) => {
          const finish = () => {
            socket.off('close', finish);
            res.off('close', finish);
            abortTestWaiters.delete(finish);
            resolve();
          };
          socket.once('close', finish);
          res.once('close', finish);
          abortTestWaiters.add(finish);
        });
        return;
      }

      if (pathname === '/small-fast-200') {
        const drained = await drainBody(req, record);
        if (!drained || socket.destroyed) return;
        sendJson(200, {
          ok: true,
          data: `http://127.0.0.1:${actualPortA}/uploaded/small.png`,
          receivedBodyBytes: record.receivedBodyBytes
        });
        return;
      }

      if (pathname === '/cf-challenge-403') {
        const drained = await drainBody(req, record);
        if (!drained || socket.destroyed) return;
        const html = '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>Challenge</body></html>';
        record.statusSent = 403;
        res.writeHead(403, {
          'cf-mitigated': 'challenge',
          'retry-after': '12',
          'content-type': 'text/html; charset=utf-8',
          'content-length': String(Buffer.byteLength(html))
        });
        res.end(html);
        markFinished();
        return;
      }

      await drainBody(req, record);
      sendJson(404, { ok: false, error: 'not-found', path: pathname });
    } catch {
      if (!socket.destroyed) {
        serverInitiatedClose = true;
        socket.destroy();
      }
    }
  });

  serverA.keepAliveTimeout = 30_000;
  serverA.headersTimeout = 60_000;
  serverA.requestTimeout = 0;

  try {
    actualPortA = await listenLoopback(serverA, portA);
  } catch (error) {
    await closeServer(serverB);
    throw error;
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    reset();
    serverA.closeAllConnections();
    await Promise.all([closeServer(serverA), closeServer(serverB)]);
  };

  return {
    serverA,
    serverB,
    portA: actualPortA,
    portB: actualPortB,
    baseUrlA: `http://127.0.0.1:${actualPortA}`,
    baseUrlB: `http://127.0.0.1:${actualPortB}`,
    getMetrics,
    reset,
    close
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      'port-a': { type: 'string' },
      'port-b': { type: 'string' }
    }
  });
  const portA = values['port-a'] ? Number.parseInt(values['port-a'], 10) : DEFAULT_ORIGIN_PORT;
  const portB = values['port-b'] ? Number.parseInt(values['port-b'], 10) : DEFAULT_SINK_PORT;
  const servers = await startUploadTransportProofServers({ portA, portB });
  console.log(
    JSON.stringify({
      ready: true,
      origin: servers.baseUrlA,
      sink: servers.baseUrlB,
      portA: servers.portA,
      portB: servers.portB
    })
  );
  const shutdown = () => {
    void servers.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

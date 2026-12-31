// Check a single server session. The peer supplies HTTP receipts and the
// certificate-selection stage for failures and authenticated fallback.
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { capabilityIds, routeDTrials } from '../../dev/webview-gateway-proof/cases.mjs';
import { registry } from '../contracts/capabilities.mjs';

const tlsStages = new Map([
  ['reject', 'rejected-ech-untrusted'],
  ['fallback', 'rejected-ech-trusted'],
  ['cert', 'wrong-host'],
  ['reflected', 'untrusted-leaf']
]);

for (const id of capabilityIds) {
  const capability = registry.app[id];
  assert(
    (capability.actions ?? [capability]).some((entry) => entry.tests.includes('tests/live/webview-gateway.mjs')),
    id
  );
}

if (import.meta.main) {
  const [file, flag] = process.argv.slice(2);
  if (!file || flag !== '--route-d' || process.argv.length !== 4)
    throw new Error('Usage: node tests/live/webview-gateway.mjs <peer-output> --route-d');
  checkGatewaySession(readFileSync(file, 'utf8').split(/\r?\n/), routeDTrials());
  console.log(
    'D routing, ECH, authenticated fallback, certificate rejection, challenge tunnel, 307 and managed writes passed.'
  );
}

export function checkGatewaySession(lines, plan) {
  const rows = plan.map((t) => ({ ...t, queries: [], hits: [], begun: false }));
  const byId = new Map(rows.map((t) => [t.id, t]));
  const questions = new Set();
  let next = 0;
  let done = false;
  for (const line of lines) {
    const [kind, id, ...data] = line.split(' ');
    if (kind === 'mark' && id === '0') {
      assert.equal(data[1], 'done');
      assert(!done && next === rows.length, 'Unexpected session end');
      done = true;
      continue;
    }
    if (!['mark', 'hit', 'dns', 'tls-stage'].includes(kind)) continue;
    const row = byId.get(Number(id));
    assert(row, 'Unknown case or missing write owner');
    const active = row === rows[next] && row.begun;
    if (kind === 'mark') {
      if (data[0]) {
        assert(row === rows[next] && !row.begun && row.run === data[0], 'Unexpected case or duplicate run');
        // The probe awaits each mark. Only a continuous route can reuse a
        // previous page's DNS evidence, never a later page's queries.
        if (rows[next - 1]?.mode !== row.mode) questions.clear();
        row.begun = true;
        row.features = data[4];
        assert(/^[01]{5}$/.test(row.features), row.run + ' invalid WebView features');
      } else {
        assert(active, 'Result outside its case');
        [row.outcome, row.ms, row.code] = data.slice(1, 4);
        // The managed page checks body transfer before its first fetch, so no DNS lookup is expected yet.
        if (row.purpose === 'credentials' && row.outcome === 'unsupported') {
          const [, cookieIntercept] = row.features;
          const reason =
            cookieIntercept === '0' ? 'WebView 缺少 Cookie 拦截能力（COOKIE_INTERCEPT）' : '受管请求正文转交不可用';
          assert.fail(`${row.run} unsupported，${reason}`);
        }
        if (row.mode !== 'cancel') assert(questions.has('portal.probe.test/65'), row.run + ' HTTPS RR');
        next++;
      }
    } else if (kind === 'tls-stage') {
      if (!active) continue;
      const stage = tlsStages.get(row.mode);
      assert(stage && data.length === 1 && data[0] === stage, row.run + ' unexpected TLS stage');
      assert(!row.stage && !row.hits.length, row.run + ' repeated or late TLS stage');
      for (const type of ['1', '65']) {
        assert(
          row.queries.some(([, host, kind]) => host === 'portal.probe.test' && kind === type),
          row.run + ' TLS stage before DoH address and HTTPS RR'
        );
      }
      row.stage = stage;
    } else if (kind === 'dns') {
      const [route, host, type] = data;
      assert.equal(route, row.mode, row.run + ' unexpected DoH endpoint');
      if (active) {
        if (route === 'dnsfail') assert.equal(data[3], '503', row.run + ' missing DoH failure status');
        row.queries.push(data);
        questions.add(host + '/' + type);
      }
    } else {
      const [conn, ech, host, method, path, exact, cookie, marker, origin, size, protocol, observed] = data;
      if (method === 'POST') {
        assert.equal(observed, id, 'Missing or mismatched write owner');
        assert(active, 'Write outside its trial');
      }
      assert(['true', 'false'].includes(ech));
      assert.equal(marker, 'false', 'Internal marker reached the site');
      if (active) assert(questions.has(host + '/1') && questions.has(host + '/65'), host + ' DoH address and HTTPS RR');
      row.hits.push({
        active,
        index: row.hits.length,
        conn,
        ech: ech === 'true',
        host,
        method,
        path,
        exact,
        cookie,
        origin,
        size: Number(size),
        protocol
      });
    }
  }
  assert(done && rows.every((r) => r.begun && r.outcome), 'Incomplete session or unsupported proxy');
  const features = rows[0].features;
  assert(
    rows.every((r) => r.features === features),
    'Provider changed during probe'
  );
  checkRouteD(rows, lines);
}

function checkRouteD(cases, lines) {
  const networks = lines.filter((line) => line.startsWith('route '));
  assert.equal(networks.length, 1, 'Missing or repeated route check');
  assert.match(networks[0], /^route (vpn true|(wifi|ethernet|cellular) false)$/);
  assert.equal(
    lines.filter((line) => /^identity [0-9]+$/.test(line)).length,
    0,
    'Unexpected online certificate enrollment'
  );
  if (import.meta.main) console.log('System network and forced DoH:', networks[0].slice(6));
  const portal = 'portal.probe.test';
  const challenge = 'files.peer.test';
  const exceptions = [challenge, 'sub.files.peer.test'];
  const normal = [portal, 'otherfiles.peer.test', 'files.peer.test.extra.test'];
  for (const sample of cases) {
    const { hits, page, mode, run, queries } = sample;
    const writes = new Set(hits.filter((hit) => !['GET', 'OPTIONS', 'HEAD'].includes(hit.method)));
    const receipts = (host, path, method) =>
      hits.filter((hit) => hit.host === host && hit.path === path && hit.method === method);
    function one(path, method = 'GET', host = portal) {
      const matches = receipts(host, path, method);
      assert.equal(matches.length, 1, [run, host, method, path].join(' '));
      assert(matches[0].active, run + ' late receipt ' + path);
      writes.delete(matches[0]);
      return matches[0];
    }
    assert(!hits.some((h) => h.path === '/cancelled' || h.path === '/cancel'), 'Canceled request reached the peer');
    if (mode === 'cancel') {
      assert.equal(sample.outcome, 'cancelled', run);
      assert(queries.length > 0, 'Cancellation did not overlap DNS');
      assert.equal(hits.length, 0, run);
      continue;
    }
    const stage = tlsStages.get(mode);
    if (stage) assert.equal(sample.stage, stage, run + ' missing TLS stage');
    if (mode === 'dnsfail') {
      for (const type of ['1', '65'])
        assert(
          queries.some(([, host, kind]) => host === portal && kind === type),
          run + ' missing DoH failure'
        );
    }
    if (mode === 'dnsfail' || (stage && mode !== 'fallback')) {
      assert.equal(sample.outcome, 'http-error', run + ' expected local 502');
      assert.equal(sample.code, '502', run + ' expected local 502');
      assert.equal(hits.length, 0, run + ' unexpected HTTP receipt');
      continue;
    }
    assert.equal(sample.outcome, 'ready', run);
    if (mode === 'fallback') {
      // The normal navigation checks below also require an active GET to the
      // original host/path, exact payload and ECHAccepted=false.
      assert.equal(sample.code, '0', run + ' unexpected error code');
      assert.equal(hits.length, 1, run + ' expected a unique GET');
      assert.equal(hits[0].size, 0, run + ' unexpected GET body');
    }
    if (mode === 'stall') {
      assert(lines.includes('stall-handshake ' + sample.id), 'Missing deliberate TLS stall');
      assert(/^\d+$/.test(sample.ms) && Number(sample.ms) < 8000, 'Missing or late stalled handshake timing');
      assert.equal(hits.length, 1, 'Unexpected HTTP replay after stalled TLS');
    }
    let navigation;
    if (page === 'parallel') {
      const pages = receipts(portal, '/parallel', 'GET');
      assert.equal(pages.length, 2);
      assert(
        pages.every((hit) => hit.active),
        'Late parallel page'
      );
      one('/one', 'POST');
      one('/two', 'POST');
    } else if (page !== 'submit') navigation = one('/' + page);
    if (page === 'ranges') one('/fragment');
    for (const h of hits) {
      assert(normal.includes(h.host) || exceptions.includes(h.host), 'Unexpected target');
      if (mode === 'http1') assert.equal(h.protocol, 'HTTP/1.1', run + ' must reach an HTTP/1.1-only origin');
      assert.equal(
        h.ech,
        ['accept', 'http1', 'slow', 'stall'].includes(mode) && normal.includes(h.host),
        run + ' ECH ' + h.host + h.path
      );
      assert.equal(h.exact, 'true', run + ' changed payload or missing redirect state');
      if (h.host !== portal) assert.equal(h.cookie, 'false', 'Cross-origin session leak');
      else if (page === 'suite' && h.method === 'POST') assert.equal(h.cookie, 'true', 'Session lost on ' + h.path);
    }
    if (page === 'submit') {
      const form = one('/form', 'POST');
      const landing = one('/landed');
      const prepare = one('/prepare');
      const write = one('/unreachable', 'POST');
      assert(
        form.index < landing.index && landing.index < prepare.index && prepare.index < write.index,
        'Expected managed form, landing, prepare then disconnect'
      );
      assert.equal(write.conn, prepare.conn, 'Managed POST did not use the prepared connection');
      assert.equal(write.origin, 'true');
      assert.equal(write.size, 9);
    } else if (page === 'chunked') {
      one('/parts');
    } else if (page === 'origins') {
      for (const host of [...exceptions, ...normal.slice(1)]) {
        one('/check', 'GET', host);
        assert(
          queries.some(([route, name, kind]) => route === mode && name === host && kind === '1'),
          host + ' DoH'
        );
      }
    } else if (page === 'auth') {
      const visit = one('/return', 'GET', challenge);
      const callback = one('/callback');
      assert(navigation.index < visit.index && visit.index < callback.index, 'Unexpected authorization redirect order');
      assert.equal(callback.cookie, 'true', 'Session lost on callback');
    } else if (page === 'start') {
      const next = one('/next');
      assert(navigation.index < next.index && next.index < one('/landed').index, 'Unexpected redirect order');
    } else if (page === 'forms' || page === 'files') {
      const form = one(page === 'forms' ? '/form' : '/file', 'POST');
      assert(form.index < one('/landed').index, 'Landing before submission');
    } else if (page === 'forms307') {
      const form = one('/form307', 'POST');
      const landing = one('/landed', 'POST');
      assert(form.index < landing.index, '307 landing before submission');
      assert.equal(landing.origin, 'true');
    } else if (page === 'suite') {
      for (const path of ['/asset.js', '/child', '/socket', '/worker.js', '/sw-fetch']) one(path);
      for (const path of ['/fetch', '/xhr', '/large', '/xhr-large', '/frame-fetch']) one(path, 'POST');
      assert(one('/write307', 'POST').index < one('/replayed', 'POST').index, '307 replay before original');
      assert(
        one('/cross', 'OPTIONS', challenge).index < one('/cross', 'POST', challenge).index,
        'POST before preflight'
      );
      assert(
        one('/denied', 'OPTIONS', challenge).index < one('/result-deny-yes').index,
        'Denial reported before preflight'
      );
      assert(!hits.some((h) => h.path === '/denied' && h.method === 'POST'), 'Preflight denial ignored');
      // Cancellation may win before receipt. At most one body can reach the peer.
      if (receipts(portal, '/abort', 'POST').length) one('/abort', 'POST');
      const received = one('/unreachable', 'POST');
      assert(received.origin === 'true' && received.size === 9, 'Unexpected browser POST');
      for (const name of [
        'fetch',
        'xhr',
        'large',
        'xhr-large',
        'cors',
        'iframe',
        'subresource',
        'socket',
        'worker',
        'abort',
        'redirect307',
        'disconnect'
      ])
        one('/result-' + name + '-yes');
      const reset = one('/reset', 'POST');
      const recovered = one('/result-reset-yes');
      assert(reset.index < recovered.index, 'Recovery before reset');
      assert.equal(recovered.conn, reset.conn, 'One reset broke the entire connection');
      const stream = one('/stream', 'POST');
      assert.equal(stream.size, 9);
      // The server logs the upload only after reading the suffix. The browser
      // waits for the prefix acknowledgement before sending that suffix.
      assert(
        one('/stream-progress').index < stream.index && stream.index < one('/result-stream-yes').index,
        'Invalid stream progress order'
      );
      assert(!hits.some((h) => /^\/result-.*-no$/.test(h.path)), 'Unexpected browser failure');
      if (import.meta.main) console.log('Streaming upload prefix observed before completion. Stream reset isolated.');
    }
    for (const write of writes) assert.fail(`${run} unexpected write ${write.host} ${write.method} ${write.path}`);
  }
  if (import.meta.main) console.log(cases.length, 'cases. Disconnect receipts: managed=1, browser=1');
}

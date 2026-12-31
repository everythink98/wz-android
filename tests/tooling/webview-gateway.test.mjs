import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { routeDTrials } from '../../dev/webview-gateway-proof/cases.mjs';
import { checkGatewaySession } from '../live/webview-gateway.mjs';

const plan = routeDTrials().filter((trial) => ['browser-forms-accept', 'browser-files-accept'].includes(trial.run));
const [forms, files] = plan;
const hit = (trial, method, path, owner = trial.id, peer = 'true portal.probe.test', session = false, size = 9) =>
  `hit ${owner} 1 ${peer} ${method} ${path} true ${session} false true ${size} HTTP/2.0 ${trial.id}`;
const begin = (trial, features = '11111') => `mark ${trial.id} ${trial.run}  0 0 ${features} false`;
const ready = (trial) => `mark ${trial.id}  ready 42 0  false`;
const dns = (trial, host = 'portal.probe.test') =>
  [1, 65].map((type) => `dns ${trial.id} ${trial.mode} ${host} ${type}`);
const done = ['route wifi false', 'mark 0  done 0 0  false'];

const failed = (trial, code = 502, event = 'http-error') => `mark ${trial.id}  ${event} 42 ${code}  false`;

test('a DNS failure requires failed address and HTTPS lookups, a local 502 and no origin receipt', () => {
  const trial = routeDTrials().find((entry) => entry.mode === 'dnsfail');
  const [address, https] = dns(trial).map((query) => query + ' 503');
  const check = (...lines) => checkGatewaySession([begin(trial), ...lines, ...done], [trial]);
  check(address, https, failed(trial));
  assert.throws(() => check(https, failed(trial)), /DoH failure/);
  assert.throws(() => check(address, failed(trial)), /HTTPS RR/);
  assert.throws(() => check(...dns(trial), failed(trial)), /DoH failure/);
  assert.throws(() => check(address, https.replace('503', '200'), failed(trial)), /DoH failure/);
  assert.throws(() => check(address, https, failed(trial, 503)), /local 502/);
  assert.throws(() => check(address, https, failed(trial, 502, 'load-error')), /local 502/);
  assert.throws(() => check(address, https, hit(trial, 'GET', '/ready'), failed(trial)), /unexpected HTTP receipt/);
});

for (const [mode, stage] of [
  ['reject', 'rejected-ech-untrusted'],
  ['cert', 'wrong-host'],
  ['reflected', 'untrusted-leaf']
]) {
  test(`${mode} requires the peer's matching TLS challenge after DNS and before the failed result`, () => {
    const trial = routeDTrials().find((entry) => entry.mode === mode);
    const start = begin(trial);
    const [address, https] = dns(trial);
    const challenge = `tls-stage ${trial.id} ${stage}`;
    const result = failed(trial);
    const check = (...lines) => checkGatewaySession([...lines, ...done], [trial]);
    check(start, address, https, challenge, result);
    assert.throws(() => check(start, https, result), /missing TLS stage/);
    assert.throws(() => check(start, address, https, result), /missing TLS stage/);
    assert.throws(() => check(start, https, challenge, address, result), /before DoH/);
    assert.throws(() => check(start, address, https, result, challenge), /missing TLS stage/);
    assert.throws(
      () => check(start, address, https, `tls-stage ${trial.id} rejected-ech-trusted`, result),
      /unexpected TLS stage/
    );
    for (const outcome of [ready(trial), failed(trial, 503), failed(trial, -2, 'load-error')])
      assert.throws(() => check(start, address, https, challenge, outcome), /local 502/);
    assert.throws(
      () => check(start, address, https, challenge, hit(trial, 'GET', '/ready'), result),
      /unexpected HTTP receipt/
    );
  });
}

test('authenticated fallback requires one ordinary site GET after a trusted outer rejection', () => {
  const trial = routeDTrials().find((entry) => entry.mode === 'fallback');
  const start = [begin(trial), ...dns(trial)];
  const challenge = `tls-stage ${trial.id} rejected-ech-trusted`;
  const get = hit(trial, 'GET', '/ready', trial.id, 'false portal.probe.test', false, 0);
  const result = ready(trial);
  const check = (...events) => checkGatewaySession([...start, ...events, ...done], [trial]);
  check(challenge, get, result);
  assert.throws(() => check(get, result), /missing TLS stage/);
  assert.throws(() => check(challenge.replace('trusted', 'untrusted'), get, result), /unexpected TLS stage/);
  assert.throws(() => check(get, challenge, result), /late TLS stage/);
  assert.throws(() => check(challenge, challenge, get, result), /repeated/);
  assert.throws(() => check(challenge, failed(trial)), /fallback/);
  assert.throws(() => check(challenge, result), /unique GET/);
  assert.throws(() => check(challenge, get, get, result), /unique GET/);
  assert.throws(() => check(challenge, get, result, get), /unique GET/);
  assert.throws(() => check(challenge, get.replace('false portal', 'true portal'), result), /ECH/);
  assert.throws(() => check(challenge, get.replace('GET', 'POST'), result), /GET/);
  assert.throws(() => check(challenge, get.replace('/ready', '/other'), result), /GET/);
  assert.throws(() => check(challenge, get.replace('0 HTTP', '1 HTTP'), result), /GET/);
});

test('a challenge belonging to another trial cannot establish a TLS failure', () => {
  const [reject, cert] = routeDTrials().filter((trial) => ['reject', 'cert'].includes(trial.mode));
  const lines = [
    begin(reject),
    ...dns(reject),
    `tls-stage ${reject.id} rejected-ech-untrusted`,
    failed(reject),
    begin(cert),
    ...dns(cert),
    `tls-stage ${reject.id} wrong-host`,
    failed(cert),
    ...done
  ];
  assert.throws(() => checkGatewaySession(lines, [reject, cert]), /missing TLS stage/);
});

function verify(extra = [], replacement = hit(forms, 'POST', '/form'), upload = hit(files, 'POST', '/file')) {
  const lines = plan.flatMap((trial) => [
    begin(trial),
    ...dns(trial),
    hit(trial, 'GET', '/' + trial.page),
    ...(trial === forms ? [replacement] : [...extra, upload]),
    hit(trial, 'GET', '/landed'),
    ready(trial)
  ]);
  checkGatewaySession([...lines, ...done], plan);
}

const [read, range] = routeDTrials().filter((trial) =>
  ['browser-ready-accept', 'browser-ranges-accept'].includes(trial.run)
);
const page = [begin(read), ...dns(read), hit(read, 'GET', '/ready'), ready(read)];
const ranges = [begin(range), hit(range, 'GET', '/ranges'), hit(range, 'GET', '/fragment'), ready(range)];

test('keeps the same route cache across pages and allows an incidental late favicon', () => {
  checkGatewaySession([...page, hit(read, 'GET', '/favicon.ico'), ...ranges, ...done], [read, range]);
});

test('rejects a session ending before the last read result', () => {
  assert.throws(() => checkGatewaySession([...page.slice(0, -1), ...done, ready(read)], [read]), /session/);
});

test('does not attribute DNS to pages in a different order from the run', () => {
  assert.throws(() => checkGatewaySession([...ranges, ...page, ...done], [read, range]), /case/);
});

test('a DNS receipt after the first HTTP receipt cannot establish that request’s route', () => {
  const lines = [begin(read), hit(read, 'GET', '/ready'), ...dns(read), ready(read), ...done];
  assert.throws(() => checkGatewaySession(lines, [read]), /DoH/);
});

test('an unsupported managed submission fails before DNS and only names a confirmed missing feature', () => {
  const trial = routeDTrials().find((entry) => entry.purpose === 'credentials');
  const check = (features, ...events) => checkGatewaySession([begin(trial, features), ...events, ...done], [trial]);
  const unsupported = failed(trial, 0, 'unsupported');
  assert.throws(() => check('10111', unsupported), /unsupported.*COOKIE_INTERCEPT/);
  assert.throws(() => check('10', unsupported), /invalid WebView features/);
  assert.throws(
    () => check('11111', ...dns(trial), unsupported),
    (error) => {
      assert.match(error.message, /unsupported/);
      assert.doesNotMatch(error.message, /COOKIE_INTERCEPT/);
      return true;
    }
  );
  assert.throws(() => check('10111', ready(trial)), /HTTPS RR/);
});

test('a managed disconnect must follow the preparation GET on its own connection', () => {
  const trial = routeDTrials().find((entry) => entry.run === 'credentials-submit-accept');
  const start = [begin(trial), ...dns(trial), hit(trial, 'POST', '/form'), hit(trial, 'GET', '/landed')];
  const prepare = hit(trial, 'GET', '/prepare');
  const write = hit(trial, 'POST', '/unreachable');
  checkGatewaySession([...start, prepare, write, ready(trial), ...done], [trial]);
  assert.throws(() => checkGatewaySession([...start, write, prepare, ready(trial), ...done], [trial]), /prepare/);
});

test('parallel windows may finish in either order without waiting for the other page to load', () => {
  const trial = routeDTrials().find((entry) => entry.run === 'browser-parallel-accept');
  const load = hit(trial, 'GET', '/parallel');
  const one = hit(trial, 'POST', '/one');
  const two = hit(trial, 'POST', '/two');
  for (const hits of [
    [load, two, load, one],
    [load, load, one, two]
  ]) {
    checkGatewaySession([begin(trial), ...dns(trial).reverse(), ...hits, ready(trial), ...done], [trial]);
  }
});

test('a cached route cannot supply the next endpoint, nor can a late query prove cancellation overlap', () => {
  const slow = routeDTrials().find((entry) => entry.run === 'browser-ready-slow');
  const next = [begin(slow), hit(slow, 'GET', '/ready'), ready(slow)];
  assert.throws(() => checkGatewaySession([...page, ...next, ...done], [read, slow]), /DoH/);
  const cancel = routeDTrials().find((entry) => entry.run === 'browser-cancel-cancel');
  const stopped = `mark ${cancel.id}  cancelled 550 0  false`;
  checkGatewaySession([begin(cancel), ...dns(cancel), stopped, ...done], [cancel]);
  assert.throws(() => checkGatewaySession([begin(cancel), stopped, ...dns(cancel), ...done], [cancel]), /overlap/);
});

test('a 307 must receive the original form before its redirected POST', () => {
  const trial = routeDTrials().find((entry) => entry.run === 'browser-forms307-accept');
  const start = [begin(trial), ...dns(trial), hit(trial, 'GET', '/forms307')];
  const form = hit(trial, 'POST', '/form307');
  const landing = hit(trial, 'POST', '/landed');
  checkGatewaySession([...start, form, landing, ready(trial), ...done], [trial]);
  assert.throws(() => checkGatewaySession([...start, landing, form, ready(trial), ...done], [trial]), /307/);
});

test('the first handshake stall needs measured, nonnegative milliseconds below the deadline', () => {
  const trial = routeDTrials().find((entry) => entry.mode === 'stall');
  const check = (ms) =>
    checkGatewaySession(
      [
        begin(trial),
        ...dns(trial),
        `stall-handshake ${trial.id}`,
        hit(trial, 'GET', '/ready'),
        `mark ${trial.id}  ready ${ms} 0  false`,
        ...done
      ],
      [trial]
    );
  for (const ms of ['0', '7999']) check(ms);
  for (const ms of ['', '-1', '1.5', '8000']) assert.throws(() => check(ms), /handshake/);
});

for (const trial of routeDTrials().filter(({ page }) => page === 'auth' || page === 'start')) {
  test(`${trial.run} requires all redirect hops in order`, () => {
    const auth = trial.page === 'auth';
    const first = hit(trial, 'GET', '/' + trial.page);
    const middle = auth ? hit(trial, 'GET', '/return', trial.id, 'false files.peer.test') : hit(trial, 'GET', '/next');
    const last = auth ? hit(trial, 'GET', '/callback', trial.id, undefined, true) : hit(trial, 'GET', '/landed');
    const check = (...hops) =>
      checkGatewaySession(
        [begin(trial), ...dns(trial), ...(auth ? dns(trial, 'files.peer.test') : []), ...hops, ready(trial), ...done],
        [trial]
      );
    check(first, hit(trial, 'GET', '/favicon.ico'), middle, last);
    assert.throws(() => check(first, last, middle), /redirect/);
    assert.throws(() => check(middle, first, last), /redirect/);
    if (auth) assert.throws(() => check(first, middle, hit(trial, 'GET', '/callback')), /Session/);
  });
}

test('checks the session, preflights and order of browser suite receipts', () => {
  const trial = routeDTrials().find((entry) => entry.run === 'browser-suite-accept');
  const get = (name) => hit(trial, 'GET', '/' + name);
  const post = (name) => hit(trial, 'POST', '/' + name, trial.id, undefined, true);
  const denied = hit(trial, 'OPTIONS', '/denied', trial.id, 'false files.peer.test');
  const uploads = ['fetch', 'xhr', 'large', 'xhr-large', 'frame-fetch', 'write307', 'replayed', 'reset', 'unreachable'];
  const start = [
    begin(trial),
    ...dns(trial),
    ...dns(trial, 'files.peer.test'),
    ...['suite', 'asset.js', 'child', 'socket', 'worker.js', 'sw-fetch'].map(get),
    ...uploads.map(post),
    ...['OPTIONS', 'POST'].map((method) => hit(trial, method, '/cross', trial.id, 'false files.peer.test')),
    denied
  ];
  const results =
    'fetch xhr large xhr-large cors deny iframe subresource socket worker abort redirect307 disconnect reset stream'
      .split(' ')
      .map((name) => get('result-' + name + '-yes'));
  const finish = [...results, ready(trial), ...done];
  const lines = [...start, get('stream-progress'), post('stream'), ...finish];
  checkGatewaySession(lines, [trial]);
  for (const name of [...uploads, 'stream']) {
    const missing = lines.with(lines.indexOf(post(name)), hit(trial, 'POST', '/' + name));
    assert.throws(() => checkGatewaySession(missing, [trial]), /Session/);
  }
  const withDenial = (...receipts) =>
    checkGatewaySession(lines.toSpliced(lines.indexOf(denied), 1, ...receipts), [trial]);
  assert.throws(() => withDenial(), /OPTIONS \/denied/);
  assert.throws(() => withDenial(denied, denied), /OPTIONS \/denied/);
  assert.throws(() => withDenial(denied, hit(trial, 'POST', '/denied', trial.id, 'false files.peer.test')), /denial/);
  for (const [first, second, reason] of [
    [denied, get('result-deny-yes'), /preflight/],
    [post('write307'), post('replayed'), /307/],
    [post('reset'), get('result-reset-yes'), /reset/],
    [
      hit(trial, 'OPTIONS', '/cross', trial.id, 'false files.peer.test'),
      hit(trial, 'POST', '/cross', trial.id, 'false files.peer.test'),
      /preflight/
    ]
  ]) {
    const reversed = [...lines];
    reversed[lines.indexOf(first)] = second;
    reversed[lines.indexOf(second)] = first;
    assert.throws(() => checkGatewaySession(reversed, [trial]), reason);
  }
  assert.throws(
    () => checkGatewaySession([...start, post('stream'), get('stream-progress'), ...finish], [trial]),
    /stream/
  );
});

test('rejects duplicate and late writes across consecutive gateway pages on one route', () => {
  verify([hit(files, 'GET', '/favicon.ico')]);
  assert.throws(() => verify([hit(files, 'POST', '/form', forms.id)]), /owner/);
  assert.throws(() => verify([hit(forms, 'POST', '/form')]), /outside/);
  assert.throws(() => verify([hit(files, 'POST', '/form')]), /unexpected write/);
  assert.throws(() => verify([hit(files, 'POST', '/unreachable')]), /unexpected write/);
  assert.throws(() => verify([hit(files, 'POST', '/file')]), /POST \/file/);
  const invalidUpload = hit(files, 'POST', '/file').replace('/file true', '/file false');
  assert.throws(() => verify([], undefined, invalidUpload), /changed payload/);
  assert.throws(() => verify([], hit(forms, 'POST', '/form', 0)), /owner/);
  assert.throws(() => verify([], hit(forms, 'GET', '/form')), /POST \/form/);
});

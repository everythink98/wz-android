import { expect, it } from 'vitest';
import { isCloudflareChallengeResponse } from './cloudflareChallenge';

it('requires the complete mitigation header value to identify a challenge by headers alone', () => {
  const response = (value: string) => ({ status: 403, headers: new Headers({ 'CF-Mitigated': value }) });
  expect(isCloudflareChallengeResponse(response(' Challenge '))).toBe(true);
  expect(isCloudflareChallengeResponse(response('not-a-challenge'))).toBe(false);
});

function isChallengePage(bodyText: string, options: { embeddedTurnstile?: boolean } = {}) {
  return isCloudflareChallengeResponse({
    status: 200,
    headers: new Headers({ 'content-type': 'text/html' }),
    bodyText,
    ...options
  });
}

it.each(['请稍候', 'Just a moment', '正在检查上次的结果'])(
  'ignores a passive detection script in an article titled %s',
  (title) => {
    const article = `<title>${title}</title><article>正常文章</article><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>`;
    expect(isChallengePage(article)).toBe(false);
  }
);

it('recognizes a challenge form on its own', () => {
  expect(isChallengePage('<form id="challenge-form" action="/cdn-cgi/challenge"></form>')).toBe(true);
});

it('ignores an embedded Turnstile without scripts while retaining separate challenge forms', () => {
  const login = '<form name="login"><div class="cf-turnstile"></div></form>';
  const embedded = { embeddedTurnstile: true };
  expect(isChallengePage(login)).toBe(true);
  expect(isChallengePage(login, embedded)).toBe(false);
  expect(isChallengePage(login + '<form id="challenge-form"></form>', embedded)).toBe(true);
});

it('keeps article text between two ordinary scripts out of challenge recognition', () => {
  const response = { status: 200, headers: new Headers({ 'Content-Type': 'text/html' }) };
  expect(
    isCloudflareChallengeResponse({
      ...response,
      bodyText: '<script>start()</script><p>Documentation mentioning cf_chl_ values</p><script>end()</script>'
    })
  ).toBe(false);
  expect(isCloudflareChallengeResponse({ ...response, bodyText: '<script>window._cf_chl_opt = {}</script>' })).toBe(
    true
  );
});

it('reads inert JSON preload text as article data and keeps executable challenge scripts detectable', () => {
  const page =
    '<script id="data-preloaded" type="application/json">{"title":"cf_chl_ documentation"}</script><p>Article</p>';
  expect(isChallengePage(page)).toBe(false);
  const renderedExample =
    '<script type="application/json">' +
    JSON.stringify({ example: "<div class='challenge-form'>HTML example</div>" }) +
    '</script>';
  expect(isChallengePage(renderedExample)).toBe(false);
  expect(isChallengePage(page + '<script type="module">window._cf_chl_opt={}</script>')).toBe(true);
});

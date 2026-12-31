import { describe, expect, it } from 'vitest';
import { rejectUnauthorizedResponse } from './forumAuthorization';
import { textFetcher } from '../../tests/helpers/textFetcher';
import { htmlResponse, withResponseUrl } from '../../tests/helpers/jsonResponse';
import { yaohuoLoginWithTurnstile } from '../../tests/helpers/yaohuoLogin';

describe('forum authorization responses', () => {
  it('rejects a raw HTTP 401 only for the request forum origin', async () => {
    const forumUrl = 'https://www.nodeseek.com/api/issue-42';
    const unauthorized = rejectUnauthorizedResponse('nodeseek', textFetcher('<html>login</html>', { status: 401 }));

    await expect(unauthorized(forumUrl)).rejects.toMatchObject({
      status: 401,
      reason: 'http-401'
    });

    for (const [url, status] of [
      ['https://api.nodeimage.com/api/upload', 401],
      ['https://www.nodeseek.com.example.test/api', 401],
      [forumUrl, 403],
      [forumUrl, 429]
    ] as const) {
      const response = new Response('', { status });
      await expect(rejectUnauthorizedResponse('nodeseek', async () => response)(url)).resolves.toBe(response);
    }
  });

  it('recognizes the Yaohuo login document behind a 401 without masking challenge evidence', async () => {
    const input = 'https://www.yaohuo.me/bbs/usersuggest.aspx';
    const loginUrl = 'https://www.yaohuo.me/WapLogin.aspx?back=%2Fbbs%2F&SiteID=1000';
    const classify = (responseUrl: string, extra = '', form = yaohuoLoginWithTurnstile) =>
      rejectUnauthorizedResponse('yaohuo', async () =>
        withResponseUrl(htmlResponse(form + extra, { status: 401 }), responseUrl)
      )(input);
    await expect(classify(loginUrl)).rejects.toMatchObject({ reason: 'http-401' });
    const formatted = yaohuoLoginWithTurnstile.replace('<input', '<pre><input').replace('<div', '</pre><div');
    await expect(classify(loginUrl, '', formatted)).rejects.toMatchObject({ reason: 'http-401' });
    await expect(classify(input)).resolves.toMatchObject({ status: 401 });
    await expect(classify(loginUrl, '<script>window._cf_chl_opt={}</script>')).resolves.toMatchObject({
      status: 401
    });
  });

  it.each([
    ['<script>const sample="window._cf_chl_opt";</script>', false],
    ['<script>const sample=/window._cf_chl_opt/;</script>', false],
    ['<script>/* init */ window /* detect */ ._cf_chl_opt={}</script>', true],
    ['<pre><script>window._cf_chl_opt={}</script></pre>', true],
    ['<script>/* window._cf_chl_opt={} */</script>', false],
    ['<script>// window._cf_chl_opt={}\nstart()</script>', false],
    ['<form id="challenge-form"></form>', true],
    ['<form id = "challenge-form"></form>', true],
    ['<form id=challenge-form></form>', true],
    ['<form id="challenge&#45;form"></form>', true],
    ['<form id="ch&#97;llenge-form"></form>', true],
    ['<textarea><form id="challenge-form"></form></textarea>', false],
    ['<template><form id="challenge-form"></form></template>', false],
    ['<form id="not-a-challenge-form-example"></form>', false],
    ['<div class="cf-turnstile"><input type="hidden" name="cf-turnstile-response"></div>', false],
    ['<!-- <form id="challenge-form"></form> -->', false],
    ['<!-- <form id="challenge-form"></form> --><script></script>', false],
    ['<div data-id="challenge-form"></div>', false]
  ] as const)(
    'uses only real Yaohuo challenge elements in a login 401 with %s (ACCOUNT-01)',
    async (extra, challenge) => {
      const url = 'https://www.yaohuo.me/waplogin.aspx?siteid=1000';
      const login =
        '<form name="login" method="post"><input id="logname" name="logname"><input id="password" name="logpass"></form>';
      const response = withResponseUrl(htmlResponse(login + extra, { status: 401 }), url);
      const result = rejectUnauthorizedResponse('yaohuo', async () => response)(url);
      if (challenge) await expect(result).resolves.toBe(response);
      else await expect(result).rejects.toMatchObject({ reason: 'http-401', status: 401 });
    }
  );
});

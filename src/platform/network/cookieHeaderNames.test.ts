import { describe, expect, it } from 'vitest';
import { cookieNamesFromHeader, summarizeCookieHeader } from './cookieHeaderNames';

describe('Cookie header diagnostics', () => {
  it('returns only unique names and never values', () => {
    const names = cookieNamesFromHeader(
      'session=private-value; cf_clearance=private-clearance; session=new-value; empty='
    );

    expect(names).toEqual(['cf_clearance', 'session']);
  });

  it('reports only names, including forum session cookies, without inferring identity', () => {
    expect(
      summarizeCookieHeader(
        'sidyaohuo=private; ASP.NET_SessionId=private-session; session=private; cf_clearance=private; unrecognized=value'
      )
    ).toStrictEqual({
      count: 5,
      names: ['ASP.NET_SessionId', 'cf_clearance', 'session', 'sidyaohuo', 'unrecognized']
    });
  });
});

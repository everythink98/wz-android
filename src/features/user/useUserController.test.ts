import { describe, expect, it } from 'vitest';
import { userSourceRecoveryTarget } from './useUserController';

describe('user query helpers', () => {
  it('routes verification and login recovery by source', () => {
    expect(
      userSourceRecoveryTarget('linuxdo', {
        kind: 'verification-required',
        message: '需要验证'
      })
    ).toBe('linuxdo-verification');
    expect(
      userSourceRecoveryTarget('yaohuo', {
        kind: 'login-expired',
        message: '登录失效'
      })
    ).toBe('yaohuo-login');
    expect(userSourceRecoveryTarget('yaohuo', { kind: 'verification-required', message: '网站验证' })).toBe(
      'yaohuo-verification'
    );
    expect(
      userSourceRecoveryTarget('yaohuo', {
        kind: 'ordinary',
        message: '请求超时'
      })
    ).toBeNull();
  });
});

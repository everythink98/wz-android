import { describe, expect, it } from 'vitest';
import {
  linuxDoVerificationNavigationMessage,
  siteReadVerificationRequired,
  sourceErrorFromUnknown,
  sourceReadAction,
  yaohuoErrorRequiresLoginPanel
} from './sourceErrors';

describe('source error navigation helpers', () => {
  it('preserves structured messages through repeated error projection', () => {
    const error = Object.assign(new Error('请求受限'), { status: 429 });
    const projected = sourceErrorFromUnknown('linuxdo', error);
    expect(projected).toEqual({ kind: 'ordinary', message: '请求受限' });
    expect(sourceErrorFromUnknown('linuxdo', projected)).toEqual(projected);
  });
  it.each(['nodeseek', 'yaohuo'] as const)('offers %s verification only for challenged single-site reads', (source) => {
    const error = sourceErrorFromUnknown(source, { reason: 'cloudflare' });
    expect(siteReadVerificationRequired('all', error)).toBe(false);
    expect(siteReadVerificationRequired(source, error)).toBe(true);
    expect(siteReadVerificationRequired(source, { status: 403 })).toBe(false);
  });

  it('auto-opens linux.do verification for aggregate and single-source feeds', () => {
    const errors = {
      linuxdo: {
        kind: 'verification-required' as const,
        message: 'linux.do 需要验证',
        reason: 'cloudflare',
        verificationRequired: true
      }
    };

    expect(linuxDoVerificationNavigationMessage('all', errors)).toBe('linux.do 需要验证');
    expect(linuxDoVerificationNavigationMessage('linuxdo', errors)).toBe('linux.do 需要验证');
    expect(linuxDoVerificationNavigationMessage('nodeseek', errors)).toBe('');
  });

  it('does not auto-open linux.do verification for ordinary single-source errors', () => {
    const errors = {
      linuxdo: sourceErrorFromUnknown('linuxdo', new Error('linux.do 网络失败'))
    };

    expect(linuxDoVerificationNavigationMessage('linuxdo', errors)).toBe('');
  });

  it('classifies login, verification, and permission failures without flattening them', () => {
    const expired = Object.assign(new Error('妖火登录已失效，请重新登录。'), {
      loginRequired: true,
      reason: 'expired'
    });
    const verification = Object.assign(new Error('NodeSeek 需要完成 Cloudflare 验证'), {
      source: 'nodeseek',
      reason: 'cloudflare'
    });
    const permission = Object.assign(new Error('权限不足'), {
      status: 403
    });

    expect(sourceErrorFromUnknown('yaohuo', expired)).toMatchObject({
      kind: 'login-expired',
      loginRequired: true
    });
    expect(sourceErrorFromUnknown('nodeseek', verification)).toMatchObject({
      kind: 'verification-required',
      verificationRequired: true
    });
    expect(sourceErrorFromUnknown('linuxdo', permission)).toMatchObject({
      kind: 'permission-denied'
    });
    expect(sourceErrorFromUnknown('v2ex', new Error('network')).kind).toBe('ordinary');
  });

  it('keeps Yaohuo verification separate from password login', () => {
    const verification = sourceErrorFromUnknown(
      'yaohuo',
      Object.assign(new Error('妖火需要完成访问验证'), {
        loginRequired: true,
        reason: 'verification'
      })
    );

    expect(verification.kind).toBe('verification-required');
    expect(yaohuoErrorRequiresLoginPanel(verification)).toBe(false);
    expect(sourceReadAction('yaohuo', verification)).toEqual({
      type: 'verify',
      source: 'yaohuo',
      message: verification.message
    });
    expect(sourceReadAction('yaohuo', { kind: 'login-expired', message: '登录失效' })).toEqual({
      type: 'login',
      source: 'yaohuo',
      message: '登录失效'
    });
    expect(sourceReadAction('yaohuo', { kind: 'ordinary', message: '网络失败' })).toBeNull();
    expect(yaohuoErrorRequiresLoginPanel({ kind: 'ordinary', message: '网络失败' })).toBe(false);
  });

  it.each(['linuxdo', 'nodeseek'] as const)('keeps %s verification scoped to its original site', (source) => {
    const challenge = { kind: 'verification-required' as const, message: '需要验证' };
    expect(sourceReadAction(source, challenge)).toEqual({ type: 'verify', source, message: '需要验证' });
    expect(sourceReadAction(source, { kind: 'login-expired', message: '登录失效' })).toBeNull();
    expect(sourceReadAction('v2ex', challenge)).toBeNull();
  });
});

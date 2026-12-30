import { describe, expect, it } from 'vitest';
import { RequestTimeoutError } from '@/platform/network/request';
import {
  siteReadVerificationRequired,
  sourceErrorFromUnknown,
  sourceReadAction,
  sourceReadRecoveryOutcome,
  yaohuoErrorRequiresLoginPanel
} from './sourceErrors';

describe('source error navigation helpers', () => {
  it('preserves read interruptions across projections without promoting business errors', () => {
    const failed = new TypeError('Network request failed');
    const failure = sourceErrorFromUnknown('v2ex', failed);
    expect(failure).toMatchObject({ kind: 'ordinary', reason: 'network_error' });
    expect(sourceErrorFromUnknown('v2ex', failure)).toEqual(failure);
    expect(sourceErrorFromUnknown('yaohuo', new RequestTimeoutError()).reason).toBe('timeout');
    expect(sourceErrorFromUnknown('v2ex', new Error(failed.message)).reason).toBeUndefined();
    expect(sourceErrorFromUnknown('linuxdo', Object.assign(failed, { reason: 'cloudflare' })).reason).toBe(
      'cloudflare'
    );
  });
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

  it.each([undefined, 'ordinary', 'login-required'])(
    'keeps a NodeSeek challenge actionable despite kind=%s',
    (kind) => {
      const challenge = {
        source: 'nodeseek',
        message: '验证',
        reason: 'cloudflare',
        kind,
        retryable: true,
        loginRequired: true
      };
      const error = sourceErrorFromUnknown('nodeseek', challenge);
      expect(error).toEqual({
        kind: 'verification-required',
        message: '验证',
        reason: 'cloudflare',
        verificationRequired: true
      });
      expect(siteReadVerificationRequired('nodeseek', challenge)).toBe(true);
      expect(sourceReadRecoveryOutcome('nodeseek', challenge)).toBe('verification-required');
      expect(sourceErrorFromUnknown('nodeseek', error)).toEqual(error);
      expect(sourceReadAction('nodeseek', error)).toMatchObject({ type: 'verify' });
    }
  );

  it('does not override ordinary errors outside the matching NodeSeek challenge', () => {
    const ordinary = { kind: 'ordinary', reason: 'cloudflare', source: 'linuxdo' };
    expect(sourceErrorFromUnknown('linuxdo', ordinary).kind).toBe('ordinary');
    expect(siteReadVerificationRequired('nodeseek', ordinary)).toBe(false);
    expect(siteReadVerificationRequired('yaohuo', { ...ordinary, source: 'nodeseek' })).toBe(false);
  });

  it('chooses recovery without coercing an error payload to display text', () => {
    const challenge = { __proto__: null, source: 'nodeseek', reason: 'cloudflare', kind: 'ordinary' };
    expect(siteReadVerificationRequired('nodeseek', challenge)).toBe(true);
    expect(sourceReadRecoveryOutcome('nodeseek', challenge)).toBe('verification-required');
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

import { describe, expect, it } from 'vitest';
import { isStorePaymentUrl, parseStoreLink } from './store';

describe('LD 士多论坛链接', () => {
  it('把只读目的地转换为站内导航，保留查询、分类及跨站商家身份', () => {
    expect(parseStoreLink('https://ldcstore.com/')).toEqual({ kind: 'catalog' });
    expect(parseStoreLink('https://ldcstore.com/search?q=USB+%E7%BA%BF')).toEqual({ kind: 'catalog', query: 'USB 线' });
    expect(parseStoreLink('https://ldcstore.com/category/%E5%B7%A5%E5%85%B7')).toEqual({
      kind: 'catalog',
      categoryName: '工具'
    });
    expect(parseStoreLink('https://ldcstore.com/product/8721?from=topic#comment')).toEqual({
      kind: 'product',
      productId: '8721'
    });
    expect(parseStoreLink('https://ldcstore.com/merchant/alice?site=linux.do&userId=57')).toEqual({
      kind: 'merchant',
      merchant: { username: 'alice', site: 'linux.do', userId: '57' }
    });
    expect(parseStoreLink('https://ldcstore.com/coupon/ab_X-1')).toEqual({ kind: 'coupon', token: 'ab_X-1' });
  });
  it.each([
    'http://ldcstore.com/product/72',
    'https://ldcstore.com.example.org/product/72',
    'https://alice@ldcstore.com/product/1',
    'https://ldcstore.com/product/1%2F2',
    'https://ldcstore.com/product/0',
    'https://ldcstore.com/checkout/72',
    'https://ldcstore.com/auth/callback',
    'https://ldcstore.com/order/72',
    'https://ldcstore.com/merchant/%E0%A4',
    'https://ldcstore.com/category/%00'
  ])('外部链接无法发起身份或订单操作 %s', (url) => {
    expect(parseStoreLink(url)).toBeUndefined();
  });
  it('仅允许 HTTPS 官方收银台，不接受用户信息或目标主机混淆', () => {
    expect(isStorePaymentUrl('https://credit.linux.do/epay/pay')).toBe(true);
    for (const url of [
      'http://credit.linux.do',
      'https://credit.linux.do.evil.test/',
      'https://user@credit.linux.do/',
      'https://credit.linux.do:9999/',
      'https://credit.linux.do\\@example.org/'
    ])
      expect(isStorePaymentUrl(url)).toBe(false);
  });
});

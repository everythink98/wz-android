import { describe, expect, it, jest } from '@jest/globals';
import { QueryClientProvider } from '@tanstack/react-query';
import { appQueryClient } from '@/platform/query/serverState';
import { render } from '../../../render';
import { storeVisualScenarios } from './manifest';

jest.mock('react-native-webview', () => require('../../../webViewMock').createWebViewMock({ testID: 'mock-webview' }));

describe('store visual scenarios', () => {
  it.each([
    ['store.catalog', '已售罄', ['STORE-01']],
    ['store.product', '设置提醒很方便。', ['STORE-01']],
    ['store.personal', '我的收藏', ['STORE-02', 'STORE-03']],
    ['store.checkout', '金额明细', ['STORE-04']],
    ['store.orders', '订单待核对', ['STORE-04']],
    ['store.order-detail', 'DEMO-01', ['STORE-04']],
    ['store.favorites', '桌面专注时钟 · 自定义主题与多设备同步', ['STORE-03']],
    ['store.coupons', '专注时钟优惠券', ['STORE-03']],
    ['store.messages', '专注时钟已补货', ['STORE-03']]
  ] as const)('renders %s with its assigned capabilities and preview data', async (id, content, capabilities) => {
    const scene = storeVisualScenarios.find((entry) => entry.id === id);
    if (scene?.kind !== 'rendered') throw new Error(`Missing store scene ${id}`);
    expect(scene.capabilityIds).toEqual(capabilities);
    const view = await render(<QueryClientProvider client={appQueryClient}>{scene.render()}</QueryClientProvider>);
    expect(await view.findByText(content)).toBeVisible();
    expect(view.queryByTestId('mock-webview', { includeHiddenElements: true })).toBeNull();
  });

  it('reserves account authorization and the LDC cashier for device testing', () => {
    expect(storeVisualScenarios).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'store.authorization', kind: 'device-only', capabilityIds: ['STORE-02'] }),
        expect.objectContaining({ id: 'store.payment', kind: 'device-only', capabilityIds: ['STORE-05'] })
      ])
    );
  });
});

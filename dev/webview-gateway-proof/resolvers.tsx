import { registerRootComponent } from 'expo';
import { useEffect, useState } from 'react';
import { NativeModules, ScrollView, Text } from 'react-native';
import { activeNetworkRoute } from '../../src/platform/network/networkProxy';
import { dohPresets } from '../../src/platform/network/dohSettings';

const available = dohPresets.flatMap((service, index) => (service.manualOnly ? [] : [index]));
const roles = ['shop', 'connect', 'credit', 'forum'];

function ResolverComparison() {
  const [rows, setRows] = useState<string[]>([]);
  useEffect(() => {
    const network = NativeModules.NetworkProxyModule;
    const add = (value: string) => setRows((prev) => [...prev, value]);
    const blocked = new Set<string>();
    async function run() {
      const ua = await network.getDefaultWebViewUserAgent();
      for (const round of [1, 2]) {
        const order = [...available];
        if (round === 2) order.reverse();
        for (const index of order) {
          const system = await network.getSystemNetworkType();
          if (system !== 'wifi') throw new Error('wifi');
          const route = activeNetworkRoute(
            { enabled: false, activeId: null, profiles: [], dohUrl: dohPresets[index].url },
            system
          );
          if (route?.protocol !== 'doh') throw new Error('route');
          const applied = await network.applyProxy(route);
          if (!applied.ok || !applied.port) throw new Error('route');
          try {
            await Promise.all(
              roles
                .filter((role) => !blocked.has(role))
                .map(async (role) => {
                  const result: string = await network.compareResolver(round, index, role, ua).catch(() => 'failed');
                  add([round, index, role, result].join(' '));
                  if (/ (-2|403|429)$/.test(result)) blocked.add(role);
                })
            );
          } finally {
            await network.applyProxy(null);
          }
        }
      }
      add('已结束');
    }
    run().catch(() => add('已停止'));
  }, []);
  return (
    <ScrollView style={{ backgroundColor: 'white', paddingHorizontal: 16, paddingTop: 44 }}>
      <Text style={{ fontSize: 18, fontWeight: 'bold' }}>阅坛 · DoH 只读对照</Text>
      <Text>
        轮次、服务序号、站点、选路、ECH 配置、连接次数、TCP、TLS、响应头、合计、状态。耗时单位为毫秒，-1 表示未测得。
      </Text>
      {rows
        .slice()
        .reverse()
        .map((v, i) => (
          <Text style={{ marginTop: 6 }} key={i}>
            {v}
          </Text>
        ))}
    </ScrollView>
  );
}
registerRootComponent(ResolverComparison);

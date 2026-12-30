import { registerRootComponent } from 'expo';
import { useEffect, useState } from 'react';
import { NativeModules, Text, View } from 'react-native';
import { sourceCatalog } from '../../src/domain/forum/sourceCatalog';
import { activeNetworkRoute } from '../../src/platform/network/networkProxy';

// Independent installation with the platform trust store only. Do not import
// the user's app state or start a sign-in flow to run these public GETs.
function ReadOnlySites() {
  const [rows, setRows] = useState<string[]>([]);
  useEffect(() => {
    const network = NativeModules.NetworkProxyModule;
    const add = (row: string) => setRows((before) => [...before, row]);
    async function run() {
      const system = await network.getSystemNetworkType();
      add('网络 ' + system);
      if (system !== 'wifi') return;
      const route = activeNetworkRoute(
        { enabled: false, activeId: null, profiles: [], dohUrl: 'https://edge.1molchuan.top/dns-query' },
        system
      );
      if (route?.protocol !== 'doh') throw new Error();
      const applied = await network.applyProxy(route);
      if (!applied.ok || !applied.port) throw new Error();
      try {
        const ua = await network.getDefaultWebViewUserAgent();
        for (const [source, info] of Object.entries(sourceCatalog)) {
          if ((await network.getSystemNetworkType()) !== system) throw new Error();
          const result: string = await network.checkPublicSite(info.baseUrl, ua).catch(() => 'failed');
          add([source, result].join(' '));
        }
      } finally {
        await network.applyProxy(null);
      }
      add('已结束');
    }
    run().catch(() => add('无法完成'));
  }, []);
  return (
    <View style={{ flex: 1, paddingHorizontal: 14, paddingTop: 54, backgroundColor: 'white' }}>
      <Text style={{ fontWeight: 'bold', fontSize: 18 }}>阅坛 · 四站无账号只读回归</Text>
      <Text>模式、协议、HTTP 状态、正文非空、验证挑战</Text>
      {rows.map((row) => (
        <Text key={row} style={{ marginTop: 10 }}>
          {row}
        </Text>
      ))}
    </View>
  );
}

registerRootComponent(ReadOnlySites);

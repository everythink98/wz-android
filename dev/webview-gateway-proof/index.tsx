import { registerRootComponent } from 'expo';
import { useEffect, useState } from 'react';
import { NativeModules, Text, View } from 'react-native';
import { activeNetworkRoute } from '../../src/platform/network/networkProxy';
import { AppWebView, ManagedWebViewSession } from '../../src/ui/AppWebView';

const control = 'https://127.0.0.1:19443';
const origins = ['https://portal.probe.test', 'https://files.peer.test'];
type Trial = {
  id: number;
  mode: string;
  page: string;
  purpose: 'browser' | 'verification' | 'credentials';
  run: string;
};
// Complete each response and suppress unrelated favicon traffic before checking HTTP/1.1 reuse.
const submitShell = (id: number) => `<!doctype html><link rel="icon" href="data:,"><script>
(async () => {
  const report = value => window.ReactNativeWebView.postMessage(value);
  if (!window.fetch.__wzTransfersBodies) return report('unsupported');
  const posted = await fetch('/form?n=${id}', { method: 'POST', body: 'x=1&x=2&action=go' });
  const next = posted.headers.get('X-WZ-Next-Get');
  if (posted.status !== 409 || next !== location.origin + '/landed') return report('failed');
  await posted.text();
  const landing = await fetch(next, { redirect: 'error' });
  if (!landing.ok) return report('failed');
  await landing.text();
  await (await fetch('/prepare')).text();
  const response = await fetch('/unreachable?n=${id}', { method: 'POST', body: 'test-body' });
  if (response.status === 502) report('ready');
})().catch(() => window.ReactNativeWebView.postMessage('failed'));
</script>`;
type Result = { outcome: string; elapsed: number; code?: number };
type ProbeWindow = { trial: Trial; finish: (outcome: string, code?: number, slot?: number) => void };

async function report(data: object) {
  const response = await fetch(control + '/mark', { method: 'POST', body: JSON.stringify(data) });
  if (!response.ok) throw new Error('control');
}

function Probe() {
  const [status, setStatus] = useState('准备受控页面');
  const [current, setCurrent] = useState<ProbeWindow>();
  useEffect(() => {
    const network = NativeModules.NetworkProxyModule;
    const run = async () => {
      const trials = (await (await fetch(control + '/plan')).json()) as Trial[];
      const system = await network.getSystemNetworkType();
      const state = { enabled: false, profiles: [], activeId: null };
      const candidate = (mode: string, forceDoh = false) =>
        activeNetworkRoute({ ...state, dohUrl: control + '/dns/' + mode, forceDoh }, system);
      let failure: { error: unknown } | undefined;
      try {
        if (system === 'vpn') {
          const paused = await network.applyProxy(candidate('baseline'));
          if (!paused.ok || paused.port != null) throw new Error('普通 DoH 未随 VPN 暂停');
        }
        for (const trial of trials) {
          setStatus(trial.run);
          let route;
          try {
            if ((await network.getSystemNetworkType()) !== system) throw new Error('测试中网络变化');
            route = await network.applyProxy(candidate(trial.mode, system === 'vpn'));
            if (!route.ok || !route.port) throw new Error('DoH 未生效');
          } catch (error) {
            await report({ id: trial.id, outcome: 'apply-failed', unsupported: String(error).includes('不支持') });
            break;
          }
          await report({ id: trial.id, begin: trial.run, features: route.features });
          const result = await new Promise<Result>((resolve) => {
            const started = performance.now();
            const ready = new Set<number>();
            const finish: ProbeWindow['finish'] = (outcome, code, slot) => {
              if (outcome === 'ready' && slot !== undefined && trial.page === 'parallel' && ready.add(slot).size < 2)
                return;
              clearTimeout(limit);
              resolve({ outcome, code, elapsed: Math.round(performance.now() - started) });
            };
            const limit =
              trial.mode === 'cancel'
                ? setTimeout(() => finish('cancelled'), 550)
                : setTimeout(() => finish('timeout'), trial.page === 'suite' ? 60000 : 12000);
            setCurrent({ trial, finish });
          });
          setCurrent(undefined);
          await report({ id: trial.id, ...result });
        }
      } catch (error) {
        failure = { error };
        throw error;
      } finally {
        try {
          const stopped = await network.applyProxy(null);
          if (!stopped.ok || stopped.port != null) throw new Error('结束后仍有本地代理');
        } catch (cleanup) {
          if (failure)
            throw new AggregateError([failure.error, cleanup], String(failure.error) + '。' + String(cleanup));
          throw cleanup;
        }
      }
      await report({ outcome: 'done', system, forced: system === 'vpn' });
      setStatus('已结束');
    };
    run().catch((e) => setStatus('受控测试中断 ' + String(e).slice(0, 80)));
  }, []);
  return (
    <View style={{ flex: 1, backgroundColor: 'white', paddingTop: 48 }}>
      <Text style={{ color: 'black', fontSize: 18 }}>阅坛 · 本机网络验证</Text>
      <Text style={{ color: 'black' }}>{status}</Text>
      <ManagedWebViewSession.Provider value>
        {current &&
          (current.trial.page === 'parallel' ? [0, 1] : [0]).map((slot) => (
            <AppWebView
              key={current.trial.id + '-' + slot}
              source={
                current.trial.purpose === 'credentials'
                  ? { html: submitShell(current.trial.id), baseUrl: origins[0] + '/' }
                  : { uri: origins[0] + '/' + current.trial.page + '?n=' + current.trial.id + '&slot=' + slot }
              }
              intent={
                current.trial.purpose === 'credentials'
                  ? { purpose: 'credentials', origins: [origins[0]], locked: true }
                  : current.trial.purpose === 'browser'
                    ? undefined
                    : { purpose: 'verification', origins }
              }
              cacheEnabled={false}
              javaScriptEnabled
              domStorageEnabled
              onMessage={({ nativeEvent }) => {
                if (nativeEvent.data === 'ready') current.finish('ready', undefined, slot);
                if (current.trial.purpose === 'credentials' && ['failed', 'unsupported'].includes(nativeEvent.data))
                  current.finish(nativeEvent.data);
              }}
              onError={({ nativeEvent }) => current.finish('load-error', nativeEvent.code)}
              onHttpError={({ nativeEvent }) => {
                if (
                  nativeEvent.url.startsWith(origins[0] + '/' + current.trial.page + '?') ||
                  (current.trial.page === 'forms307' && nativeEvent.url.startsWith(origins[0] + '/form307'))
                )
                  current.finish('http-error', nativeEvent.statusCode);
              }}
            />
          ))}
      </ManagedWebViewSession.Provider>
    </View>
  );
}
registerRootComponent(Probe);

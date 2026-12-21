import assert from 'node:assert/strict';
import { runAdbCommand } from './adb-runtime.mjs';
import { withAndroidGestures } from './agent-device-runtime.mjs';

// LIVE-NAV-01. Compare the actual button bounds in physical pixels before tapping.
export function checkTabBar(nodes, density) {
  const dpi = Number(density.match(/Override density: (\d+)/)?.[1] ?? density.match(/Physical density: (\d+)/)?.[1]);
  assert(dpi > 0, '无法读取设备有效密度');
  const minimum = Math.ceil((48 * dpi) / 160);
  const tabs = ['feed', 'search', 'notifications', 'more'].map((name) => {
    const id = `main-tab-${name}`;
    const matches = nodes.filter((node) => node.identifier === id && node.visibleToUser !== false);
    assert.equal(matches.length, 1, `应有一个可见的 ${id}`);
    const { x, width, height } = matches[0].rect;
    assert(Number.isInteger(x) && width > 0, `${id} 的水平边界无效`);
    assert(height >= minimum, `${id} 高 ${height} px，低于 48 dp（${minimum} px）`);
    return { id, left: x, right: x + width, height };
  });
  for (const [index, tab] of tabs.entries()) {
    const next = tabs[index + 1];
    if (next) assert.equal(tab.right, next.left, `${tab.id} 右边界与 ${next.id} 左边界应重合`);
  }
  return { dpi, minimum, tabs };
}

if (import.meta.main) {
  const serial = process.env.ANDROID_SERIAL;
  assert(serial, '设置 ANDROID_SERIAL 并停在无弹层的首页');
  await withAndroidGestures(serial, async ({ run, snapshot }) => {
    run('wait', 'id="main-tab-feed"', '5000');
    const density = runAdbCommand(['-s', serial, 'shell', 'wm', 'density']);
    console.log(JSON.stringify(checkTabBar(snapshot(), density)));
  });
}

import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { runAdbCommand } from './adb-runtime.mjs';
import { withAndroidGestures } from './agent-device-runtime.mjs';

// TOPIC-02 / TOPIC-03. Start on a paused inline video in a reply, with the controls in view.
const {
  values: { serial }
} = parseArgs({ options: { serial: { type: 'string' } } });
assert(serial, 'Specify --serial with the topic already open');
await withAndroidGestures(serial, async ({ snapshot }) => {
  const shell = (...args) => runAdbCommand(['-s', serial, 'shell', ...args]);

  function readVideo() {
    assert(/mCurrentFocus=.* com\.wz\.reader\//.test(shell('dumpsys', 'window')), '阅坛必须在前台');
    const nodes = snapshot();
    const visible = nodes.filter((node) => node.visibleToUser && node.rect?.width > 0 && node.rect.height > 0);
    const find = (id) => visible.find((node) => node.identifier === `com.wz.reader:id/${id}`);
    const frames = visible.filter((node) => node.identifier === 'forum-content-video-frame');
    assert.equal(frames.length, 1, '请让一条评论视频单独出现在屏幕中');
    let parent = frames[0];
    while (parent && parent.identifier !== 'topic-copy-surface') parent = nodes[parent.parentIndex];
    assert(parent, '视频必须位于可长按复制的评论中');
    return {
      frame: frames[0],
      button: find('exo_play_pause'),
      position: find('exo_position')?.label,
      duration: find('exo_duration')?.label
    };
  }

  async function fingerTap(node) {
    assert(node?.enabled && node.hittable !== false, '目标控件必须可点击');
    const { x, y, width, height } = node.rect;
    assert(width > 8 && height > 8, '目标控件必须在视口内');
    const cx = Math.round(x + width / 2);
    const cy = Math.round(y + height / 2);
    // An instantaneous input tap omits MOVE, hiding interception by the reply's JS responder.
    shell('input', 'swipe', String(cx), String(cy), String(cx + 2), String(cy + 1), '110');
    const tappedAt = performance.now();
    await delay(450);
    return tappedAt;
  }

  const initial = readVideo();
  const play = /^(播放|Play)$/;
  assert.match(initial.button?.label ?? '', play, '请先暂停视频并露出播放键');
  assert(initial.position, '应能读到播放时间');
  const startedAt = await fingerTap(initial.button);
  const playing = readVideo();
  assert.match(playing.button?.label ?? '', /^(暂停|暫停|Pause)$/, '轻触播放键后应显示暂停键');
  // The hierarchy read itself can consume most of the controls' visibility interval.
  // Allow one displayed second of playback, counting the read time, then pause exactly once.
  const remaining = 1150 - (performance.now() - startedAt);
  if (remaining > 0) await delay(remaining);
  await fingerTap(playing.button);
  const paused = readVideo();
  assert.match(paused.button?.label ?? '', play, '轻触暂停键后应显示播放键');
  assert(paused.position, '暂停后应能读取播放时间');
  const seconds = (value) => value.split(':').reduce((total, part) => total * 60 + Number(part), 0);
  const startPosition = initial.duration === initial.position ? 0 : seconds(initial.position);
  assert(seconds(paused.position) > startPosition, '从播放到暂停，进度应前进');
  await fingerTap(paused.frame);
  const hidden = readVideo();
  assert(!hidden.button, '轻触画面应收起控件');
  await fingerTap(hidden.frame);
  const restored = readVideo();
  assert.match(restored.button?.label ?? '', play, '再次轻触画面应显示播放键');
  assert.equal(restored.position, paused.position, '暂停期间应保持当前位置');
  console.log(`评论视频触控通过，${initial.position} → ${paused.position}，暂停后进度保持不变`);
});

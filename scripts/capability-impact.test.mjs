import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ALL_CAPABILITY_IDS, APP_CAPABILITY_IDS } from '../tests/contracts/capabilities.mjs';
import {
  siteOperations,
  validateOperations,
  sourceLookup,
  findImpact,
  impactIndex,
  validateRoutes
} from './capability-impact.mjs';
import { capabilityReferences } from './check-docs.mjs';

test('each capability has existing entry points, with visual manifests for app capabilities', () => {
  assert.throws(
    () => validateRoutes({ 'TOPIC-02': { title: '媒体', owners: ['src/missing.ts'], tests: ['tests/missing.ts'] } }),
    /TOPIC-02.*src\/missing/
  );
  const index = impactIndex();
  assert.deepEqual(
    index.map((item) => item.id),
    ALL_CAPABILITY_IDS
  );
  assert.deepEqual(
    index.filter((item) => item.visual.length).map((item) => item.id),
    APP_CAPABILITY_IDS
  );
  const [media] = findImpact(index, '主题图片加载');
  assert.deepEqual(findImpact(index, 'TOPIC-02'), [media]);
  assert.ok(findImpact(index, 'src\\features\\topic\\media\\TopicBodyMediaCoordinator.tsx').includes(media));
  assert.ok(media.live.includes('LIVE-READ-06'));
  assert.ok(media.issues.some((issue) => issue.startsWith('REG-PERF-025 ')));
  assert.ok(findImpact(index, 'MORE-04')[0].live.includes('LOCAL-UPDATE-01'));
  assert.deepEqual(findImpact(index, 'WRITE-04')[0].offline.sort(), ['gallery', 'upload']);
  assert.deepEqual(findImpact(index, 'NOTIFY-02')[0].offline, ['private']);
  assert.deepEqual(findImpact(index, 'FEED-01')[0].offline, ['guest']);
  assert.deepEqual(findImpact(index, 'TOPIC-999'), []);
});

test('scenario names are not capability references, and grouped IDs expand in order', () => {
  assert.deepEqual(
    [...capabilityReferences('LIVE-NAV-01  NAV-02/03/FEED-01  SEARCH-01..03')].map((item) => item.id),
    ['NAV-02', 'NAV-03', 'FEED-01', 'SEARCH-01', 'SEARCH-02', 'SEARCH-03']
  );
});

test('a shared implementation exposes the nearest owner, indirect callers and gaps as distinct evidence', () => {
  const graph = new Map([
    ['lib.ts', []],
    ['lib.test.ts', ['lib.ts']],
    ['feature.ts', ['lib.ts', 'nav.ts']],
    ['second.ts', ['lib.ts']],
    ['nav.ts', ['feature.ts']],
    ['isolated.ts', []]
  ]);
  const lookup = sourceLookup(
    ['feature', 'second', 'nav'].map((id) => ({ id, owners: ['src/' + id + '.ts'] })),
    graph
  );
  const result = lookup('src/lib.ts');
  assert.deepEqual(result.tests, ['src/lib.test.ts']);
  assert.deepEqual(
    result.direct.map((x) => x.route.id),
    ['feature', 'second']
  );
  assert.deepEqual(
    result.indirect.map((x) => x.chain),
    [['src/lib.ts', 'src/feature.ts', 'src/nav.ts']]
  );
  assert.equal(lookup('src/isolated.ts').unmapped, true);
  assert.deepEqual(lookup('src/nope.ts').missing, ['src/nope.ts']);
});
test('queries follow user actions and the corresponding verification or credential acceptance steps', () => {
  const routes = impactIndex();
  const find = (term) => findImpact(routes, term);
  for (const term of [
    '图片卸载',
    '视频播放',
    'TopicContentList.tsx',
    'useImagePreviewController.ts',
    'TopicImageGallery.tsx',
    'patches/expo-video+58.0.14.patch'
  ])
    assert.ok(find(term).some((row) => row.id === 'TOPIC-02'));
  for (const [term, id] of [
    ['账号登录', 'ACCOUNT-02'],
    ['阅读恢复', 'TOPIC-01'],
    ['底部导航', 'NAV-01'],
    ['凭据保存', 'ACCOUNT-03']
  ])
    assert.equal(find(term)[0].id, id);
  const preview = (query) =>
    execFileSync(process.execPath, ['scripts/capability-impact.mjs', query], { encoding: 'utf8' });
  const video = preview('评论视频');
  assert.ok(video.includes('实现 src/ui/content/ForumContentVideo.tsx'));
  assert.ok(video.includes('scripts/check-reply-video-gestures.mjs'));
  assert.ok(preview('图片卸载').includes('实现 src/features/topic/media/TopicBodyMediaCoordinator.tsx'));
  assert.deepEqual(
    find('消息').map((r) => r.id),
    ['NOTIFY-01', 'NOTIFY-02']
  );
  const allMedia = find('TOPIC-02')[0];
  assert.equal(new Set(allMedia.tests).size, allMedia.tests.length);
  assert.ok(allMedia.tests.includes('scripts/check-reply-video-gestures.mjs'));
  assert.ok(allMedia.tests.includes('tests/ui/topic/topic-media-coordinator.test.tsx'));
  const recovery = find('ACCOUNT-02')[0];
  assert.ok(recovery.live.includes('LIVE-ACCOUNT-01'));
  assert.ok(recovery.issues.some((x) => x.includes('REG-ACCOUNT-070')));
  assert.ok(find('ACCOUNT-03')[0].live.includes('LIVE-ACCOUNT-02'));
  assert.ok(find('TOPIC-02')[0].issues.some((x) => x.startsWith('M-13 ')));
});

test('site diagnostics separate a form session challenge, a destructive GET and public search', () => {
  const blocked = siteOperations('妖火', '403');
  assert.ok(blocked.some((row) => row.operation.includes('回复') && row.capabilityIds.includes('WRITE-01')));
  assert.ok(blocked.some((row) => row.operation.includes('私信') && row.capabilityIds.includes('NOTIFY-02')));
  assert.equal(siteOperations('yaohuo', '删除主帖')[0].access, 'write');
  assert.equal(siteOperations('linux.do', '阅读统计')[0].access, 'write');
  assert.equal(siteOperations('NodeSeek', 'security')[0].access, 'read');
  const [search] = siteOperations('v2ex', 'SOV2EX');
  assert.equal(search.access, 'read');
  assert.throws(() => validateOperations([{ ...search, access: 'write' }]));
  assert.throws(() => validateOperations([{ ...search, capabilityIds: ['ACCOUNT-999'] }]));
});

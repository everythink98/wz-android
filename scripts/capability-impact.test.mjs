import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { ALL_CAPABILITY_IDS, APP_CAPABILITY_IDS, registry } from '../tests/contracts/capabilities.mjs';
import {
  operations,
  siteOperations,
  validateOperations,
  sourceLookup,
  findImpact,
  impactIndex,
  validateRoutes
} from './capability-impact.mjs';
import { offlineCapabilities } from './offline-device.mjs';

const preview = (...args) =>
  execFileSync(process.execPath, ['scripts/capability-impact.mjs', ...args], { encoding: 'utf8' });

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
  assert.ok(findImpact(index, media.owners[0].replaceAll('/', '\\')).includes(media));
  assert.ok(media.live.includes('LIVE-READ-06'));
  assert.ok(findImpact(index, 'MORE-04')[0].live.includes('LOCAL-UPDATE-01'));
  for (const [scenario, { ids }] of Object.entries(offlineCapabilities))
    assert.deepEqual(
      index
        .filter((item) => item.offline.includes(scenario))
        .map((item) => item.id)
        .sort(),
      [...ids].sort(),
      scenario
    );
  assert.deepEqual(findImpact(index, 'TOPIC-999'), []);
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
    ['feature', 'second', 'nav'].map((id) => ({
      id,
      owners: ['src/' + id + '.ts'],
      tests: id === 'nav' ? [] : ['src/lib.test.ts']
    })),
    graph
  );
  const result = lookup('src/lib.ts');
  assert.deepEqual(result.tests, ['src/lib.test.ts']);
  const byTest = lookup('src/lib.test.ts');
  assert.deepEqual(byTest.testFor, ['feature', 'second']);
  assert.equal(byTest.unmapped, false);
  assert.deepEqual(byTest.tests, []);
  assert.deepEqual(
    result.direct.map((x) => x.route.id),
    ['feature', 'second']
  );
  assert.deepEqual(
    result.indirect.map((x) => x.chain),
    [['src/lib.ts', 'src/feature.ts', 'src/nav.ts']]
  );
  assert.equal(lookup('src/isolated.ts').unmapped, true);
  assert.equal(lookup('src/isolated.ts').fallback, 'npm run verify');
  assert.equal(lookup('src/nope.ts').fallback, 'npm run verify');
  assert.deepEqual(lookup('src/nope.ts').missing, ['src/nope.ts']);
});

test('Android variants and generated editor inputs reach the affected capabilities after extraction', () => {
  const lookup = sourceLookup(impactIndex());
  for (const file of [
    'src/platform/android/androidWebViewUserAgent.android.ts',
    'src/ui/composer/editorRuntime.less',
    'src/ui/composer/editorRuntime.tsx'
  ]) {
    const impact = lookup(file);
    assert.deepEqual(impact.missing, [], file);
    const related = [...impact.direct, ...impact.indirect];
    assert.ok(
      related.some(({ route }) => route.tests.length && (!file.includes('/composer/') || route.id === 'WRITE-05')),
      file
    );
  }
});

test('queries follow user actions and the corresponding verification or credential acceptance steps', () => {
  const routes = impactIndex();
  const find = (term) => findImpact(routes, term);
  for (const term of ['图片卸载', '视频播放']) assert.ok(find(term).some((row) => row.id === 'TOPIC-02'));
  for (const [term, id] of [
    ['账号登录', 'ACCOUNT-02'],
    ['阅读恢复', 'TOPIC-01'],
    ['底部导航', 'NAV-01'],
    ['凭据保存', 'ACCOUNT-03']
  ])
    assert.equal(find(term)[0].id, id);
  const video = preview('评论视频');
  const { actions } = registry.app['TOPIC-02'];
  const selected = actions.find(({ aliases }) => aliases.includes('评论视频'));
  const others = actions.flatMap(({ owners }) => owners).filter((file) => !selected.owners.includes(file));
  for (const file of [...selected.owners, ...selected.tests]) assert.ok(video.includes(file), file);
  assert.ok(others.every((file) => !video.includes(file)));
  assert.deepEqual(
    find('消息').map((r) => r.id),
    ['NOTIFY-01', 'NOTIFY-02']
  );
  const allMedia = find('TOPIC-02')[0];
  assert.equal(new Set(allMedia.tests).size, allMedia.tests.length);
  assert.ok(allMedia.tests.some((file) => file.startsWith('tests/ui/')));
  const recovery = find('ACCOUNT-02')[0];
  assert.ok(recovery.live.includes('LIVE-ACCOUNT-01'));
  assert.ok(find('ACCOUNT-03')[0].live.includes('LIVE-ACCOUNT-02'));
});

test('open work includes evidence gaps and follow-ups but excludes closed regressions', () => {
  const index = impactIndex(
    [
      '| `REG-ACCOUNT-001` (`OPEN`) | session | | | ACCOUNT-01/02 | |',
      '| `REG-ACCOUNT-002` (`EVIDENCE_GAP`) | recovery | | | ACCOUNT-02 | |',
      '| `REG-ACCOUNT-003` (`CLOSED`) | resolved | | | ACCOUNT-02 | |',
      '## Follow-ups (M-13)',
      '| images | | | TOPIC-02 | |'
    ].join('\n')
  );
  const issues = (id) => findImpact(index, id)[0].issues.map((issue) => issue.split(' ')[0]);
  assert.deepEqual(issues('ACCOUNT-02'), ['REG-ACCOUNT-001', 'REG-ACCOUNT-002']);
  assert.deepEqual(issues('TOPIC-02'), ['M-13']);
});

test('every site test leads back to the capabilities of all its operations', () => {
  const index = impactIndex();
  for (const { tests, capabilityIds } of operations) {
    for (const file of tests) {
      const matches = findImpact(index, file).map((row) => row.id);
      for (const id of capabilityIds) assert.ok(matches.includes(id), `${file} is missing ${id}`);
    }
  }
});

test('NodeSeek floor menu commands select every registered file with its actual runner', () => {
  const [menu] = siteOperations('nodeseek', '楼层菜单');
  const commands = preview('--site', 'nodeseek', '楼层菜单')
    .split(/\r?\n/)
    .filter((line) => line.startsWith('npm '));
  const selected = commands.flatMap((command) => {
    const [script, args] = command.split(' -- ');
    assert.ok(script === 'npm test' || script === 'npm run test:ui');
    const runner =
      script === 'npm test'
        ? ['node_modules/vitest/vitest.mjs', 'list', '--filesOnly']
        : ['node_modules/jest/bin/jest.js', '--config', 'jest.config.cjs', '--listTests', '--runInBand'];
    return execFileSync(process.execPath, [...runner, '--no-cache', ...args.split(' ')], { encoding: 'utf8' })
      .trim()
      .split(/\r?\n/)
      .map((file) => path.relative(process.cwd(), file).replaceAll('\\', '/'));
  });
  assert.deepEqual(selected.sort(), [...menu.tests].sort());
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

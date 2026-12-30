import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { registry } from '../tests/contracts/capabilities.mjs';
import { analyzeArchitecture, reverseImpactLookup } from './check-architecture.mjs';
import { capabilityReferences } from './check-docs.mjs';
import { offlineCapabilities } from './offline-device.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = (file) => readFileSync(path.join(root, file), 'utf8');
const routes = { ...registry.app, ...registry.release };
for (const [id, entry] of Object.entries(routes)) {
  if (!entry.actions) continue;
  const route = { ...entry };
  for (const field of ['aliases', 'owners', 'tests'])
    route[field] = [...new Set(route.actions.flatMap((action) => action[field]))];
  routes[id] = route;
}

export function validateRoutes(entries = routes) {
  for (const [id, { title, owners, tests }] of Object.entries(entries)) {
    if (!title?.trim() || !owners?.length || !tests?.length) throw new Error(`${id} 缺少名称、实现或测试`);
    for (const file of [...owners, ...tests]) {
      if (!statSync(path.join(root, file), { throwIfNoEntry: false })?.isFile())
        throw new Error(`${id} 文件不存在 ${file}`);
    }
  }
}

// A manifest is a navigation aid. The rendered catalog contract independently checks actual scenario membership.
function visualReferences(add) {
  const directory = 'tests/ui/visual/scenarios';
  for (const dir of readdirSync(path.join(root, directory), { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const file = `${directory}/${dir.name}/manifest.tsx`;
    const tree = ts.createSourceFile(file, source(file), ts.ScriptTarget.Latest);
    function visit(node) {
      if (ts.isArrayLiteralExpression(node)) {
        for (const item of node.elements)
          if (ts.isStringLiteral(item) && Object.hasOwn(registry.app, item.text)) add(item.text, 'visual', file);
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
  }
}

const siteNames = {
  yaohuo: ['yaohuo', '妖火'],
  nodeseek: ['nodeseek', 'n站'],
  linuxdo: ['linux.do', 'linuxdo', 'discourse', 'l站'],
  v2ex: ['v2ex', 'sov2ex']
};
export const operations = JSON.parse(source('tests/contracts/site-operations.json'));
const normalize = (value) => value.trim().toLowerCase();
export function siteOperations(site, query = '') {
  const key = Object.keys(siteNames).find((name) => siteNames[name].includes(normalize(site)));
  if (!key) throw new Error('未知站点 ' + site);
  const terms = normalize(query).split(/\s+/);
  return operations.filter(
    (row) =>
      row.site === key &&
      terms.every((term) =>
        [row.operation, row.check, ...row.terms, ...row.capabilityIds, ...row.owners].some((v) =>
          normalize(v).includes(term)
        )
      )
  );
}
function requestedSite(site, query) {
  if (site) return siteOperations(site, query);
  const first = normalize(query).split(/\s+/)[0];
  if (Object.values(siteNames).flat().includes(first)) return siteOperations(first, query.slice(first.length));
}
export function validateOperations(entries = operations) {
  const seen = new Set();
  for (const row of entries) {
    const key = row.site + ' ' + row.operation;
    if (
      seen.has(key) ||
      !Object.hasOwn(siteNames, row.site) ||
      !row.check ||
      !row.capabilityIds.length ||
      row.capabilityIds.some((id) => !routes[id]) ||
      !['read', 'write'].includes(row.access) ||
      (row.site === 'v2ex' && row.access !== 'read')
    )
      throw new Error('无效的站点操作 ' + key);
    validateRoutes({ [key]: { ...row, title: row.operation } });
    seen.add(key);
  }
}

export function impactIndex(cleanup = source('docs/code-cleanup-map.md')) {
  validateRoutes();
  validateOperations();
  const index = new Map(
    Object.entries(routes).map(([id, { title, owners, tests, aliases = [] }]) => [
      id,
      { id, title, owners, tests: [...tests], aliases, siteOwners: [], visual: [], live: [], issues: [], offline: [] }
    ])
  );
  function add(id, field, value) {
    const links = index.get(id)?.[field];
    if (links && !links.includes(value)) links.push(value);
  }
  for (const op of operations)
    for (const id of op.capabilityIds) {
      for (const owner of op.owners) add(id, 'siteOwners', owner);
      for (const file of op.tests) add(id, 'tests', file);
    }
  visualReferences(add);
  for (const [name, { ids }] of Object.entries(offlineCapabilities)) {
    for (const id of ids) {
      if (!index.has(id)) throw new Error('独立包场景引用未知能力 ' + id);
      add(id, 'offline', name);
    }
  }
  let scenario;
  for (const line of source('tests/live/agent-live.md').split(/\r?\n/)) {
    if (/^#{2,3} /.test(line)) {
      scenario = /^#{2,3} `?((?:LIVE|LOCAL)-[A-Z]+-\d+)/.exec(line)?.[1];
    } else if (scenario) {
      for (const { id } of capabilityReferences(line)) add(id, 'live', scenario);
    }
  }
  let group = '';
  for (const row of cleanup.split(/\r?\n/)) {
    if (row.startsWith('## ')) group = row.slice(3);
    if (group.includes('M-13') && row.startsWith('| ')) {
      const [, name, , , owners] = row.split('|');
      for (const { id } of capabilityReferences(owners || '')) add(id, 'issues', 'M-13 ' + name.trim());
    }
    if (row.startsWith('### ')) group = row.slice(4).split('（')[0];
    const [, entry, title, , , related] = row.split('|');
    if (!entry?.trim().startsWith('`REG-') || !/\b(OPEN|EVIDENCE_GAP)\b/.test(entry) || !related) continue;
    for (const { id } of capabilityReferences(related))
      add(id, 'issues', `${entry.replaceAll('`', '').trim()} ${title.trim()} · ${group}`);
  }
  return [...index.values()];
}

export function sourceLookup(index, graph = analyzeArchitecture(path.join(root, 'src')).graph) {
  const lookup = reverseImpactLookup(graph);
  return (target) => {
    const { paths, missing } = lookup([target]);
    const related = [];
    const testFor = [];
    for (const route of index) {
      if (route.tests?.includes(target)) testFor.push(route.id);
      let shortest;
      for (const owner of [...route.owners, ...(route.siteOwners || [])]) {
        if (!owner.startsWith('src/')) continue;
        const chain = paths.get(owner.slice(4));
        if (chain && (!shortest || chain.length < shortest.length)) shortest = chain;
      }
      if (shortest)
        related.push({ route, distance: shortest.length - 1, chain: shortest.map((file) => 'src/' + file) });
    }
    related.sort((a, b) => a.distance - b.distance);
    const tests = [...paths]
      .filter(([file, chain]) => chain.length <= 2 && 'src/' + file !== target && /\.test\.tsx?$/.test(file))
      .map(([file]) => 'src/' + file);
    const unmapped = related.length === 0 && testFor.length === 0;
    return {
      target,
      missing,
      tests,
      ...(testFor.length ? { testFor } : {}),
      direct: related.filter((r) => r.distance <= 1),
      indirect: related.filter((r) => r.distance > 1),
      unmapped,
      ...(unmapped || missing.length ? { fallback: 'npm run verify' } : {})
    };
  };
}

export function findImpact(index, query) {
  const needle = normalize(query).replaceAll('\\', '/');
  if (!needle) throw new Error('请输入能力 ID、路径或关键词');
  const exact = index.find((row) => normalize(row.id) === needle);
  if (exact) return [exact];
  const contains = (value) => normalize(value).includes(needle);
  const primary = index.filter((row) => [row.id, row.title, ...row.aliases].some(contains));
  if (primary.length) return primary;
  return index.filter((row) =>
    [...row.owners, ...row.tests, ...row.siteOwners, ...row.visual, ...row.live, ...row.issues].some(contains)
  );
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { site: { type: 'string' }, json: { type: 'boolean' } }
  });
  const query = positionals.join(' ').trim().replaceAll('\\', '/').replace(/^\.\//, '');
  const statusOnly = !values.site && /^[45]\d\d$/.test(query);
  const matches = statusOnly
    ? operations.filter((row) => row.check.includes(query))
    : requestedSite(values.site, query);
  if (matches) {
    if (values.json) console.log(JSON.stringify(matches, null, 2));
    else {
      console.log(
        '核对 docs/domain-contracts.md 第 4 节与 tests/live/agent-live.md。以下命令只查询，真站写入须逐次授权，结果未知不自动重发。'
      );
      if (statusOnly && matches.length) console.log('加 --site 和站点名查具体条件及对应测试。');
      for (const row of matches) {
        console.log(
          `\n${row.site}  ${row.operation}  ${row.access === 'write' ? '涉及远端写入' : '读取'}  ${row.capabilityIds.join(' ')}`
        );
        if (statusOnly) continue;
        console.log(row.check);
        console.log('实现', ...row.owners);
        for (const [ui, files] of Map.groupBy(row.tests, (file) => file.startsWith('tests/ui/'))) {
          console.log(ui ? 'npm run test:ui -- --runTestsByPath' : 'npm test --', ...files);
        }
      }
    }
    if (!matches.length) {
      console.error('未登记此操作，需按实际请求核实。');
      process.exitCode = 1;
    }
  } else {
    const index = impactIndex();
    const relative = path.relative(root, path.resolve(root, query)).replaceAll('\\', '/');
    const impact = relative.startsWith('src/') ? sourceLookup(index)(relative) : undefined;
    const relatedOperations = operations.filter((row) => row.owners.includes(relative) || row.tests.includes(relative));
    if (impact) impact.operations = relatedOperations;
    const results = impact ? [] : findImpact(index, relative.startsWith('../') ? query : relative);
    if (values.json) console.log(JSON.stringify(impact || results, null, 2));
    else {
      if (impact) {
        if (impact.missing.length) console.log('路径未纳入源码依赖图', ...impact.missing);
        if (impact.tests.length) console.log('直接引用的单测', ...impact.tests);
        for (const row of relatedOperations)
          console.log(row.operation, row.access === 'write' ? '写入，禁止自动重放' : '读取', row.check);
        for (const [label, links] of [
          ['负责', impact.direct.filter((r) => !r.distance)],
          ['直接引用', impact.direct.filter((r) => r.distance)],
          ['间接引用', impact.indirect]
        ])
          if (links.length) console.log(label, links.map((link) => link.route.id).join(' '));
        if (impact.testFor) console.log('对应测试', ...impact.testFor);
        if (impact.fallback) console.log('范围未完整映射，请扩大到完整离线验收', impact.fallback);
      } else if (results.length === 1) {
        const [{ id, title, live, issues }] = results;
        const actions = routes[id].actions?.filter((action) =>
          action.aliases.some((alias) => normalize(alias).includes(normalize(query)))
        );
        const { owners, tests } = actions?.length === 1 ? actions[0] : results[0];
        console.log(id, title);
        console.log('实现', ...owners);
        console.log('测试与验收入口', ...tests);
        for (const scenario of results[0].offline)
          console.log(
            '主模拟器',
            offlineCapabilities[scenario].checks,
            'npm run test:offline-device -- check <apk> --serial <serial> --scenario',
            scenario
          );
        if (query.toUpperCase() === id && live.length) console.log('现场', ...live);
        if (query.toUpperCase() === id && issues.length)
          console.log('未决', ...new Set(issues.map((issue) => issue.split(' ')[0])));
      } else for (const row of results) console.log(row.id, row.title);
      if (impact || results.length) console.log('按能力 ID 查看完整范围，--json 查看关联详情。');
      else console.error('未找到相关能力，请检查关键词。');
    }
    if (impact ? impact.unmapped : !results.length) process.exitCode = 1;
  }
}

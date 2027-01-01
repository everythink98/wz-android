module.exports = function babelConfig(api) {
  const android = api.caller(
    (c) => c?.bundler === 'metro' && c.platform === 'android' && !c.isNodeModule && !c.isServer
  );
  const jest = api.caller((c) => c?.bundler === 'jest');
  return {
    presets: ['babel-preset-expo'],
    plugins: android ? [directIconImports] : jest ? ['@babel/plugin-transform-dynamic-import'] : []
  };
};

// Metro includes every re-export from the Lucide root. Resolve aliases from the installed package.
function directIconImports({ types: t, parseSync }) {
  const path = require('node:path');
  const manifest = require('node:module').findPackageJSON('lucide-react-native', __filename);
  const entry = path.join(path.dirname(manifest), require(manifest)['react-native']);
  const esm = require('node:fs').readFileSync(entry, 'utf8');
  const icons = new Map();
  const { program } = parseSync(esm, { configFile: false, babelrc: false, sourceType: 'module' });
  for (const node of program.body) {
    if (!t.isExportNamedDeclaration(node)) continue;
    const file = node.source?.value.match(/^\.\/icons\/([\w-]+)\.mjs$/)?.[1];
    if (!file) continue;
    for (const { local, exported } of node.specifiers) {
      if (local?.name === 'default') icons.set(exported.name, 'lucide-react-native/icons/' + file);
    }
  }
  if (!icons.size) throw new Error('Missing lucide-react-native icon exports in ' + entry);
  return {
    visitor: {
      ImportDeclaration(p) {
        const { source, importKind, specifiers } = p.node;
        if (source.value !== 'lucide-react-native' || importKind === 'type') return;
        const imports = [];
        for (const spec of specifiers) {
          if (spec.importKind === 'type') continue;
          const target = icons.get(spec.imported?.name);
          if (!target) return;
          imports.push(t.importDeclaration([t.importDefaultSpecifier(spec.local)], t.stringLiteral(target)));
        }
        if (imports.length) p.replaceWithMultiple(imports);
      }
    }
  };
}

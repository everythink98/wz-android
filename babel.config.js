module.exports = function babelConfig(api) {
  const android = api.caller(
    (c) => c?.bundler === 'metro' && c.platform === 'android' && !c.isNodeModule && !c.isServer
  );
  const jest = api.caller((c) => c?.bundler === 'jest');
  return {
    presets: ['babel-preset-expo'],
    plugins: android ? [directImports] : jest ? ['@babel/plugin-transform-dynamic-import'] : []
  };
};

// Metro includes every re-export from package roots. Resolve aliases from the installed packages.
function directImports({ types: t }) {
  const path = require('node:path');
  const manifest = require('node:module').findPackageJSON('lucide-react-native', __filename);
  const entry = path.join(path.dirname(manifest), require(manifest)['react-native']);
  const esm = require('node:fs').readFileSync(entry, 'utf8');
  const icons = new Map();
  for (const [, names, file] of esm.matchAll(/^export \{ ([\w, ]+) \} from '\.\/icons\/([\w-]+)\.mjs';$/gm)) {
    const target = { path: 'icons/' + file, name: 'default' };
    for (const [, alias] of names.matchAll(/default as (\w+)/g)) icons.set(alias, target);
  }
  const paper = new Map(Object.entries(require('react-native-paper/lib/mappings.json').mappings));
  for (const name of ['DarkTheme', 'LightTheme']) paper.set(name, { path: 'lib/module/theme/schemes/' + name, name });
  const packages = new Map([
    ['lucide-react-native', icons],
    ['react-native-paper', paper]
  ]);
  return {
    visitor: {
      ImportDeclaration(p) {
        const { source, importKind, specifiers } = p.node;
        const targets = packages.get(source.value);
        if (!targets || importKind === 'type') return;
        const imports = [];
        for (const spec of specifiers) {
          if (spec.importKind === 'type') continue;
          const target = targets.get(spec.imported?.name);
          if (!target) return;
          const binding =
            target.name === '*'
              ? t.importNamespaceSpecifier(spec.local)
              : t.importSpecifier(spec.local, t.identifier(target.name));
          imports.push(t.importDeclaration([binding], t.stringLiteral(source.value + '/' + target.path)));
        }
        if (imports.length) p.replaceWithMultiple(imports);
      }
    }
  };
}

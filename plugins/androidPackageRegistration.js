// Preserve offsets so that edits to the Expo template leave comments and literals intact.
function kotlinCode(contents) {
  return contents.replace(
    /"""[\s\S]*?"""|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (value) => value.replace(/[^\r\n]/g, ' ')
  );
}

function injectKotlinLine(contents, statement, { before, after, indent, error }) {
  const code = kotlinCode(contents);
  if (code.includes(statement)) return contents;
  const match = (before || after).exec(code);
  if (!match) throw new Error(error);
  const offset = before ? match.index : match.index + match[0].length;
  const newline = contents.includes('\r\n') ? '\r\n' : '\n';
  const line = (indent ?? match[1]) + statement;
  return contents.slice(0, offset) + (before ? line + newline : newline + line) + contents.slice(offset);
}

function injectMainApplicationPackage(contents, packageClass) {
  return injectKotlinLine(contents, `add(${packageClass}())`, {
    after: /PackageList\(this\)\.packages\.apply\s*\{/,
    indent: '              ',
    error: `无法注入 ${packageClass}：MainApplication 模板不匹配。`
  });
}

module.exports = { injectKotlinLine, injectMainApplicationPackage, kotlinCode };

const path = require('node:path').posix;

function ruleSelection(files, question) {
  const lower = question.toLowerCase();
  const terms = lower.match(/[a-z][a-z0-9_-]{2,}/g) || [];
  if (/인증|로그인|이메일/.test(question)) terms.push('auth', 'login', 'email', 'mail', 'user');
  if (/데이터베이스|스키마|쿼리/.test(question)) terms.push('schema', 'database', 'mysql', 'db');
  const direct = files.filter(file => lower.includes(file.path.toLowerCase()));
  const related = files.filter(file => terms.some(term => !['review','project','code','please','github','https','com'].includes(term) && file.path.toLowerCase().includes(term)));
  const basics = files.filter(file => /(?:^|\/)(?:readme\.md|package\.json|(?:app|server|index|main)\.(?:[cm]?js|ts|py|go|rs)|(?:db|mysql|database)\.[cm]?js|schema\.sql|pyproject\.toml|cargo\.toml|go\.mod|pom\.xml)$/i.test(file.path));
  const paths = [...new Set([...direct, ...related, ...basics].map(file => file.path))].slice(0, 10);
  return { paths: paths.length ? paths : files.slice(0, 4).map(file => file.path), specific: direct.length > 0 || related.length > 0 };
}

function importDependencies(readFiles, available) {
  const paths = new Set(), missing = new Set();
  for (const file of readFiles) {
    if (!/\.[cm]?[jt]sx?$/.test(file.path)) continue;
    const imports = file.content.matchAll(/(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*(?:\(\s*)?)["'](\.[^"']+)["']/g);
    for (const [, specifier] of imports) {
      const target = path.normalize(path.join(path.dirname(file.path), specifier));
      const resolved = [target, ...['.js','.cjs','.mjs','.ts','.tsx','.jsx','.json','/index.js','/index.ts'].map(suffix => target + suffix)].find(candidate => available.has(candidate));
      if (resolved) paths.add(resolved);
      else if (!path.extname(target) || /\.[cm]?[jt]sx?$/.test(target)) missing.add(target);
    }
  }
  return { paths: [...paths], missing: [...missing] };
}
module.exports = { ruleSelection, importDependencies };

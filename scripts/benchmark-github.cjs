const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const sha = () => randomBytes(20).toString('hex');
async function main() {
  const files = [
    ['README.md','Application'],['package.json','{}'],['app.js','require("./routes/auth")'],
    ['routes/auth.js','require("../services/mail")'],['services/mail.js','module.exports = {}'],
    ...Array.from({ length: 45 }, (_, i) => ['unused/' + i + '.js','code'])
  ].map(([path, content]) => ({ path, content, sha: sha(), type: 'blob', mode: '100644', size: Buffer.byteLength(content) }));
  const results = {};
  for (const [label, root] of [['before', process.argv[2]], ['after', process.argv[3] || '.']]) {
    const { collectGitHubSource } = require(path.resolve(root, 'services/github-source'));
    let tree = sha(), commit = sha(), counts;
    const fetchImpl = async input => {
      counts.github++;
      await new Promise(resolve => setImmediate(resolve));
      const url = new URL(input);
      if (url.pathname === '/repos/benchmark/repository') return Response.json({ private: false, full_name: 'benchmark/repository', default_branch: 'main' });
      if (url.pathname.includes('/commits/')) return Response.json({ sha: commit, commit: { tree: { sha: tree } } });
      if (url.pathname.includes('/git/trees/')) return Response.json({ truncated: false, tree: files.map(({ content, ...entry }) => entry) });
      const file = files.find(file => url.pathname.endsWith('/' + file.sha));
      if (!file) throw new Error('Unexpected fixture API request');
      return Response.json({ encoding: 'base64', content: Buffer.from(file.content).toString('base64') });
    };
    const run = () => collectGitHubSource('https://github.com/benchmark/repository', {
      token: '', fetchImpl, question: '이메일 인증 routes/auth.js 검토',
      selectFiles: async selection => {
        counts.selection++; counts.selectionChars += JSON.stringify(selection).length;
        return selection.round === 0 ? files.slice(0, 5).map(file => file.path) : [];
      }
    });
    results[label] = {};
    for (const scenario of ['cold','repeat','new_commit_same_tree','concurrent_cold']) {
      counts = { github: 0, selection: 0, selectionChars: 0 };
      if (scenario === 'new_commit_same_tree') commit = sha();
      if (scenario === 'concurrent_cold') { tree = sha(); commit = sha(); files.forEach(file => { file.sha = sha(); }); }
      const started = performance.now();
      const sources = await Promise.all(Array.from({ length: scenario === 'concurrent_cold' ? 2 : 1 }, run));
      results[label][scenario] = { ...counts, finalAnalysisCalls: sources.length, deliveredFiles: sources.map(source => source.files.length), milliseconds: +(performance.now() - started).toFixed(2) };
    }
  }
  await fs.writeFile(path.resolve(process.argv[4] || '.tools/github-benchmark.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results));
}
main().catch(error => { console.error(error); process.exitCode = 1; });

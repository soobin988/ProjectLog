const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { collectGitHubSource, sourceCoverage, eligible, redact } = require('../services/github-source');

const sha = () => randomBytes(20).toString('hex');
function fixture(entries, overrides = {}) {
  const commit = sha(), tree = sha();
  const files = entries.map(([path, content, extra]) => ({ path, content, sha: sha(), type: 'blob', mode: '100644', size: Buffer.byteLength(content), ...extra }));
  const calls = [];
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    calls.push({ url, options });
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(options.redirect, 'error');
    const override = overrides.respond?.(url, options, { commit, tree, files });
    if (override) return override;
    let data;
    if (url.pathname === '/repos/team/repo') data = { private: false, visibility: 'public', full_name: 'team/repo', default_branch: 'main' };
    else if (url.pathname.startsWith('/repos/team/repo/commits/')) data = { sha: commit, commit: { tree: { sha: tree } } };
    else if (url.pathname === '/repos/team/repo/git/trees/' + tree) data = { truncated: Boolean(overrides.truncated), tree: files.map(({ content, ...file }) => file) };
    else {
      const file = files.find(file => url.pathname === '/repos/team/repo/git/blobs/' + file.sha);
      assert.ok(file, 'unexpected GitHub endpoint: ' + input);
      data = { encoding: 'base64', content: Buffer.from(file.content).toString('base64') };
    }
    return Response.json(data);
  };
  return { fetchImpl, calls, files, commit };
}

test('small public repository reads all eligible files at one commit and caches content', async () => {
  const f = fixture([['routes/auth.js', 'export const auth = true;'], ['views/auth.ejs', '<form></form>'], ['.env', 'SECRET=do-not-read'],
    ['node_modules/x/index.js', 'dependency'], ['package-lock.json', '{}'], ['photo.png', 'binary'], ['link.js', 'secret', { mode: '120000' }]]);
  const options = { fetchImpl: f.fetchImpl, token: 'server-only', selectFiles: () => assert.fail('no selection needed') };
  const result = await collectGitHubSource('https://github.com/team/repo.git', options);
  assert.equal(result.status, 'read');
  assert.equal(result.mode, 'all-eligible');
  assert.equal(result.commit, f.commit);
  assert.deepEqual(result.files.map(file => file.path), ['routes/auth.js', 'views/auth.ejs']);
  assert.ok(f.calls.every(call => call.options.headers.Authorization === 'Bearer server-only'));
  await collectGitHubSource('https://github.com/team/repo', options);
  assert.equal(f.calls.filter(call => call.url.pathname.includes('/git/blobs/')).length, 2);
  const coverage = sourceCoverage(result);
  assert.ok(coverage.includes(f.commit) && coverage.includes('routes/auth.js') && coverage.includes('실행'));
});

test('large repository selects by manifest then reads missing dependencies, rejecting invented and excluded paths', async () => {
  const f = fixture(Array.from({ length: 50 }, (_, index) => ['src/' + index + '.js', index === 0 ? 'import "./1.js"' : 'source']));
  const rounds = [];
  const result = await collectGitHubSource('https://github.com/team/repo', { fetchImpl: f.fetchImpl,
    question: 'email authentication', selectFiles: async selection => {
      rounds.push(selection);
      assert.equal(selection.question, 'email authentication');
      assert.equal(selection.readFiles[0].content, 'import "./1.js"');
      assert.ok(!selection.files.some(file => selection.attempted.includes(file.path)));
      return ['src/4.js', 'src/4.js', '.env', 'https://evil.test/file', '../secret.js'];
    } });
  assert.equal(result.mode, 'selected');
  assert.deepEqual(result.files.map(file => file.path), ['src/0.js', 'src/1.js', 'src/2.js', 'src/3.js', 'src/4.js']);
  assert.equal(rounds.length, 1);
  assert.equal(f.calls.filter(call => call.url.pathname.includes('/git/blobs/')).length, 5);
});

test('selection obeys total content and file budgets', async () => {
  const f = fixture(Array.from({ length: 50 }, (_, index) => ['src/' + index + '.js', 'x'.repeat(10000)]));
  const result = await collectGitHubSource('https://github.com/team/repo', { fetchImpl: f.fetchImpl,
    selectFiles: async ({ files }) => files.map(file => file.path) });
  assert.equal(result.files.length, 6);
  assert.equal(result.files.reduce((size, file) => size + file.content.length, 0), 60000);
  const many = fixture(Array.from({ length: 50 }, (_, index) => ['src/' + index + '.js', 'x']));
  const limited = await collectGitHubSource('https://github.com/team/repo', { fetchImpl: many.fetchImpl,
    selectFiles: async ({ files }) => files.map(file => file.path) });
  assert.equal(limited.files.length, 15);
});

test('private repos and unsafe URLs are never read using a shared token', async () => {
  for (const url of ['http://github.com/a/b', 'https://github.com.evil.test/a/b', 'https://user:pass@github.com/a/b', 'https://localhost/a/b']) {
    const result = await collectGitHubSource(url, { fetchImpl: () => assert.fail('must not fetch') });
    assert.equal(result.status, 'unavailable');
  }
  const f = fixture([], { respond: (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer private-token');
    return new Response('', { status: 404 });
  } });
  const result = await collectGitHubSource('https://github.com/team/repo', { fetchImpl: f.fetchImpl, token: 'private-token' });
  assert.equal(result.status, 'unavailable');
  assert.equal(f.calls.length, 1);
  assert.ok(!JSON.stringify(result).includes('private-token'));
  const privateRepo = fixture([], { respond: () => Response.json({ private: true, visibility: 'private', full_name: 'secret/repo' }) });
  const denied = await collectGitHubSource('https://github.com/team/repo', { fetchImpl: privateRepo.fetchImpl, token: 'private-token' });
  assert.equal(privateRepo.calls.length, 1, 'never read trees or files from a private repository');
  assert.equal(denied.status, 'unavailable');
  assert.equal(denied.warning, result.warning);
  assert.ok(!JSON.stringify(denied).includes('secret/repo'));
});

test('filters sensitive/generated files and redacts common embedded credentials', () => {
  for (const path of ['.env', '.env.production', 'credentials.json', 'private_key.txt', 'vendor/a.js', 'dist/a.js', 'public/a.min.js', 'a.js.map', 'id.pem', 'package-lock.json']) assert.equal(eligible(path), false, path);
  for (const path of ['.env.example', 'package.json', 'sql/schema.sql', 'services/mail.js', 'views/auth.ejs']) assert.equal(eligible(path), true, path);
  const content = redact('API_KEY="secret-value"\nconst key = "ghp_' + 'a'.repeat(36) + '";\n-----BEGIN PRIVATE KEY-----\nprivate material\n-----END PRIVATE KEY-----\nmysql://me:password@host/db');
  for (const value of ['secret-value', 'ghp_', 'private material', ':password@']) assert.ok(!content.includes(value));
});

test('rate limits and selector failures degrade to an explicit coverage warning', async () => {
  const f = fixture([['a.js', 'code']], { respond: url => url.pathname.includes('/git/blobs/') ? new Response('', { status: 429 }) : null });
  const result = await collectGitHubSource('https://github.com/team/repo', { fetchImpl: f.fetchImpl });
  assert.equal(result.status, 'unavailable');
  assert.ok(result.warning.includes('한도'));
  assert.ok(sourceCoverage(result).includes('읽지 못한 파일'));
  const large = fixture(Array.from({ length: 41 }, (_, i) => [i + '.js', 'source']));
  const failed = await collectGitHubSource('https://github.com/team/repo', { fetchImpl: large.fetchImpl,
    selectFiles: async () => { throw new Error('secret provider error'); } });
  assert.equal(failed.status, 'read');
  assert.equal(failed.files.length, 4);
  assert.ok(!failed.warning.includes('secret provider error'));
});

test('truncated manifests are disclosed and overlarge, binary and LFS files are not sent', async () => {
  const f = fixture([['too-big.js', 'x'.repeat(30001)], ['binary.js', '\0binary'], ['lfs.txt', 'version https://git-lfs.github.com/spec/v1\n'], ['ok.js', 'source']], { truncated: true });
  const result = await collectGitHubSource('https://github.com/team/repo', { fetchImpl: f.fetchImpl,
    selectFiles: async ({ files }) => files.map(file => file.path) });
  assert.deepEqual(result.files.map(file => file.path), ['ok.js']);
  assert.equal(result.treeTruncated, true);
  assert.ok(sourceCoverage(result).includes('저장소 전체를 확인하지 못했습니다'));
  assert.equal(f.calls.filter(call => call.url.pathname.endsWith(f.files[0].sha)).length, 0);
});

test('slash branches, file scopes, commit and PR links resolve to immutable content', async () => {
  const f = fixture([['src/a.js', 'a'], ['other.js', 'b']], { respond: (url, options, data) => {
    if (url.pathname.includes('/commits/feature%2Fmail%2Fsrc%2Fa.js') || url.pathname.includes('/commits/feature%2Fmail%2Fsrc')) return new Response('', { status: 404 });
    if (url.pathname.endsWith('/pulls/3')) return Response.json({ head: { sha: data.commit, repo: { owner: { login: 'team' }, name: 'repo' } } });
  } });
  const scoped = await collectGitHubSource('https://github.com/team/repo/blob/feature/mail/src/a.js', { fetchImpl: f.fetchImpl });
  assert.equal(scoped.ref, 'feature/mail');
  assert.deepEqual(scoped.files.map(file => file.path), ['src/a.js']);
  const fixed = await collectGitHubSource('https://github.com/team/repo/commit/' + f.commit, { fetchImpl: f.fetchImpl });
  assert.equal(fixed.commit, f.commit);
  const pull = await collectGitHubSource('https://github.com/team/repo/pull/3', { fetchImpl: f.fetchImpl });
  assert.equal(pull.commit, f.commit);
  assert.equal(pull.status, 'read');
});

test('network failures and oversized API responses do not prevent a later feedback request', async () => {
  const failure = await collectGitHubSource('https://github.com/team/repo', { fetchImpl: async () => { throw new Error('network down'); } });
  assert.equal(failure.status, 'unavailable');
  const oversized = await collectGitHubSource('https://github.com/team/repo', { fetchImpl: async () => new Response('x', { headers: { 'content-length': '9000000' } }) });
  assert.equal(oversized.status, 'unavailable');
  assert.ok(oversized.warning.includes('크기'));
});

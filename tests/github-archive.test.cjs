const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, readFile, readdir, access, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { unzipSync, strFromU8 } = require('fflate');
const { createGitHubArchive } = require('../services/github-archive');

const source = files => ({ repository: 'team/repo', commit: 'a'.repeat(40), mode: 'selected', skipped: [], files });

test('archive contains saved source paths and provenance, with secrets redacted', async () => {
  const input = source([{ path: 'routes/auth.js', content: 'const verified = true;' },
    { path: 'views/로그인.ejs', content: '<h1>로그인</h1>' }, { path: '.env.example', content: 'API_KEY=do-not-send' }]);
  const archive = await createGitHubArchive(input);
  const directory = path.dirname(archive.path);
  try {
    assert.equal(await readFile(path.join(directory, 'source/routes/auth.js'), 'utf8'), input.files[0].content);
    const bytes = await readFile(archive.path);
    assert.equal(bytes.readUInt32LE(), 0x04034b50);
    const entries = unzipSync(bytes);
    assert.deepEqual(Object.keys(entries).sort(), ['projectlog-manifest.json', 'source/.env.example', 'source/routes/auth.js', 'source/views/로그인.ejs'].sort());
    assert.equal(strFromU8(entries['source/views/로그인.ejs']), '<h1>로그인</h1>');
    assert.ok(!strFromU8(entries['source/.env.example']).includes('do-not-send'));
    const manifest = JSON.parse(strFromU8(entries['projectlog-manifest.json']));
    assert.equal(manifest.commit, input.commit);
    assert.equal(manifest.files.length, 3);
    assert.equal(manifest.executed, false);
    assert.ok(!JSON.stringify(manifest).includes('const verified'));
  } finally { await archive.cleanup(); }
  await assert.rejects(access(directory), { code: 'ENOENT' });
  await archive.cleanup();
});

test('no source creates no archive; unsafe, duplicate and excessive source is rejected before writing', async () => {
  assert.equal(await createGitHubArchive(null), null);
  assert.equal(await createGitHubArchive(source([])), null);
  for (const filePath of ['../outside.js', '/absolute.js', 'C:/outside.js', 'a/./b.js', 'a\\b.js', '.env', 'node_modules/a.js']) {
    await assert.rejects(createGitHubArchive(source([{ path: filePath, content: 'code' }])));
  }
  await assert.rejects(createGitHubArchive(source([{ path: 'a.js', content: 'a' }, { path: 'A.js', content: 'b' }])));
  await assert.rejects(createGitHubArchive(source([{ path: 'a.js', content: 'a'.repeat(60001) }])));
  await assert.rejects(createGitHubArchive(source(Array.from({ length: 41 }, (_, i) => ({ path: i + '.js', content: 'a' })))));
});

test('partial filesystem failure removes only its own temporary directory', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'projectlog-archive-test-'));
  try {
    // A directory cannot be created underneath a file already saved in this request.
    await assert.rejects(createGitHubArchive(source([{ path: 'a.js', content: 'a' }, { path: 'a.js/nested.js', content: 'b' }]), { parentDirectory: parent }));
    assert.deepEqual(await readdir(parent), []);
    const [first, second] = await Promise.all([
      createGitHubArchive(source([{ path: 'a.js', content: 'first' }]), { parentDirectory: parent }),
      createGitHubArchive(source([{ path: 'a.js', content: 'second' }]), { parentDirectory: parent })
    ]);
    assert.notEqual(first.path, second.path);
    await first.cleanup();
    assert.equal(strFromU8(unzipSync(await readFile(second.path))['source/a.js']), 'second');
    await second.cleanup();
  } finally { await rm(parent, { recursive: true, force: true }); }
});

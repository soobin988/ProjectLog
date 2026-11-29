const { mkdtemp, mkdir, writeFile, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { zipSync } = require('fflate');
const { eligible, redact } = require('./github-source');

async function createGitHubArchive(source, { parentDirectory = tmpdir() } = {}) {
  if (!source?.files?.length) return null;
  if (!/^[a-f0-9]{40}$/i.test(source.commit || '')) throw new Error('Invalid GitHub archive commit');
  if (source.files.length > 40 || source.files.reduce((sum, file) => sum + (file.content?.length || 0), 0) > 60000) {
    throw new Error('GitHub archive exceeds source limits');
  }
  const seen = new Set();
  for (const file of source.files) {
    if (typeof file.path !== 'string' || typeof file.content !== 'string' || !eligible(file.path) ||
        file.path.length > 1024 || file.path.split('/').some(part => part === '.' || /[:\\\x00-\x1f]/.test(part)) || path.posix.isAbsolute(file.path)) {
      throw new Error('Invalid GitHub archive path');
    }
    const key = file.path.toLowerCase();
    if (seen.has(key)) throw new Error('Duplicate GitHub archive path');
    seen.add(key);
  }
  const directory = await mkdtemp(path.join(parentDirectory, 'projectlog-github-'));
  const cleanup = () => rm(directory, { recursive: true, force: true });
  try {
    const root = path.join(directory, 'source');
    await mkdir(root, { mode: 0o700 });
    const entries = Object.create(null);
    const files = [];
    for (const file of source.files) {
      const destination = path.resolve(root, ...file.path.split('/'));
      if (!destination.startsWith(root + path.sep)) throw new Error('Invalid GitHub archive destination');
      await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      await writeFile(destination, redact(file.content), { mode: 0o600, flag: 'wx' });
      const content = await readFile(destination);
      entries['source/' + file.path] = content;
      files.push({ path: file.path, bytes: content.length });
    }
    const manifest = {
      repository: source.repository, commit: source.commit, ref: source.ref, scope: source.scope,
      mode: source.mode, files, eligibleCount: source.eligibleCount, excludedCount: source.excludedCount,
      treeTruncated: Boolean(source.treeTruncated), manifestTruncated: Boolean(source.manifestTruncated),
      skipped: source.skipped || [], warning: source.warning || null, executed: false
    };
    const manifestPath = path.join(directory, 'projectlog-manifest.json');
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600, flag: 'wx' });
    entries['projectlog-manifest.json'] = await readFile(manifestPath);
    const name = 'github-source-' + source.commit.slice(0, 12) + '.zip';
    const archivePath = path.join(directory, name);
    await writeFile(archivePath, zipSync(entries, { level: 6 }), { mode: 0o600, flag: 'wx' });
    return { path: archivePath, name, manifest, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

module.exports = { createGitHubArchive };

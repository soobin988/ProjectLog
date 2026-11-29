const test = require('node:test');
const assert = require('node:assert/strict');
const { createGitHubCache } = require('../services/github-cache');
const { ruleSelection, importDependencies } = require('../services/github-selection');
const { repositoryResult } = require('../services/repository-analysis');
const { feedbackSettings } = require('../services/openai-settings');
const { loadWorkspace, saveWorkspace } = require('../services/workspace-store');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

test('shared GitHub cache coalesces requests, bounds memory, expires and replaces without double accounting', async () => {
  const cache = createGitHubCache(16);
  let downloads = 0;
  const load = async () => { downloads++; await new Promise(resolve => setImmediate(resolve)); return 'blob'; };
  assert.deepEqual(await Promise.all([cache.getOrLoad('sha', load, 1000), cache.getOrLoad('sha', load, 1000)]), ['blob','blob']);
  assert.equal(downloads, 1);
  assert.equal(cache.stats().bytes, 8);
  await cache.getOrLoad('tree', async () => 'tree', -1);
  assert.equal(cache.stats().entries, 1);
  await cache.getOrLoad('sha', load, 1000);
  assert.equal(cache.stats().bytes, 8);
  await cache.getOrLoad('large', async () => '123456789', 1000);
  assert.ok(cache.stats().bytes <= 16);
  await assert.rejects(cache.getOrLoad('failure', async () => { throw new Error('failed'); }, 1000));
  assert.equal(cache.stats().pending, 0);
  assert.equal(await cache.getOrLoad('failure', async () => 'ok', 1000), 'ok');
});

test('rules prioritize explicit files and local imports before generic entry points', () => {
  const files = ['README.md','app.js','package.json','services/mysql.js','routes/auth.js','services/mail.js','views/auth.ejs'].map(path => ({ path, size: 10 }));
  const selection = ruleSelection(files, 'routes/auth.js 이메일 인증 검토');
  assert.equal(selection.paths[0], 'routes/auth.js');
  assert.equal(selection.specific, true);
  const deps = importDependencies([{ path: 'routes/auth.js', content: 'const mail=require("../services/mail"); import "../views/auth.ejs"; import fs from "node:fs";' }], new Set(files.map(file => file.path)));
  assert.deepEqual(deps.paths, ['services/mail.js','views/auth.ejs']);
  assert.deepEqual(deps.missing, []);
});

test('repository provenance stores only model-reported delivered paths and never fabricates commits', () => {
  const source = { repository: 'team/repo', commit: 'a'.repeat(40), files: [{ path: 'auth.js', content: 'private code' }], skipped: [] };
  const result = repositoryResult(JSON.stringify({ answer: 'Review', analyzed_files: ['auth.js','auth.js','unknown.js'] }), source, { model: 'test', reasoning: { effort: 'medium' } });
  assert.deepEqual(result.analysis.analyzedFiles, ['auth.js']);
  assert.ok(!JSON.stringify(result.analysis).includes('private code'));
  assert.equal(repositoryResult('{"answer":"Could not open ZIP","analyzed_files":[]}', source, { model: 'test' }).analysis, null);
  assert.equal(repositoryResult('{"answer":"Review","analyzed_files":["auth.js"]}', { ...source, commit: '' }, { model: 'test' }).analysis, null);
});

test('only explicit repository-wide reviews get the deep output/reasoning budget', () => {
  const source = { files: [{ path: 'app.js' }], scope: '' };
  assert.equal(feedbackSettings('이메일 인증 검토', source).max_output_tokens, 6000);
  assert.equal(feedbackSettings('프로젝트 전체 심층 분석', source).max_output_tokens, 16000);
  assert.equal(feedbackSettings('프로젝트 전체 심층 분석', null).max_output_tokens, 6000);
  assert.equal(feedbackSettings('프로젝트 전체 심층 분석', { ...source, scope: 'src/auth' }).max_output_tokens, 6000);
});

test('partial reads preserve refresh options and cannot be saved as complete workspaces', async () => {
  const db = { beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {},
    execute: async sql => sql.startsWith('SELECT version') ? [[{ version: 0, storage_version: 1 }]] : [[]] };
  const pool = { getConnection: async () => db };
  const options = { projectId: 'p', nodeId: 'n', history: false, nodes: false, todos: false, alerts: false, readOnly: true };
  const workspace = await loadWorkspace(pool, 10000, options);
  assert.deepEqual(workspace.options, options);
  await assert.rejects(saveWorkspace(pool, workspace, workspace.records), /partial read-only/);
});

test('refreshWorkspace reuses the original scope instead of widening it', async () => {
  const options = { readOnly: true, projectId: 'project', nodeId: 'node', history: false };
  const current = { uid: 10000, options }, calls = [];
  const context = { module: { exports: {} }, __dirname: path.resolve(__dirname, '..'), process,
    require: name => {
      if (name === './services/mysql') return { pool: {}, ready: async () => ({}) };
      if (name === './services/workspace-store') return { loadWorkspace: async (pool, uid, received) => { calls.push(received); return { uid, options: received }; } };
      if (name === 'node:async_hooks') return { AsyncLocalStorage: class { getStore() { return current; } } };
      return require(name);
    } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../db.js'), 'utf8'), context);
  await context.module.exports.refreshWorkspace();
  assert.equal(calls[0], options);
});

// Only disposable loopback databases. Never accepts the production connection variable.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');

async function main() {
  const root = path.resolve(process.argv[2] || path.join(__dirname, '..'));
  const size = process.argv[3] || 'small';
  const url = new URL(process.env.PROJECT_LOG_TEST_MYSQL_URL || '');
  if (!['127.0.0.1','localhost'].includes(url.hostname) || !/^projectlog_test_benchmark_[a-z0-9_]+$/i.test(url.pathname.slice(1))) throw new Error('Use a disposable loopback projectlog_test_benchmark_* database');
  process.env.PROJECT_LOG_MYSQL_URL = url.href;
  process.env.OPENAI_API_KEY = 'mock-only';
  process.env.PROJECT_LOG_DEVELOPER_UID = '10000';
  const local = file => require(path.join(root, file));
  let modelCalls = 0;
  require.cache[require.resolve(path.join(root, 'services/openai'))] = { exports: { responses: { create: async () => {
    modelCalls++;
    return { status: 'completed', output_text: 'Mock review for benchmark', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
  } } } };
  const { pool, ready, portfolioDb } = local('services/mysql');
  await ready(); await portfolioDb(); await local('services/member-usage').usageDb();
  const [[count]] = await pool.query('SELECT COUNT(*) n FROM projectlog_users');
  if (Number(count.n)) throw new Error('Benchmark needs an empty database; no existing data will be overwritten');
  const { stableId } = local('services/workspace-store');
  const id = (...parts) => stableId('benchmark', ...parts);
  const projectCount = size === 'large' ? 40 : 3;
  const nodesPerProject = size === 'large' ? 25 : 5;
  const projects = [], nodes = [], revisions = [], feedbacks = [], actions = [], activities = [], todos = [];
  const today = '2026-11-29';
  await pool.query("INSERT INTO projectlog_users(uid,username,display_name) VALUES(10000,'benchmark','Benchmark')");
  await pool.query('INSERT INTO projectlog_workspaces(uid,storage_version) VALUES(10000,1)');
  const token = 'b'.repeat(43);
  await pool.execute('INSERT INTO projectlog_sessions(token_hash,uid,expires_at) VALUES(?,10000,UTC_TIMESTAMP()+INTERVAL 1 DAY)', [createHash('sha256').update(token).digest()]);
  for (let p = 0; p < projectCount; p++) {
    const projectId = id('p', p);
    projects.push([projectId, 10000, 'Project ' + p, '', 'Node', 50, '#007fff', 'development', 'folder', p]);
    for (let n = 0; n < nodesPerProject; n++) {
      const nodeId = id('n', p, n);
      nodes.push([nodeId, projectId, 'Node ' + n, 'Node note ' + 'n'.repeat(256), today, '', '', n]);
      for (let v = 1; v <= 3; v++) revisions.push([id('r', p, n, v), nodeId, v, 'code ' + 'c'.repeat(1024), '', '', 'Node ' + n, 'snapshot']);
      for (let f = 0; f < 2; f++) {
        const feedbackId = id('f', p, n, f);
        const rowId = stableId('feedback', nodeId, feedbackId);
        feedbacks.push([rowId, nodeId, feedbackId, 'strict', '문제점 중심', 'Review', 'Feedback ' + 't'.repeat(2048), '[]', '[]', f]);
        for (let a = 0; a < 3; a++) actions.push([id('a', p, n, f, a), rowId, nodeId, 'Action', a === 2 ? 'success' : 'failed', '', new Date(Date.UTC(2026, 10, 29, 0, a))]);
      }
      activities.push([10000, projectId, nodeId, 'node_created', 'created']);
    }
    todos.push([id('t', p), 10000, projectId, 'Todo', '', 'pending', p]);
  }
  async function insert(table, columns, rows) {
    for (let i = 0; i < rows.length; i += 100) {
      const chunk = rows.slice(i, i + 100);
      await pool.query(`INSERT INTO ${table} (${columns}) VALUES ${chunk.map(row => '(' + row.map(() => '?').join(',') + ')').join(',')}`, chunk.flat());
    }
  }
  await insert('projects','id,user_id,title,description,technologies,progress,color,category,icon,sort_order',projects);
  await insert('nodes','id,project_id,title,content,work_date,action_content,result_content,sort_order',nodes);
  await insert('node_revisions','id,node_id,version,content,github,related_link,snapshot_title,snapshot_content',revisions);
  await insert('feedbacks','id,node_id,public_id,mode,style,request_content,content,highlights,underlines,sort_order',feedbacks);
  await insert('feedback_actions','id,feedback_id,node_id,action_content,result,result_note,created_at',actions);
  await insert('activity_logs','user_id,project_id,node_id,activity_type,description',activities);
  await insert('todos','id,user_id,project_id,title,description,status,sort_order',todos);
  const server = local('app').listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const headers = { Cookie: 'projectlog=' + token };
  let measurement = null;
  const sqlLog = [];
  function instrument(target, method) {
    const original = target[method];
    target[method] = async function (sql, ...args) {
      const result = await original.call(this, sql, ...args);
      if (measurement && typeof sql === 'string') {
        measurement.sql++; measurement.writes += Number(/^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql));
        if (Array.isArray(result[0])) { measurement.rows += result[0].length; measurement.bytes += Buffer.byteLength(JSON.stringify(result[0])); }
        sqlLog.push({ operation: measurement.name, sql });
      }
      return result;
    };
  }
  instrument(pool, 'execute'); instrument(pool, 'query');
  const originalConnection = pool.getConnection;
  pool.getConnection = async function () {
    const connection = await originalConnection.call(this);
    instrument(connection, 'execute'); instrument(connection, 'query');
    const release = connection.release;
    connection.release = function () {
      // Pool PromiseConnection wrappers are per checkout; restore only release itself.
      this.release = release;
      return release.call(this);
    };
    return connection;
  };
  const results = [];
  async function request(name, route, body) {
    global.gc?.();
    measurement = { name, sql: 0, writes: 0, rows: 0, bytes: 0 };
    const startMemory = process.memoryUsage(), started = performance.now();
    const response = await fetch(base + route, { headers, ...(body ? { method: 'POST', body: new URLSearchParams(body), redirect: 'manual' } : {}) });
    await response.text();
    if (response.status >= 400) throw new Error(name + ' failed: ' + response.status);
    const endMemory = process.memoryUsage();
    results.push({ ...measurement, milliseconds: +(performance.now() - started).toFixed(2),
      rss: endMemory.rss, heapUsed: endMemory.heapUsed, rssDelta: endMemory.rss - startMemory.rss, heapDelta: endMemory.heapUsed - startMemory.heapUsed });
    measurement = null;
  }
  try {
    await (await fetch(base + '/', { headers })).text(); // Warm template/module caches for both versions.
    await request('dashboard', '/');
    await request('project_detail', '/projects/' + id('p', 0));
    await request('project_strip', '/projects/' + id('p', 0) + '/strip');
    await request('feedback_generate', '/projects/' + id('p', 0) + '/nodes/' + id('n', 0, 0) + '/feedback', { style: 'strict', request: 'Benchmark review', requestId: id('request') });
    await request('highlight', '/projects/' + id('p', 0) + '/nodes/' + id('n', 0, 0) + '/feedback/' + id('f', 0, 0, 0) + '/highlights', { operation: 'add', start: '0', end: '8', color: 'yellow' });
    await request('highlight_noop', '/projects/' + id('p', 0) + '/nodes/' + id('n', 0, 0) + '/feedback/' + id('f', 0, 0, 0) + '/highlights', { operation: 'add', start: '0', end: '8', color: 'yellow' });
    const file = process.argv[4];
    const result = { nodeVersion: process.version, size, fixture: { projects: projectCount, nodes: nodes.length, revisions: revisions.length, feedbacks: feedbacks.length, actions: actions.length }, results, modelCalls, sqlLog };
    if (file) await fs.writeFile(path.resolve(file), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ size, fixture: result.fixture, results, modelCalls }));
  } finally { await new Promise(resolve => server.close(resolve)); await pool.end(); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });

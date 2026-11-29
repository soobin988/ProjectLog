const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const url = process.env.PROJECT_LOG_UPGRADE_TEST_MYSQL_URL;
if (url && !/^projectlog_test_[a-z0-9_]+$/i.test(new URL(url).pathname.slice(1))) throw new Error('Isolated test database required');

test('performance upgrade transaction and migration regressions', { skip: !url }, async t => {
  process.env.PROJECT_LOG_MYSQL_URL = url;
  const { pool, ready, portfolioDb } = require('../services/mysql');
  const { persistWorkspace, loadWorkspace, saveWorkspace } = require('../services/workspace-store');
  const { saveGeneratedFeedback, updateFeedback } = require('../services/feedback-store');
  const { migrate } = require('../scripts/migrate-performance-upgrade');
  await ready(); await portfolioDb(); await require('../services/member-usage').usageDb();
  const sql = async (query, values = []) => (await pool.execute(query, values))[0];
  const projectId = randomUUID(), nodeId = randomUUID(), secondNode = randomUUID();
  let feedback, feedbackRowId, analysis;
  try {
    await sql("INSERT INTO projectlog_users(uid,display_name) VALUES(10000,'first'),(10001,'second')");
    await sql('INSERT INTO projectlog_workspaces(uid,storage_version) VALUES(10000,1),(10001,1)');
    const records = { projects: [{ id: projectId, name: 'Project' }], nodes: [nodeId, secondNode].map(id => ({ id, projectId,
      title: 'Node', note: 'Original', date: '2026-11-29', feedback: [], revision: { code: 'original', files: [] } })), todos: [], readAlerts: [] };
    await persistWorkspace(pool, 10000, records);
    const starting = await loadWorkspace(pool, 10000);
    const originalRevision = starting.records.nodes[0].revision.id;
    feedback = { id: randomUUID(), mode: 'strict', style: 'Review', request: 'Review', text: 'Answer', revisionId: originalRevision, createdAt: new Date().toISOString() };
    analysis = { repositoryUrl: 'https://github.com/team/repo', repositoryName: 'team/repo', commitSha: 'a'.repeat(40), refName: 'main', scope: '',
      analyzedFiles: ['auth.js'], eligibleCount: 1, excludedCount: 0, coverage: { executed: false }, model: 'mock', reasoningEffort: 'medium' };
    const save = item => saveGeneratedFeedback(pool, { uid: 10000, generation: 0, projectId, nodeId, item, analysis });
    await t.test('in-flight node edits survive and feedback retains the captured revision', async () => {
      const changed = structuredClone(starting.records); changed.nodes[0].note = 'Edited during analysis';
      await saveWorkspace(pool, starting, changed, { generation: 0 });
      const result = await save(feedback); feedbackRowId = result.id;
      assert.equal((await sql('SELECT content FROM nodes WHERE id=?', [nodeId]))[0].content, 'Edited during analysis');
      assert.equal((await sql('SELECT revision_id FROM feedbacks WHERE id=?', [result.id]))[0].revision_id, originalRevision);
      const before = (await sql('SELECT version FROM projectlog_workspaces WHERE uid=10000'))[0].version;
      await save(feedback);
      assert.equal((await sql('SELECT COUNT(*) n FROM repository_analyses WHERE feedback_id=?', [result.id]))[0].n, 1);
      assert.equal((await sql('SELECT version FROM projectlog_workspaces WHERE uid=10000'))[0].version, before);
    });
    await t.test('direct updates preserve revisions, reject stale versions, and avoid no-op writes', async () => {
      const current = await loadWorkspace(pool, 10000), stale = await loadWorkspace(pool, 10000);
      const revisionCount = (await sql('SELECT COUNT(*) n FROM node_revisions'))[0].n;
      const update = (workspace, operation, value) => updateFeedback(pool, workspace, { uid: 10000, generation: 0, nodeId, feedbackId: feedback.id, operation, value });
      await update(current, 'highlights', [{ start: 0, end: 2, color: 'yellow' }]);
      await assert.rejects(update(stale, 'underlines', []), { status: 409 });
      const fresh = await loadWorkspace(pool, 10000);
      const unchanged = await update(fresh, 'highlights', [{ start: 0, end: 2, color: 'yellow' }]);
      assert.equal(unchanged.changed, false); assert.equal(unchanged.version, fresh.version);
      for (const [operation, value] of [['pin',true],['adopt',new Date().toISOString()],
        ['action',{ text: 'First attempt', result: 'fail', note: '' }],['action',{ text: 'Changed', result: 'success', note: '' }]]) {
        await update(await loadWorkspace(pool, 10000), operation, value);
      }
      assert.equal((await sql('SELECT COUNT(*) n FROM node_revisions'))[0].n, revisionCount);
      assert.equal((await sql('SELECT COUNT(*) n FROM feedback_actions WHERE feedback_id=?', [feedbackRowId]))[0].n, 2);
      const [statistics] = await require('../services/workspace-statistics').projectStatistics(pool, 10000, projectId);
      assert.equal(statistics.actionSuccessRate, 50);
      assert.equal(statistics.latestActionSuccessRate, 100);
    });
    await t.test('provenance errors roll back feedback and deleted captured revisions become NULL', async () => {
      const count = (await sql('SELECT COUNT(*) n FROM feedbacks'))[0].n;
      await assert.rejects(saveGeneratedFeedback(pool, { uid: 10000, generation: 0, projectId, nodeId,
        item: { ...feedback, id: randomUUID() }, analysis: { ...analysis, commitSha: 'invalid' } }), /provenance/);
      assert.equal((await sql('SELECT COUNT(*) n FROM feedbacks'))[0].n, count);
      await sql('DELETE FROM node_revisions WHERE id=?', [originalRevision]);
      const result = await save({ ...feedback, id: randomUUID() });
      assert.equal((await sql('SELECT revision_id FROM feedbacks WHERE id=?', [result.id]))[0].revision_id, null);
    });
    await t.test('Seoul midnight boundaries retain the same calendar and completion dates', async () => {
      const ids = [randomUUID(), randomUUID(), randomUUID()];
      const instants = ['2026-11-28 14:59:59.999','2026-11-28 15:00:00.000','2026-11-29 15:00:00.000'];
      for (let i = 0; i < ids.length; i++) await sql(`INSERT INTO todos(id,user_id,project_id,title,description,status,completed_at,sort_order)
        VALUES(?,10000,?,'Boundary','','complete',?,?)`, [ids[i], projectId, instants[i], i]);
      const workspace = await loadWorkspace(pool, 10000);
      const data = await require('../services/dashboard-data').dashboardData(pool, 10000, { view: 'week', date: '2026-11-29' }, '2026-11-29', workspace.records.projects);
      const entries = data.entries.filter(entry => ids.includes(entry.todo?.id));
      assert.deepEqual(entries.map(entry => [entry.todo.id, entry.date]), [[ids[1],'2026-11-29'],[ids[0],'2026-11-28']]);
      const calendarIds = data.calendar.weeks.flatMap(week => week.todos.flatMap(groups => groups.flatMap(group => group.items.map(item => item.id))));
      assert.ok(calendarIds.includes(ids[0]) && calendarIds.includes(ids[1]) && !calendarIds.includes(ids[2]));
      const list = await require('../services/todo-list').todoList(10000, { completedOn: '2026-11-29' });
      assert.deepEqual(list.items.map(item => item.id), [ids[1]]);
    });
    await t.test('ownership, mismatched revisions/actions, generation and deleted nodes are enforced', async () => {
      const other = await loadWorkspace(pool, 10001);
      await assert.rejects(updateFeedback(pool, other, { uid: 10001, generation: 0, nodeId, feedbackId: feedback.id, operation: 'pin', value: true }), { status: 409 });
      const [[revision]] = await pool.execute('SELECT id FROM node_revisions WHERE node_id=?', [secondNode]);
      await assert.rejects(save({ ...feedback, id: randomUUID(), revisionId: revision.id }), /another node/);
      await assert.rejects(sql('INSERT INTO feedback_actions(id,feedback_id,node_id,action_content,result_note) VALUES(?,?,?,?,?)', [randomUUID(), feedbackRowId, secondNode, 'bad','']), { code: 'ER_NO_REFERENCED_ROW_2' });
      await sql('INSERT INTO projectlog_member_epochs(uid,generation) VALUES(10000,1)');
      await assert.rejects(save({ ...feedback, id: randomUUID() }), { status: 409 });
      await sql('UPDATE projectlog_member_epochs SET generation=0 WHERE uid=10000');
      await sql('DELETE FROM nodes WHERE id=?', [nodeId]);
      await assert.rejects(save({ ...feedback, id: randomUUID() }), { status: 409 });
      assert.equal((await sql('SELECT COUNT(*) n FROM repository_analyses'))[0].n, 0, 'provenance cascades on deletion');
    });
    await t.test('migration audits by default, backs up before apply, reruns, and matches fresh initialization', async () => {
      const db = await pool.getConnection();
      let backups = 0;
      try {
        await db.query('DROP TABLE repository_analyses');
        assert.equal((await migrate(db)).applied, false);
        assert.equal((await db.query("SHOW TABLES LIKE 'repository_analyses'"))[0].length, 0);
        await assert.rejects(migrate(db, { apply: true }), /offline/);
        await assert.rejects(migrate(db, { apply: true, offline: true, backup: async () => { throw new Error('backup failure'); } }), /backup failure/);
        assert.equal((await db.query("SHOW TABLES LIKE 'repository_analyses'"))[0].length, 0);
        await migrate(db, { apply: true, offline: true, backup: async () => { backups++; } });
        const before = (await db.query('SHOW CREATE TABLE repository_analyses'))[0][0]['Create Table'];
        await migrate(db, { apply: true, offline: true, backup: async () => { backups++; } });
        assert.equal((await db.query('SHOW CREATE TABLE repository_analyses'))[0][0]['Create Table'], before);
        assert.equal(backups, 2);
        const [columns] = await db.query(`SELECT TABLE_NAME,COLLATION_NAME FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA=DATABASE() AND ((TABLE_NAME='feedbacks' AND COLUMN_NAME='id') OR (TABLE_NAME='repository_analyses' AND COLUMN_NAME='feedback_id'))`);
        assert.equal(columns[0].COLLATION_NAME, columns[1].COLLATION_NAME);
      } finally { db.release(); }
    });
  } finally { await pool.end(); }
});

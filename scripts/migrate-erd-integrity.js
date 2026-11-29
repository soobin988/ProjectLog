const { pool, portfolioDb } = require('../services/mysql');
const { usageDb } = require('../services/member-usage');
const { exportSchema } = require('./export-schema');
const { backupDatabase } = require('../services/workspace-migration');
const path = require('node:path');

// Read-only audit. Optional links may legitimately be NULL after a deletion.
const checks = {
  action_node: `SELECT COUNT(*) AS n FROM feedback_actions a JOIN feedbacks f ON f.id=a.feedback_id WHERE a.node_id<>f.node_id`,
  file_revision: `SELECT COUNT(*) AS n FROM node_files f JOIN node_revisions r ON r.id=f.revision_id WHERE f.node_id<>r.node_id`,
  node_parent: `SELECT COUNT(*) AS n FROM nodes n JOIN nodes p ON p.id=n.parent_node_id WHERE n.project_id<>p.project_id`,
  activity_project: `SELECT COUNT(*) AS n FROM activity_logs a JOIN projects p ON p.id=a.project_id WHERE a.user_id<>p.user_id`,
  activity_node: `SELECT COUNT(*) AS n FROM activity_logs a JOIN nodes n ON n.id=a.node_id JOIN projects p ON p.id=n.project_id WHERE a.user_id<>p.user_id OR (a.project_id IS NOT NULL AND a.project_id<>n.project_id)`,
  activity_todo: `SELECT COUNT(*) AS n FROM activity_logs a JOIN todos t ON t.id=a.todo_id WHERE a.user_id<>t.user_id`,
  usage_project: `SELECT COUNT(*) AS n FROM projectlog_ai_usage a JOIN projects p ON p.id=a.project_id WHERE a.uid<>p.user_id`,
  usage_node: `SELECT COUNT(*) AS n FROM projectlog_ai_usage a JOIN nodes n ON n.id=a.node_id JOIN projects p ON p.id=n.project_id WHERE a.uid<>p.user_id OR (a.project_id IS NOT NULL AND a.project_id<>n.project_id)`,
  usage_feedback: `SELECT COUNT(*) AS n FROM projectlog_ai_usage a JOIN feedbacks f ON f.id=a.feedback_id JOIN nodes n ON n.id=f.node_id JOIN projects p ON p.id=n.project_id WHERE a.uid<>p.user_id OR (a.node_id IS NOT NULL AND a.node_id<>f.node_id) OR (a.project_id IS NOT NULL AND a.project_id<>n.project_id)`,
  request_owner: `SELECT COUNT(*) AS n FROM projectlog_feedback_requests r JOIN nodes n ON n.id=r.node_id JOIN projects p ON p.id=n.project_id WHERE r.user_id<>p.user_id`
};
async function audit(db) {
  const results = {};
  for (const [name, sql] of Object.entries(checks)) {
    const [[row]] = await db.query(sql);
    results[name] = Number(row.n);
  }
  const [[column]] = await db.query("SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='feedbacks' AND COLUMN_NAME='revision_id'");
  if (Number(column.n)) {
    const [[row]] = await db.query('SELECT COUNT(*) AS n FROM feedbacks f JOIN node_revisions r ON r.id=f.revision_id WHERE f.node_id<>r.node_id');
    results.feedback_revision = Number(row.n);
  }
  return results;
}
async function upgrade(db) {
  const [columns] = await db.query("SHOW COLUMNS FROM feedbacks LIKE 'revision_id'");
  if (!columns.length) await db.query('ALTER TABLE feedbacks ADD COLUMN revision_id CHAR(36) DEFAULT NULL');
  const [indexes] = await db.query("SHOW INDEX FROM feedbacks WHERE Key_name='uq_feedback_id_node'");
  if (!indexes.length) await db.query('ALTER TABLE feedbacks ADD UNIQUE KEY uq_feedback_id_node (id,node_id)');
  const foreignKeys = async table => (await db.execute(`SELECT CONSTRAINT_NAME AS name, COLUMN_NAME AS col, REFERENCED_TABLE_NAME AS parent
    FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND REFERENCED_TABLE_NAME IS NOT NULL
    ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION`, [table]))[0];
  if (!(await foreignKeys('feedbacks')).some(key => key.name === 'fk_feedback_revision')) {
    await db.query('ALTER TABLE feedbacks ADD CONSTRAINT fk_feedback_revision FOREIGN KEY (revision_id) REFERENCES node_revisions(id) ON DELETE SET NULL');
  }
  const keys = await foreignKeys('feedback_actions');
  if (!keys.some(key => key.name === 'fk_action_feedback_node')) {
    await db.query('ALTER TABLE feedback_actions ADD CONSTRAINT fk_action_feedback_node FOREIGN KEY (feedback_id,node_id) REFERENCES feedbacks(id,node_id) ON DELETE CASCADE');
  }
  // Drop the superseded single-column FK only after the stronger constraint exists.
  for (const name of new Set(keys.map(key => key.name))) {
    const parts = keys.filter(key => key.name === name);
    if (parts.length === 1 && parts[0].col === 'feedback_id' && parts[0].parent === 'feedbacks') {
      await db.query('ALTER TABLE feedback_actions DROP FOREIGN KEY ' + db.escapeId(name));
    }
  }
}
async function main() {
  if (!pool) throw new Error('PROJECT_LOG_MYSQL_URL is required');
  const apply = process.argv.includes('--apply');
  if (apply && !process.argv.includes('--offline')) throw new Error('Stop all app processes and add --offline before applying DDL');
  const db = await pool.getConnection();
  let locked = false;
  try {
    const [[lock]] = await db.query("SELECT GET_LOCK('projectlog_erd_integrity', 0) AS acquired");
    if (!lock.acquired) throw new Error('Another ERD migration is running');
    locked = true;
    const before = await audit(db);
    console.log('Relationship audit:', before);
    if (Object.values(before).some(Boolean)) throw new Error('Inconsistent links found. Stop and review manually; no data was changed.');
    if (!apply) return console.log('Audit only. No DDL or data changes.');
    const backup = await backupDatabase(db, process.env.PROJECT_LOG_BACKUPS || path.resolve(__dirname, '../backups'));
    console.log('Private backup saved:', backup);
    await upgrade(db);
    const after = await audit(db);
    if (Object.values(after).some(Boolean)) throw new Error('Post-upgrade audit failed');
    // Optional full export: initialize any missing ancillary tables before reading metadata.
    if (process.argv.includes('--export-schema')) {
      await portfolioDb(); await usageDb();
      const metadata = await exportSchema(db);
      console.log('Exported:', metadata.tables.length, 'tables,', new Set(metadata.relations.map(r => r.child + ':' + r.constraintName)).size, 'FK constraints');
    }
    console.log('ERD migration complete.');
  } finally {
    if (locked) await db.query("SELECT RELEASE_LOCK('projectlog_erd_integrity')");
    db.release();
  }
}
if (require.main === module) main().catch(error => { console.error('ERD migration stopped:', error.message); process.exitCode = 1; }).finally(() => pool?.end());
module.exports = { audit, upgrade };

const path = require('node:path');
const { spawn } = require('node:child_process');
const { pool } = require('../services/mysql');
const { audit } = require('./migrate-erd-integrity');
const { createRepositoryAnalysisTable } = require('../services/repository-analysis');

async function inspect(db) {
  const results = await audit(db);
  const checks = {
    activity_todo_project: `SELECT COUNT(*) n FROM activity_logs a JOIN todos t ON t.id=a.todo_id
      WHERE a.project_id IS NOT NULL AND t.project_id IS NOT NULL AND a.project_id<>t.project_id`,
    todo_source: `SELECT COUNT(*) n FROM todos t JOIN feedbacks f ON f.id=t.feedback_id JOIN nodes n ON n.id=f.node_id
      JOIN projects p ON p.id=n.project_id WHERE t.user_id<>p.user_id OR (t.project_id IS NOT NULL AND t.project_id<>p.id)`
  };
  for (const [name, sql] of Object.entries(checks)) results[name] = Number((await db.query(sql))[0][0].n);
  const [keys] = await db.query(`SELECT CONSTRAINT_NAME name FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA=DATABASE() AND CONSTRAINT_NAME IN ('fk_feedback_revision','fk_action_feedback_node')`);
  if (keys.length !== 2) throw new Error('Existing ERD integrity migration must be verified first; it will not be reapplied automatically.');
  return results;
}
function backupOffline() {
  return new Promise((resolve, reject) => {
    // Existing backup script streams mysqldump --quick to disk; never buffers whole tables in Node.
    const child = spawn(process.execPath, [path.join(__dirname, 'backup.cjs'), '--offline'], { stdio: 'inherit', windowsHide: true });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('Streaming backup failed; no DDL was applied.')));
  });
}
async function migrate(db, { apply = false, offline = false, backup = backupOffline } = {}) {
  const before = await inspect(db);
  if (Object.values(before).some(Boolean)) throw new Error('Inconsistent relationships found; no automatic repair or deletion is allowed.');
  if (!apply) return { applied: false, audit: before };
  if (!offline) throw new Error('Stop every app process and add --offline before applying DDL.');
  const [[lock]] = await db.query("SELECT GET_LOCK('projectlog_performance_upgrade',0) acquired");
  if (!lock.acquired) throw new Error('Another performance migration is running.');
  try {
    await backup();
    await createRepositoryAnalysisTable(db);
    return { applied: true, audit: await inspect(db) };
  } finally { await db.query("SELECT RELEASE_LOCK('projectlog_performance_upgrade')"); }
}
async function main() {
  if (!pool) throw new Error('PROJECT_LOG_MYSQL_URL is required');
  const db = await pool.getConnection();
  try { console.log(await migrate(db, { apply: process.argv.includes('--apply'), offline: process.argv.includes('--offline') })); }
  finally { db.release(); }
}
if (require.main === module) main().catch(error => { console.error('Performance migration stopped:', error.message); process.exitCode = 1; }).finally(() => pool?.end());
module.exports = { inspect, migrate };

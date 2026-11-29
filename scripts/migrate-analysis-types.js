const path = require('node:path');
const { spawn } = require('node:child_process');
const { pool } = require('../services/mysql');
const { missingAnalysisColumns, upgradeAnalysisColumns } = require('../services/analysis-schema');

async function migrate(db, { apply = false, offline = false, backup } = {}) {
  const missing = await missingAnalysisColumns(db);
  if (!apply || !missing.length) return { applied: false, missing };
  if (!offline) throw new Error('Stop all app processes and add --offline before applying DDL.');
  if (!backup) throw new Error('A successful offline backup is required before migration.');
  const [[lock]] = await db.query("SELECT GET_LOCK('projectlog_analysis_types',0) acquired");
  if (!lock.acquired) throw new Error('Another analysis migration is running.');
  try { await backup(); await upgradeAnalysisColumns(db); return { applied: true, missing: await missingAnalysisColumns(db) }; }
  finally { await db.query("SELECT RELEASE_LOCK('projectlog_analysis_types')"); }
}
async function backup() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'backup.cjs'), '--offline'], { stdio: 'inherit', windowsHide: true });
    child.once('error', reject); child.once('close', code => code === 0 ? resolve() : reject(new Error('Streaming backup failed; no DDL was applied.')));
  });
}
async function main() {
  if (!pool) throw new Error('PROJECT_LOG_MYSQL_URL is required');
  const db = await pool.getConnection();
  try { console.log(await migrate(db, { apply: process.argv.includes('--apply'), offline: process.argv.includes('--offline'), backup })); }
  finally { db.release(); }
}
if (require.main === module) main().catch(error => { console.error('Analysis migration stopped:', error.message); process.exitCode = 1; }).finally(() => pool?.end());
module.exports = { migrate };

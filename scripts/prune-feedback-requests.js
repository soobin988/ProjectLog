const { pool } = require('../services/mysql');
async function main() {
  if (!pool) throw new Error('PROJECT_LOG_MYSQL_URL is required');
  // Keep saved request IDs for idempotency, and ready/generating requests for recovery.
  const filter = "status='failed' AND payload IS NULL AND updated_at < UTC_TIMESTAMP(3) - INTERVAL 30 DAY";
  const [[row]] = await pool.query('SELECT COUNT(*) AS n FROM projectlog_feedback_requests WHERE ' + filter);
  console.log('Failed requests eligible for cleanup:', Number(row.n));
  if (!process.argv.includes('--apply')) return;
  const [result] = await pool.query('DELETE FROM projectlog_feedback_requests WHERE ' + filter + ' ORDER BY updated_at LIMIT 1000');
  console.log('Deleted failed request records:', result.affectedRows);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => pool?.end());

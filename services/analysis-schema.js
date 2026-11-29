const analysisColumns = {
  analysis_type: 'VARCHAR(20) NULL', prompt_version: 'VARCHAR(160) NULL', analysis_depth: 'VARCHAR(20) NULL',
  reasoning_effort: 'VARCHAR(20) NULL', max_output_tokens: 'INT UNSIGNED NULL'
};
async function missingAnalysisColumns(db) {
  const [columns] = await db.query(`SELECT COLUMN_NAME FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='projectlog_ai_usage'`);
  const present = new Set(columns.map(column => column.COLUMN_NAME));
  return columns.length ? Object.keys(analysisColumns).filter(column => !present.has(column)) : [];
}
async function upgradeAnalysisColumns(db) {
  const missing = await missingAnalysisColumns(db);
  for (const column of missing) await db.query(`ALTER TABLE projectlog_ai_usage ADD COLUMN ${column} ${analysisColumns[column]}`);
}
module.exports = { analysisColumns, missingAnalysisColumns, upgradeAnalysisColumns };

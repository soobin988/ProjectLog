async function createRepositoryAnalysisTable(db) {
  const [[column]] = await db.query(`SELECT CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='feedbacks' AND COLUMN_NAME='id'`);
  if (!column || !/^[a-z0-9_]+$/i.test(column.charset) || !/^[a-z0-9_]+$/i.test(column.collation)) throw new Error('Feedback key metadata is required');
  await db.query(`CREATE TABLE IF NOT EXISTS repository_analyses (
    feedback_id CHAR(36) CHARACTER SET ${column.charset} COLLATE ${column.collation} PRIMARY KEY,
    repository_url VARCHAR(2048) NOT NULL, repository_name VARCHAR(255) NOT NULL,
    commit_sha CHAR(40) NOT NULL, ref_name VARCHAR(255) NOT NULL, scope VARCHAR(2048) NOT NULL,
    analyzed_files JSON NOT NULL, excluded_count INT UNSIGNED NOT NULL, eligible_count INT UNSIGNED NOT NULL,
    coverage JSON NOT NULL, model VARCHAR(100) NOT NULL, reasoning_effort VARCHAR(20) NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    CONSTRAINT fk_repository_analysis_feedback FOREIGN KEY (feedback_id) REFERENCES feedbacks(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}

function repositoryResult(answerText, source, settings) {
  if (!source?.files?.length) return { text: answerText, analysis: null };
  const result = JSON.parse(answerText);
  if (typeof result.answer !== 'string' || !result.answer.trim() || !Array.isArray(result.analyzed_files)) throw new Error('Invalid repository analysis response');
  const delivered = new Set(source.files.map(file => file.path));
  const analyzed = [...new Set(result.analyzed_files.filter(file => typeof file === 'string')
    .map(file => delivered.has(file) ? file : file.startsWith('source/') ? file.slice(7) : file))].filter(file => delivered.has(file));
  // Empty/missing inspection evidence must never become a successful provenance record.
  const analysis = analyzed.length && /^[a-f0-9]{40}$/i.test(source.commit) ? {
    repositoryUrl: 'https://github.com/' + source.repository, repositoryName: source.repository,
    commitSha: source.commit, refName: source.ref || '', scope: source.scope || '', analyzedFiles: analyzed,
    excludedCount: source.excludedCount || 0, eligibleCount: source.eligibleCount || 0,
    coverage: { deliveredFiles: [...delivered], treeTruncated: Boolean(source.treeTruncated),
      manifestTruncated: Boolean(source.manifestTruncated), skipped: source.skipped || [], warning: source.warning || null,
      evidence: 'model-reported-file-inspection', executed: false },
    model: settings.model, reasoningEffort: settings.reasoning?.effort || 'unsupported'
  } : null;
  return { text: result.answer.trim(), analysis };
}

const repositoryResponseFormat = { format: { type: 'json_schema', name: 'repository_review', strict: true,
  schema: { type: 'object', properties: { answer: { type: 'string' }, analyzed_files: { type: 'array', items: { type: 'string' } } },
    required: ['answer', 'analyzed_files'], additionalProperties: false } } };

module.exports = { createRepositoryAnalysisTable, repositoryResult, repositoryResponseFormat };

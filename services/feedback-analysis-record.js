const { usageDb } = require('./member-usage');
const { typeLabels, depthLabels } = require('./analysis-settings');
async function recordFeedbackAnalysis(db, { uid, projectId, nodeId, feedbackId, record }) {
  if (!record) return;
  const { type, promptVersion, depth, model, reasoningEffort, maxOutputTokens, usageId, usage } = record;
  if (!Object.hasOwn(typeLabels, type) || type === 'auto' || !Object.hasOwn(depthLabels, depth) ||
      typeof promptVersion !== 'string' || promptVersion.length > 160 || typeof model !== 'string' || model.length > 100 ||
      !Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 32000) throw new Error('Invalid feedback analysis settings');
  const values = [type, promptVersion, depth, reasoningEffort || null, maxOutputTokens, model, feedbackId];
  if (usageId) {
    const [result] = await db.execute(`UPDATE projectlog_ai_usage SET analysis_type=?,prompt_version=?,analysis_depth=?,reasoning_effort=?,max_output_tokens=?,model=?,feedback_id=?
      WHERE id=? AND uid=? AND node_id=? AND (project_id IS NULL OR project_id=?) AND (feedback_id IS NULL OR feedback_id=?)`,
    [...values, usageId, uid, nodeId, projectId, feedbackId]);
    if (result.affectedRows !== 1) throw new Error('Feedback usage ownership changed');
  } else {
    // Usage logging is normally best effort; preserve actual settings atomically if its initial insert failed.
    const count = value => Number.isInteger(value) && value >= 0 && value <= 4294967295 ? value : null;
    await db.execute(`INSERT INTO projectlog_ai_usage (analysis_type,prompt_version,analysis_depth,reasoning_effort,max_output_tokens,model,feedback_id,
      uid,recorded_at,feature,succeeded,project_id,node_id,input_tokens,output_tokens,total_tokens)
      VALUES (?,?,?,?,?,?,?,?,?,'feedback',TRUE,?,?,?,?,?)`, [...values, uid, Math.floor(Date.now() / 1000), projectId, nodeId,
      count(usage?.input_tokens), count(usage?.output_tokens), count(usage?.total_tokens)]);
  }
}
async function loadFeedbackAnalysis(uid, nodeId, publicId) {
  const db = await usageDb();
  const [[row]] = await db.execute(`SELECT a.analysis_type,a.analysis_depth,a.prompt_version,a.model,a.reasoning_effort,a.max_output_tokens
    FROM projectlog_ai_usage a JOIN feedbacks f ON f.id=a.feedback_id JOIN nodes n ON n.id=f.node_id JOIN projects p ON p.id=n.project_id
    WHERE p.user_id=? AND a.uid=p.user_id AND f.node_id=? AND f.public_id=? AND a.analysis_type IS NOT NULL ORDER BY a.id DESC LIMIT 1`, [uid, nodeId, publicId]);
  return row || null;
}
module.exports = { recordFeedbackAnalysis, loadFeedbackAnalysis };

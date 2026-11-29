const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { stableId } = require('./workspace-store');
const { lockMemberGeneration } = require('./member-generation');
const conflict = () => Object.assign(new Error('Workspace changed'), { status: 409 });
const json = value => typeof value === 'string' ? JSON.parse(value) : value;

async function transaction(pool, uid, generation, run, expectedVersion) {
  const db = await pool.getConnection();
  try {
    await db.beginTransaction();
    await lockMemberGeneration(db, uid, generation);
    const [[workspace]] = await db.execute('SELECT version,storage_version FROM projectlog_workspaces WHERE uid=? FOR UPDATE', [uid]);
    if (!workspace || workspace.storage_version !== 1 || expectedVersion !== undefined && workspace.version !== expectedVersion) throw conflict();
    const result = await run(db);
    if (result.changed) {
      const [update] = await db.execute('UPDATE projectlog_workspaces SET version=version+1 WHERE uid=? AND version=? AND storage_version=1', [uid, workspace.version]);
      if (update.affectedRows !== 1) throw conflict();
    }
    await db.commit();
    return { ...result, version: workspace.version + Number(result.changed) };
  } catch (error) { await db.rollback(); throw error; }
  finally { db.release(); }
}

async function insertRepositoryAnalysis(db, id, analysis) {
  if (!analysis) return;
  if (!/^[a-f0-9]{40}$/i.test(analysis.commitSha) || !Array.isArray(analysis.analyzedFiles) || !analysis.analyzedFiles.length) throw new Error('Invalid repository provenance');
  await db.execute(`INSERT INTO repository_analyses
    (feedback_id,repository_url,repository_name,commit_sha,ref_name,scope,analyzed_files,excluded_count,eligible_count,coverage,model,reasoning_effort)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, [id, analysis.repositoryUrl, analysis.repositoryName, analysis.commitSha,
    analysis.refName, analysis.scope, JSON.stringify(analysis.analyzedFiles), analysis.excludedCount, analysis.eligibleCount,
    JSON.stringify(analysis.coverage), analysis.model, analysis.reasoningEffort]);
}

async function saveGeneratedFeedback(pool, { uid, generation, projectId, nodeId, item, analysis, analysisRecord }) {
  if (analysisRecord) await require('./member-usage').usageDb();
  return transaction(pool, uid, generation, async db => {
    const [[node]] = await db.execute(`SELECT n.id,n.title,n.project_id FROM nodes n JOIN projects p ON p.id=n.project_id
      WHERE n.id=? AND p.id=? AND p.user_id=? FOR UPDATE`, [nodeId, projectId, uid]);
    if (!node) throw conflict();
    const [[existing]] = await db.execute('SELECT id FROM feedbacks WHERE node_id=? AND public_id=?', [nodeId, item.id]);
    if (existing) return { changed: false, id: existing.id };
    let revisionId = item.revisionId || null;
    if (revisionId) {
      const [[revision]] = await db.execute('SELECT node_id FROM node_revisions WHERE id=? FOR SHARE', [revisionId]);
      if (revision && revision.node_id !== nodeId) throw new Error('Feedback revision belongs to another node');
      if (!revision) revisionId = null;
    }
    let previous = null;
    if (item.regeneratedFrom) [[previous]] = await db.execute('SELECT id FROM feedbacks WHERE node_id=? AND public_id=?', [nodeId, item.regeneratedFrom]);
    const id = stableId('feedback', nodeId, item.id);
    await db.execute('UPDATE feedbacks SET sort_order=sort_order+1 WHERE node_id=?', [nodeId]);
    await db.execute(`INSERT INTO feedbacks (id,node_id,revision_id,public_id,is_legacy,mode,style,request_content,content,
      selected,pinned,regenerated_from,highlights,underlines,sort_order,created_at) VALUES (?,?,?,?,FALSE,?,?,?,?,FALSE,FALSE,?,'[]','[]',0,?)`,
    [id, nodeId, revisionId, item.id, item.mode || '', item.style || '', item.request || '', item.text || '', previous?.id || null, new Date(item.createdAt)]);
    await insertRepositoryAnalysis(db, id, analysis);
    await require('./feedback-analysis-record').recordFeedbackAnalysis(db, { uid, projectId, nodeId, feedbackId: id, record: analysisRecord });
    await db.execute(`INSERT INTO activity_logs (user_id,project_id,node_id,activity_type,description)
      VALUES (?,?,?,'feedback_created',?)`, [uid, projectId, nodeId, node.title]);
    await db.execute(`INSERT INTO alerts (user_id,alert_key,node_id,feedback_id,type,message,is_read,created_at)
      VALUES (?,?,?,?,'feedback',?,FALSE,?)`, [uid, 'feedback-' + nodeId + '-' + item.id, nodeId, id, node.title, new Date(item.createdAt)]);
    return { changed: true, id };
  });
}

async function updateFeedback(pool, current, { uid, generation, nodeId, feedbackId, operation, value }) {
  return transaction(pool, uid, generation, async db => {
    const [[row]] = await db.execute(`SELECT f.id,f.node_id,f.adopted_at,f.highlights,f.underlines,f.pinned,n.project_id
      FROM feedbacks f JOIN nodes n ON n.id=f.node_id JOIN projects p ON p.id=n.project_id
      WHERE p.user_id=? AND f.node_id=? AND f.public_id=? FOR UPDATE`, [uid, nodeId, feedbackId]);
    if (!row) throw conflict();
    let changed = false;
    if (['highlights', 'underlines'].includes(operation)) {
      if (!Array.isArray(value)) throw new Error('Invalid feedback ranges');
      if (!same(json(row[operation]), value)) {
        await db.execute(`UPDATE feedbacks SET ${operation}=? WHERE id=?`, [JSON.stringify(value), row.id]);
        changed = true;
      }
    } else if (operation === 'pin') {
      if (Boolean(row.pinned) !== Boolean(value)) {
        if (value) await db.execute('UPDATE feedbacks SET pinned=FALSE WHERE node_id=? AND pinned=TRUE', [nodeId]);
        await db.execute('UPDATE feedbacks SET pinned=? WHERE id=?', [Boolean(value), row.id]);
        changed = true;
      }
    } else if (operation === 'adopt') {
      if (!row.adopted_at) {
        await db.execute('UPDATE feedbacks SET selected=TRUE,adopted_at=? WHERE id=?', [new Date(value), row.id]);
        changed = true;
      }
    } else if (operation === 'action') {
      if (!row.adopted_at) throw conflict();
      const result = value.result === 'success' ? 'success' : ['fail','failed'].includes(value.result) ? 'failed' : 'pending';
      const [[last]] = await db.execute('SELECT action_content,result,result_note FROM feedback_actions WHERE feedback_id=? ORDER BY created_at DESC,id DESC LIMIT 1', [row.id]);
      if (!last || last.action_content !== value.text || last.result !== result || last.result_note !== value.note) {
        await db.execute(`INSERT INTO feedback_actions (id,feedback_id,node_id,action_content,result,result_note) VALUES (?,?,?,?,?,?)`,
          [randomUUID(), row.id, nodeId, value.text, result, value.note]);
        await db.execute(`INSERT INTO activity_logs (user_id,project_id,node_id,activity_type,description) VALUES (?,?,?,'feedback_action',?)`,
          [uid, row.project_id, nodeId, value.text]);
        changed = true;
      }
    } else throw new Error('Invalid feedback update');
    return { changed, id: row.id };
  }, current.version);
}

module.exports = { saveGeneratedFeedback, updateFeedback };

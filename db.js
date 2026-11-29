const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { pool, ready } = require('./services/mysql');
const { loadWorkspace, saveWorkspace } = require('./services/workspace-store');

const dataFile = process.env.PROJECT_LOG_DATA_FILE || path.join(__dirname, 'project-log-data.json');
const uploadDirectory = path.resolve(dataFile + '.uploads');

if (!pool) throw new Error('PROJECT_LOG_MYSQL_URL을 설정하세요. 핵심 작업 기록은 MySQL 관계형 테이블에 저장합니다.');
const workspace = new AsyncLocalStorage();

function recordsFor(key) {
  return new Proxy([], {
    get(target, property) {
      const current = workspace.getStore();
      if (!current) throw new Error('A member workspace context is required');
      const records = current.records[key];
      const value = records[property];
      return typeof value === 'function' ? value.bind(records) : value;
    }
  });
}

const projects = recordsFor('projects');
const nodes = recordsFor('nodes');
const todos = recordsFor('todos');
const readAlerts = recordsFor('readAlerts');

async function readWorkspace(uid, options) {
  const connection = await ready();
  return loadWorkspace(connection, uid, options);
}

async function useWorkspace(req, res, next) {
  let options;
  if (req.method === 'GET' || req.method === 'HEAD') {
    options = { readOnly: true, history: req.path.endsWith('/revisions') };
    if (req.path === '/' || req.path === '/projects' || /^\/todos(?:\/|$)/.test(req.path) || /^\/portfolio\/[^/]+\/files\//.test(req.path)) {
      options.nodes = false;
      options.alerts = false;
      options.todos = false;
    }
    const projectPath = /^\/projects\/([^/]+)(?:\/|$)/.exec(req.path);
    if (projectPath) options.projectId = projectPath[1];
    const strip = /^\/projects\/([^/]+)\/strip$/.exec(req.path);
    if (strip) Object.assign(options, { projectId: strip[1], todos: false, alerts: false, summary: true });
    if (/^\/projects\/[^/]+\/statistics$/.test(req.path)) Object.assign(options, { nodes: false, todos: false, alerts: false });
  }
  if (req.method === 'POST' && /^\/todos(?:\/|$)/.test(req.path)) {
    options = { nodes: false, alerts: false, scope: 'todos' };
  }
  if (req.method === 'POST' && req.path === '/projects') {
    options = { nodes: false, todos: false, alerts: false, scope: 'projects' };
  }
  const projectWrite = req.method === 'POST' && /^\/projects\/([^/]+)(?:\/|$)/.exec(req.path);
  if (projectWrite) options = { projectId: projectWrite[1], history: false, scope: 'project' };
  const feedbackWrite = req.method === 'POST' && /^\/projects\/([^/]+)\/nodes\/([^/]+)\/feedback(?:\/([^/]+)\/(pin|highlights|adopt|action))?$/.exec(req.path);
  if (feedbackWrite) options = { readOnly: true, projectId: feedbackWrite[1], nodeId: feedbackWrite[2],
    feedbackKey: feedbackWrite[3], history: false, todos: false, alerts: false,
    ...(feedbackWrite[4] ? { revisions: false, files: false, actions: feedbackWrite[4] === 'action' ? 'latest' : false } : { actions: false }) };
  if (/^\/portfolio(?:\/|$)/.test(req.path)) {
    const match = /^\/portfolio\/([0-9a-f-]{36})(?:\/|$)/i.exec(req.path);
    if (match) req.portfolio = await require('./services/portfolio-store').get(req.user.uid, match[1]);
    options = { readOnly: true, history: false, todos: false, alerts: false,
      nodes: Boolean(req.portfolio?.projectId), projectId: req.portfolio?.projectId };
  }
  workspace.run(await readWorkspace(req.user.uid, options), next);
}

async function refreshWorkspace() {
  const current = workspace.getStore();
  if (current) Object.assign(current, await readWorkspace(current.uid, current.options));
}

async function saveData(nextProjects, nextNodes, nextTodos = todos, nextReadAlerts = readAlerts, transactionOptions) {
  const records = {
    projects: [...nextProjects], nodes: [...nextNodes], todos: [...nextTodos], readAlerts: [...nextReadAlerts]
  };
  const current = workspace.getStore();
  if (current) {
    const connection = await ready();
    return saveWorkspace(connection, current, records, transactionOptions);
  }
  throw new Error('A member workspace context is required');
}

async function changeFeedback(options) {
  const current = workspace.getStore();
  if (!current) throw new Error('A member workspace context is required');
  const result = await require('./services/feedback-store').updateFeedback(await ready(), current, { ...options, uid: current.uid });
  current.version = result.version;
  return result;
}

async function storeGeneratedFeedback(options) {
  return require('./services/feedback-store').saveGeneratedFeedback(await ready(), options);
}

module.exports = { projects, nodes, todos, readAlerts, saveData, dataFile, uploadDirectory, useWorkspace, refreshWorkspace, changeFeedback, storeGeneratedFeedback };

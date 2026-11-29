// Public source inspection only. Repository code is never executed.
const MAX_CHARS = 60000;
const MAX_FILE_BYTES = 30000;
const MAX_SELECTED = 15;
const { cache } = require('./github-cache');
const { ruleSelection, importDependencies } = require('./github-selection');
const shaPattern = /^[a-f0-9]{40}$/i;
const excludedFolders = /^(?:node_modules|vendor|dist|build|coverage|\.git|\.next|\.nuxt|\.venv|venv|__pycache__|uploads?|backups?|target|bin|obj)$/i;
const textExtensions = /\.(?:[cm]?[jt]sx?|json|md|txt|html?|css|scss|sass|less|ejs|vue|svelte|py|rb|php|go|rs|java|kt|kts|cs|c|h|cpp|hpp|sql|ya?ml|toml|ini|xml|graphql|gql|sh|ps1|dockerfile)$/i;

function eligible(path) {
  const parts = path.split('/');
  const name = parts.at(-1);
  if (parts.some(part => !part || part === '..' || /[\x00-\x1f\\]/.test(part)) || parts.slice(0, -1).some(part => excludedFolders.test(part))) return false;
  if (/^(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|composer\.lock|Cargo\.lock|poetry\.lock)$/i.test(name)) return false;
  if (/\.min\.[jc]ss?$|\.map$/i.test(name)) return false;
  if (/^(?:\.env(?:\.|$)|.*\.env$)/i.test(name)) return /^\.env\.(?:example|sample|template)$/i.test(name);
  if (/(?:secret|credential|password|token|private[-_]?key)/i.test(name) || /\.(?:pem|key|p12|pfx|keystore|dump|bak)$/i.test(name)) return false;
  return textExtensions.test(name) || /^(?:Dockerfile|Makefile|Procfile|Gemfile|\.gitignore|\.dockerignore)$/i.test(name);
}

function parseRepositoryUrl(input) {
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password) throw new Error('공개 github.com 저장소의 HTTPS 주소만 지원합니다.');
  const parts = url.pathname.replace(/\/$/, '').split('/').slice(1).map(decodeURIComponent);
  const [owner, rawRepo, kind, ...tail] = parts;
  const repo = rawRepo?.replace(/\.git$/, '');
  if (!/^[\w-]+$/.test(owner || '') || !/^[\w.-]+$/.test(repo || '') || repo === '.' || repo === '..') throw new Error('GitHub 저장소 주소를 확인해 주세요.');
  if (kind && (!['tree', 'blob', 'commit', 'pull'].includes(kind) || !tail.length)) throw new Error('저장소·브랜치·파일·커밋·PR 주소를 사용해 주세요.');
  if (tail.some(part => !part || part === '..' || /[\x00-\x1f\\]/.test(part))) throw new Error('GitHub 경로를 확인해 주세요.');
  return { owner, repo, kind, tail };
}

function redact(content) {
  return content
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?-----END [^-\r\n]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})\b/g, '[REDACTED TOKEN]')
    .replace(/(\b[\w.-]{0,128}(?:secret|password|passwd|api[_-]?key|access[_-]?token)[\w.-]{0,128}["']?\s*[:=]\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/(\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/]+:)[^\s@/]+@/gi, '$1[REDACTED]@');
}

async function readJson(response, maxBytes) {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('GitHub 응답 크기 제한을 초과했습니다.');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error('GitHub 응답 크기 제한을 초과했습니다.');
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { await reader.cancel().catch(() => {}); }
}

async function collectGitHubSource(input, { question = '', selectFiles, fetchImpl = fetch, token = process.env.GITHUB_TOKEN?.trim() } = {}) {
  const source = { url: input, status: 'unavailable', files: [], skipped: [], executed: false };
  if (!input) return null;
  let calls = 0;
  let networkMs = 0;
  let repoPath;
  // Every URL is constructed here; redirects and API-provided download URLs are never followed.
  async function api(endpoint, { maxBytes = 1024 * 1024 } = {}) {
    if (++calls > 55 || networkMs >= 45000) throw new Error('GitHub 조회 시간 또는 횟수 제한에 도달했습니다.');
    const started = Date.now();
    try {
      const response = await fetchImpl('https://api.github.com' + endpoint, {
        redirect: 'error', signal: AbortSignal.timeout(Math.min(10000, Math.max(1, 45000 - networkMs))),
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'ProjectLog',
          ...(token ? { Authorization: 'Bearer ' + token } : {}) }
      });
      if (!response.ok) {
        await response.body?.cancel();
        const message = response.status === 404 ? '저장소·파일을 찾을 수 없거나 비공개입니다.'
          : [403, 429].includes(response.status) ? 'GitHub 호출 한도 또는 접근 권한을 확인해 주세요.'
          : response.status === 401 ? '서버의 GITHUB_TOKEN 설정을 확인해 주세요.' : 'GitHub 조회에 실패했습니다.';
        throw Object.assign(new Error(message), { status: response.status });
      }
      return await readJson(response, maxBytes);
    } finally { networkMs += Date.now() - started; }
  }
  async function publicRepository(owner, repo) {
    repoPath = '/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo);
    // Never let a shared server token reveal a private repository to another app user.
    const metadata = await api(repoPath);
    if (metadata.private !== false || metadata.visibility && metadata.visibility !== 'public') {
      throw Object.assign(new Error('저장소·파일을 찾을 수 없거나 비공개입니다.'), { status: 404 });
    }
    return metadata;
  }
  try {
    const parsed = parseRepositoryUrl(input);
    let metadata = await publicRepository(parsed.owner, parsed.repo);
    let ref = metadata.default_branch;
    let scope = '';
    let commit;
    if (parsed.kind === 'pull') {
      if (!/^\d+$/.test(parsed.tail[0]) || parsed.tail.length !== 1) throw new Error('PR 번호까지의 주소를 사용해 주세요.');
      const pull = await api(repoPath + '/pulls/' + parsed.tail[0]);
      if (!pull.head?.repo || !shaPattern.test(pull.head.sha)) throw new Error('PR 소스 저장소를 읽을 수 없습니다.');
      metadata = await publicRepository(pull.head.repo.owner.login, pull.head.repo.name);
      ref = pull.head.sha;
    } else if (parsed.kind === 'commit') {
      if (parsed.tail.length !== 1 || !/^[a-f0-9]{7,40}$/i.test(parsed.tail[0])) throw new Error('커밋 주소를 확인해 주세요.');
      ref = parsed.tail[0];
    } else if (parsed.kind) {
      // Resolve slash-containing branch names before treating the remainder as a path.
      for (let end = Math.min(parsed.tail.length, 6); end >= 1; end--) {
        try {
          ref = parsed.tail.slice(0, end).join('/');
          commit = await api(repoPath + '/commits/' + encodeURIComponent(ref));
          scope = parsed.tail.slice(end).join('/');
          break;
        } catch (error) { if (error.status !== 404 && error.status !== 422) throw error; }
      }
      if (!commit) throw new Error('브랜치를 확인할 수 없습니다. 저장소 또는 커밋 주소를 사용해 주세요.');
    }
    commit ||= await api(repoPath + '/commits/' + encodeURIComponent(ref));
    if (!shaPattern.test(commit.sha) || !shaPattern.test(commit.commit?.tree?.sha)) throw new Error('GitHub 커밋 정보를 확인할 수 없습니다.');
    source.repository = metadata.full_name;
    source.commit = commit.sha;
    source.ref = ref;
    source.scope = scope;
    const tree = JSON.parse(await cache.getOrLoad('tree:' + repoPath + ':' + commit.commit.tree.sha,
      async () => JSON.stringify(await api(repoPath + '/git/trees/' + commit.commit.tree.sha + '?recursive=1', { maxBytes: 4 * 1024 * 1024 })), 60000));
    if (!Array.isArray(tree.tree)) throw new Error('GitHub 파일 목록을 읽을 수 없습니다.');
    const scoped = tree.tree.filter(file => !scope || file.path === scope || parsed.kind !== 'blob' && file.path.startsWith(scope + '/'));
    const candidates = scoped.filter(file => file.type === 'blob' && ['100644', '100755'].includes(file.mode) &&
      shaPattern.test(file.sha) && eligible(file.path) && Number.isSafeInteger(file.size) && file.size <= MAX_FILE_BYTES);
    source.eligibleCount = candidates.length;
    source.excludedCount = scoped.filter(file => file.type !== 'tree').length - candidates.length;
    source.treeTruncated = Boolean(tree.truncated);
    const small = !tree.truncated && candidates.length <= 40 && candidates.reduce((sum, file) => sum + file.size, 0) <= MAX_CHARS;
    source.mode = small ? 'all-eligible' : 'selected';
    const manifest = [];
    let manifestChars = 0;
    for (const file of candidates) {
      const entry = { path: file.path, size: file.size };
      const size = JSON.stringify(entry).length;
      if (manifest.length >= 2000 || manifestChars + size > 60000) break;
      manifest.push(entry); manifestChars += size;
    }
    source.manifestTruncated = manifest.length < candidates.length;
    const allowed = new Map(candidates.map(file => [file.path, file]));
    const visible = new Set(manifest.map(file => file.path));
    const attempted = new Set();
    let chars = 0;
    async function readPaths(paths, maxFiles) {
      for (const path of paths) {
        if (attempted.size >= maxFiles || chars >= MAX_CHARS) break;
        const file = allowed.get(path);
        if (!file || attempted.has(path) || !small && !visible.has(path)) continue;
        attempted.add(path);
        if (file.size > MAX_CHARS - chars) { source.skipped.push({ path, reason: '입력 예산 초과' }); continue; }
        try {
          const key = 'blob:' + repoPath + ':' + file.sha;
          const content = await cache.getOrLoad(key, async () => {
            const blob = await api(repoPath + '/git/blobs/' + file.sha, { maxBytes: 80000 });
            if (blob.encoding !== 'base64' || typeof blob.content !== 'string') throw new Error('지원하지 않는 파일 형식');
            const bytes = Buffer.from(blob.content, 'base64');
            if (bytes.length > MAX_FILE_BYTES) throw new Error('파일 크기 제한 초과');
            const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            if (decoded.includes('\0') || decoded.startsWith('version https://git-lfs.github.com/spec/')) throw new Error('바이너리 또는 Git LFS 파일');
            return redact(decoded);
          }, 15 * 60 * 1000);
          if (content.length > MAX_CHARS - chars) { source.skipped.push({ path, reason: '입력 예산 초과' }); continue; }
          chars += content.length;
          source.files.push({ path, content });
        } catch (error) {
          source.skipped.push({ path, reason: error.status ? 'GitHub 파일 조회 실패' : '파일 형식 또는 조회 제한' });
          if ([401, 403, 429].includes(error.status) || networkMs >= 45000 || calls >= 55) { source.warning = error.message; break; }
        }
      }
    }
    if (small) await readPaths(candidates.map(file => file.path), 40);
    else if (manifest.length) {
      const rules = ruleSelection(manifest, question);
      await readPaths(rules.paths, MAX_SELECTED);
      async function dependencies() {
        let result;
        for (let pass = 0; pass < MAX_SELECTED; pass++) {
          result = importDependencies(source.files, visible);
          const next = result.paths.filter(file => !attempted.has(file));
          if (!next.length || attempted.size >= MAX_SELECTED || chars >= MAX_CHARS || source.warning) break;
          const before = attempted.size;
          await readPaths(next, MAX_SELECTED);
          if (attempted.size === before) break;
        }
        return result;
      }
      let dependency = await dependencies();
      const sentPaths = new Set(), sentContents = new Set();
      for (let round = 0; selectFiles && round < 2 && attempted.size < MAX_SELECTED && chars < MAX_CHARS && !source.warning; round++) {
        if (rules.specific && !dependency.missing.length) break;
        const unseenFiles = manifest.filter(file => !attempted.has(file.path) && !sentPaths.has(file.path));
        if (!unseenFiles.length) break;
        const newContents = source.files.filter(file => !sentContents.has(file.path));
        unseenFiles.forEach(file => sentPaths.add(file.path));
        newContents.forEach(file => sentContents.add(file.path));
        try {
          const paths = await selectFiles({ question, files: unseenFiles, readFiles: newContents,
            missingImports: dependency.missing, attempted: [...attempted], remainingChars: MAX_CHARS - chars,
            remainingFiles: MAX_SELECTED - attempted.size, round });
          if (!Array.isArray(paths)) throw new Error('Invalid selection');
          await readPaths(paths, MAX_SELECTED);
          dependency = await dependencies();
        } catch {
          source.warning = 'AI 파일 선택을 완료하지 못해 규칙 기반으로 수집한 파일을 전달합니다.';
          break;
        }
      }
    }
    source.status = source.files.length ? 'read' : 'unavailable';
    if (!source.files.length) source.warning ||= '분석 가능한 파일을 가져오지 못했습니다. 관련 코드를 직접 입력하거나 ZIP으로 첨부해 주세요.';
  } catch (error) {
    // Do not expose response bodies, credentials, or arbitrary exception details to the model/user.
    source.warning = error.status || error.message?.startsWith('GitHub') || error.message?.startsWith('공개')
      ? error.message : 'GitHub 자료 수집을 완료하지 못했습니다. 관련 코드 또는 ZIP을 첨부해 주세요.';
    source.status = source.files.length ? 'read' : 'unavailable';
  }
  return source;
}

function sourceCoverage(source) {
  if (!source) return '';
  const safe = value => String(value).replace(/[`<>\r\n]/g, '');
  const lines = ['---', '**GitHub 전달 범위**'];
  if (source.commit) lines.push('기준: `' + safe(source.repository) + '@' + source.commit + '`');
  if (source.files.length) {
    lines.push('전달 파일: ' + source.files.map(file => '`' + safe(file.path) + '`').join(', '));
    lines.push(source.mode === 'all-eligible' ? '크기·형식·민감 파일 필터를 통과한 파일을 수집했습니다.' : '입력 예산 안에서 선택한 파일만 수집했습니다.');
  }
  if (source.excludedCount) lines.push('제외 파일: ' + source.excludedCount + '개 (형식·크기·민감 파일 등).');
  if (source.treeTruncated || source.manifestTruncated) lines.push('파일 목록이 제한되어 저장소 전체를 확인하지 못했습니다.');
  if (source.skipped.length) lines.push('읽지 못한 파일: ' + source.skipped.map(file => '`' + safe(file.path) + '`').join(', '));
  if (source.warning) lines.push(safe(source.warning));
  lines.push('소스 코드만 읽었으며 실행·메일 발송·운영 환경 확인은 수행하지 않았습니다.');
  return '\n\n' + lines.join('\n\n');
}

module.exports = { collectGitHubSource, sourceCoverage, parseRepositoryUrl, eligible, redact };

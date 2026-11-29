const path = require('node:path');
const { open, readFile, stat } = require('node:fs/promises');
const { extensionTypes, imageTypes, matchesFileType } = require('./attachment-types');
const { inspectArchive, extractArchive } = require('./archive-input');
const { redact } = require('./github-source');
const invalid = message => Object.assign(new Error(message), { status: 422 });
const MAX_SOURCE_CHARS = 60000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const isCode = name => /\.(?:[cm]?[jt]sx?|py|java|go|rs|sql|rb|php|cs|html|css|xml|ya?ml|toml)$/i.test(name);

async function readText(filename, limit) {
  const handle = await open(filename);
  try {
    const info = await handle.stat();
    const bytes = Buffer.alloc(Math.min(info.size, Math.max(1, limit * 4)));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const partial = bytesRead < info.size;
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead), { stream: partial }); }
    catch { throw invalid('텍스트·코드 첨부는 UTF-8 형식이어야 합니다.'); }
    if (text.includes('\0')) throw invalid('바이너리 파일은 텍스트로 분석할 수 없습니다.');
    const content = redact(text).slice(0, limit);
    return { content, truncated: partial || text.length > content.length };
  } finally { await handle.close(); }
}

async function prepareMaterials(node, directory, { question = '', capabilities } = {}) {
  const files = node.revision?.files || [];
  if (files.length > 8) throw invalid('첨부는 최대 8개까지 분석할 수 있습니다.');
  const texts = [], binaries = [], kinds = new Set(), warnings = [];
  let remaining = MAX_SOURCE_CHARS - (node.revision?.code?.length || 0), fileBytes = 0;
  // Inspect one file at a time; no Promise.all of attachment buffers.
  for (const [index, file] of files.entries()) {
    if (!/^[0-9a-f-]{36}$/i.test(file.id)) throw invalid('첨부 파일 식별자가 올바르지 않습니다.');
    const filename = path.join(directory, file.id), info = await stat(filename);
    const type = extensionTypes[path.extname(file.name || '').toLowerCase()];
    if (!type || file.type !== type) throw invalid('지원하지 않거나 저장된 형식과 일치하지 않는 첨부 파일입니다.');
    if (!info.isFile() || info.size <= 0 || info.size > MAX_FILE_BYTES) throw invalid('첨부 파일은 각 8MB 이하여야 합니다.');
    const handle = await open(filename);
    try {
      const header = Buffer.alloc(12); const { bytesRead } = await handle.read(header, 0, 12, 0);
      if (!matchesFileType(header.subarray(0, bytesRead), type)) throw invalid('첨부 파일의 실제 형식이 확장자와 일치하지 않습니다.');
    } finally { await handle.close(); }
    if (imageTypes.has(type)) {
      if (!capabilities.images) throw invalid('현재 모델은 이미지 입력을 지원하는 것으로 확인되지 않았습니다. 이미지 지원 모델을 설정하세요.');
      kinds.add('image'); binaries.push({ ...file, filename, type, image: true, uploadName: 'image-' + (index + 1) + path.extname(file.name) });
    } else if (type === 'application/zip') {
      const extracted = await extractArchive(filename, { question, remainingChars: Math.max(0, remaining) });
      if (!extracted.files.length) throw invalid('ZIP에서 분석 가능한 안전한 텍스트·소스 파일을 찾지 못했습니다.');
      kinds.add('archive');
      for (const entry of extracted.files) texts.push({ path: 'archive-' + (index + 1) + '/' + entry.path, content: entry.content });
      remaining -= extracted.chars;
      if (extracted.excludedCount || extracted.truncated) warnings.push(`${file.name}: ${extracted.excludedCount}개 항목은 형식·민감정보·입력 제한 등으로 전달하지 않았습니다.`);
    } else if (/pdf|wordprocessingml|spreadsheetml/.test(type)) {
      if (!capabilities.inputFiles) throw invalid('현재 모델의 PDF·문서 input_file 지원이 확인되지 않았습니다. 지원 모델 또는 UTF-8 텍스트를 사용하세요.');
      if (/wordprocessingml|spreadsheetml/.test(type)) {
        const archive = await inspectArchive(filename);
        try {
          const required = /wordprocessingml/.test(type) ? 'word/document.xml' : 'xl/workbook.xml';
          if (!archive.entries.some(entry => entry.path === required) || archive.entries.some(entry => /vbaProject|\/embeddings\/|\.(?:exe|dll|scr|com)$/i.test(entry.path))) throw invalid('지원하지 않는 Office 문서 또는 매크로·실행 자료가 포함되어 있습니다.');
          for (const entry of archive.entries) await archive.readEntry(entry, { verifyOnly: true });
        } finally { await archive.close(); }
      }
      fileBytes += info.size;
      if (fileBytes > 50 * 1024 * 1024) throw invalid('문서 input_file의 전체 크기는 50MB 이하여야 합니다.');
      kinds.add(/spreadsheetml/.test(type) ? 'data' : 'document');
      binaries.push({ ...file, filename, type, image: false, uploadName: 'document-' + (index + 1) + path.extname(file.name) });
      if (type !== 'application/pdf') warnings.push(`${file.name}: 문서 input_file은 추출 텍스트 중심으로 처리되며 삽입 이미지·도표의 시각 검토를 보장하지 않습니다.`);
    } else {
      if (remaining <= 0) { warnings.push(`${file.name}: 전체 텍스트 입력 제한으로 제외했습니다.`); continue; }
      const text = await readText(filename, remaining);
      remaining -= text.content.length;
      texts.push({ path: file.name, content: text.content });
      const errorLog = /\.log$/i.test(file.name) || /Traceback|\b(?:TypeError|ReferenceError|SyntaxError|ECONNREFUSED)\b/.test(text.content);
      kinds.add(errorLog ? 'error' : isCode(file.name) ? 'code' : /csv|tab-separated|json/.test(type) ? 'data' : 'document');
      if (text.truncated) warnings.push(`${file.name}: 전체 입력 제한에 맞춘 일부 텍스트만 전달했습니다.`);
    }
  }
  return { texts, binaries, kinds: [...kinds], warnings, remainingChars: Math.max(0, remaining) };
}

async function uploadMaterial(file, client) {
  // Files are bounded to 8MiB and released one at a time after upload; only IDs are retained.
  const info = await stat(file.filename);
  if (info.size > MAX_FILE_BYTES) throw invalid('첨부 파일 크기가 분석 중 변경됐습니다.');
  const uploaded = await client.files.create({ file: new File([await readFile(file.filename)], file.uploadName, { type: file.type }),
    purpose: file.image ? 'vision' : 'user_data', expires_after: { anchor: 'created_at', seconds: 3600 } }, { timeout: 30000, maxRetries: 0 });
  return { id: uploaded.id, input: file.image ? { type: 'input_image', file_id: uploaded.id, detail: 'auto' } : { type: 'input_file', file_id: uploaded.id } };
}

function addGitHubTexts(materials, source) {
  if (!source) return;
  const included = [];
  for (const file of source.files) {
    if (file.content.length > materials.remainingChars) { source.skipped.push({ path: file.path, reason: '전체 텍스트 입력 제한' }); continue; }
    materials.remainingChars -= file.content.length;
    materials.texts.push({ path: 'github/' + file.path, content: file.content }); included.push(file);
  }
  source.files = included;
  if (!included.length && source.status === 'read') { source.status = 'unavailable'; source.warning = '전체 입력 제한으로 GitHub 소스를 전달하지 못했습니다.'; }
}
module.exports = { prepareMaterials, uploadMaterial, addGitHubTexts, MAX_SOURCE_CHARS };

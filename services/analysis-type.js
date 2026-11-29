const { parseRepositoryUrl } = require('./github-source');
const { typeLabels } = require('./analysis-settings');
function detectAnalysis({ node = {}, project = {}, request = '', selected = 'auto', kinds = [] } = {}) {
  if (!Object.hasOwn(typeLabels, selected)) throw new Error('Invalid analysis type');
  if (selected !== 'auto') return { type: selected, reason: '사용자가 선택한 분석 유형입니다.' };
  const text = request + '\n' + (node.title || '') + '\n' + (node.note || '');
  const purpose = /\bERD\b|데이터베이스\s*설계|스키마|정규화|외래\s*키/i.test(request) ? 'erd'
    : /UI\s*\/?\s*UX|사용자\s*(?:경험|인터페이스)|화면\s*(?:디자인|레이아웃)|접근성|가독성/i.test(request) ? 'ui'
    : /일러스트|인체|데포르메|그림|명암|투시|캐릭터/i.test(request) ? 'illustration'
    : /오류|에러|stack\s*trace|traceback|exception|error\s*(?:log|:)/i.test(request) ? 'error'
    : /데이터\s*분석|통계|결측|이상치|\b(?:CSV|TSV|dataset)\b/i.test(request) ? 'data'
    : /문서|보고서|논문|문장|요약|\b(?:PDF|DOCX)\b/i.test(request) ? 'document'
    : /코드\s*(?:검토|분석|리뷰)|code\s*review/i.test(request) ? 'code' : null;
  if (purpose) return { type: purpose, reason: '요청에 명시된 분석 목적을 우선했습니다.' };
  const actual = new Set(kinds);
  for (const file of kinds.length ? [] : node.revision?.files || []) {
    if (file.type?.startsWith('image/')) actual.add('image');
    else if (file.type === 'application/zip') actual.add('archive');
    else if (/pdf|wordprocessingml/.test(file.type || '')) actual.add('document');
    else if (/csv|tab-separated|spreadsheetml/.test(file.type || '')) actual.add('data');
    else if (/\.log$/i.test(file.name || '')) actual.add('error');
    else if (/\.(?:[cm]?[jt]sx?|py|java|go|rs|sql|rb|php|cs|cpp|h)$/i.test(file.name || '')) actual.add('code');
    else if (file.type?.startsWith('text/') || file.type === 'application/json') actual.add('document');
  }
  if (node.revision?.code?.trim()) actual.add('code');
  if (node.revision?.github) { try { parseRepositoryUrl(node.revision.github); actual.add('github'); } catch {} }
  if (/Traceback|\b(?:TypeError|ReferenceError|SyntaxError|ECONNREFUSED)\b|\bat\s+\S+\s*\([^\n]+:\d+:\d+\)/.test(text)) return { type: 'error', reason: '실제 기록에 오류 또는 스택 트레이스가 있습니다.' };
  if (actual.size > 1) return { type: 'mixed', reason: '서로 다른 종류의 자료가 함께 제공됐습니다. 분석 목적을 직접 선택할 수 있습니다.' };
  const type = [...actual][0];
  if (type === 'image') return project.category === 'drawing' ? { type: 'illustration', reason: '프로젝트의 드로잉 분류를 참고했습니다. 직접 변경할 수 있습니다.' }
    : { type: 'general', reason: '이미지만으로 UI·일러스트·ERD를 단정하지 않습니다. 분석 유형을 직접 선택해 주세요.' };
  return { type: type || 'general', reason: type ? '실제 첨부자료 종류를 기준으로 선택했습니다.' : '특정 자료 유형이 없어 일반 프로젝트 검토를 적용합니다.' };
}
module.exports = { detectAnalysis };

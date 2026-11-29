const { model, reasoningSupported, feedbackSettings } = require('./openai-settings');
const typeLabels = { auto: '자동 판별', general: '일반 프로젝트', code: '코드 검토', error: '오류 로그', github: 'GitHub 저장소', archive: 'ZIP 소스',
  ui: 'UI/UX 디자인', illustration: '일러스트', erd: '데이터베이스 설계', document: '문서', data: '데이터 분석', mixed: '복합 자료' };
const depthLabels = { quick: '빠르게', normal: '일반', deep: '심층 분석' };
const defaults = { general: ['medium',6000], code: ['medium',8000], error: ['medium',6000], github: ['high',16000], archive: ['high',16000],
  ui: ['medium',6000], illustration: ['medium',6000], erd: ['high',10000], document: ['medium',8000], data: ['high',10000], mixed: ['high',16000] };
const visualModel = /^(?:gpt-[56](?:[.-]|$)|gpt-4\.1(?:-|$)|gpt-4o(?:-|$))/.test(model);
function analysisSettings(type, depth = 'normal', { wholeRepository = true } = {}) {
  if (!defaults[type] || !depthLabels[depth]) throw new Error('Invalid analysis settings');
  let [effort, tokens] = type === 'github' && !wholeRepository ? ['medium',8000] : defaults[type];
  if (type === 'github' && wholeRepository) tokens = feedbackSettings('전체', { files: [{}] }).max_output_tokens;
  if (depth === 'quick') { effort = 'low'; tokens = Math.max(3000, Math.ceil(tokens / 2)); }
  if (depth === 'deep') { effort = 'high'; tokens = Math.min(32000, Math.ceil(tokens * 1.5)); }
  const maximum = /^gpt-4o(?:-|$)/.test(model) ? 16384 : 32000;
  return { model, max_output_tokens: Math.min(tokens, maximum), ...(reasoningSupported ? { reasoning: { effort } } : {}) };
}
module.exports = { typeLabels, depthLabels, defaults, analysisSettings, modelCapabilities: { images: visualModel, inputFiles: visualModel } };

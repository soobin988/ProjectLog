const model = process.env.OPENAI_MODEL?.trim() || 'gpt-5.6-terra';
const responseTimeout = 10 * 60 * 1000;
const openAiConfigured = () => Boolean(process.env.OPENAI_API_KEY?.trim());
const reasoningSupported = /^(?:gpt-[56](?:\.\d+)?(?:-(?:mini|nano|codex|terra|astra|sol))?|o1|o3(?:-mini)?|o4-mini)(?:-\d{4}-\d{2}-\d{2})?$/.test(model);
function feedbackSettings(request, source) {
  const deep = Boolean(source?.files?.length && !source.scope && /전체|전반|심층|정밀|architecture|entire|whole|deep/i.test(request));
  const configured = Number(process.env.PROJECT_LOG_GITHUB_DEEP_OUTPUT_TOKENS);
  const maximum = Number.isSafeInteger(configured) && configured >= 6000 && configured <= 32000 ? configured : 16000;
  return { model, max_output_tokens: deep ? maximum : 6000,
    ...(reasoningSupported ? { reasoning: { effort: deep ? 'high' : 'medium' } } : {}) };
}

module.exports = { model, openAiConfigured, responseTimeout, reasoningSupported, feedbackSettings };

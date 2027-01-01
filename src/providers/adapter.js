import { buildPrompt } from '../core/analysis.js';
import { SYSTEM_PROMPT, SYSTEM_PROMPT_SUMMARY } from '../core/config.js';
import { t } from '../core/i18n.js';
import { genParams, parseJsonResponse, postJson, requestConfig } from './utils.js';

// Some compatible servers omit the stop marker. An explicit non-final
// marker always wins over any text, even a syntactically valid JSON object.
export function checkFinish(reason, success, blocked = []) {
  if (reason === undefined || success.includes(reason)) return;
  if (blocked.includes(reason)) throw new Error(t('providerRefused'));
  if (['error', 'insufficient_system_resource', 'tool_calls', 'tool_use'].includes(reason)) {
    throw new Error(t('providerFailed'));
  }
  throw new Error(t('providerIncomplete'));
}

export function textBlocks(blocks, type) {
  if (!Array.isArray(blocks)) return '';
  return blocks.map(block => {
    if (block?.type === 'refusal') throw new Error(t('providerRefused'));
    return block?.type === type && typeof block.text === 'string' ? block.text : '';
  }).join('');
}

export function createAdapter(provider, buildBody, readText) {
  async function generate(settings, prompt, system, classify) {
    const { model, endpoint, headers } = requestConfig(settings, { provider });
    const body = buildBody({ model, prompt, system, classify, ...genParams(settings) });
    const result = await postJson(provider, endpoint, headers, body, undefined, settings.requestGuard);
    const text = readText(result);
    if (typeof text !== 'string' || !text.trim()) throw new Error(t('providerNoText'));
    return text;
  }

  async function analyze(settings, structuredData, tags) {
    const prompt = buildPrompt(structuredData, tags, provider);
    const text = await generate(settings, prompt, SYSTEM_PROMPT, true);
    const values = parseJsonResponse(provider, text);
    const matches = tags.filter(tag => values && Object.hasOwn(values, tag.key));
    if (!values || (tags.length && !matches.length) || matches.some(tag => typeof values[tag.key] !== 'boolean')) {
      throw new Error(t('providerTags'));
    }
    return values;
  }

  function summarize(settings, prompt, system = SYSTEM_PROMPT_SUMMARY) {
    return generate(settings, prompt, system, false);
  }

  return { analyze, summarize };
}

import { t } from '../core/i18n.js';
import { checkFinish, createAdapter, textBlocks } from './adapter.js';

// Mistral, DeepSeek and custom gateways use /chat/completions.
function request({ model, prompt, system, classify, temperature, maxTokens }) {
  return {
    model,
    messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
    ...(classify && { response_format: { type: 'json_object' } }),
    temperature, max_tokens: maxTokens
  };
}

function readText(result) {
  const choice = result.choices?.[0];
  if (choice?.message?.refusal) throw new Error(t('providerRefused'));
  checkFinish(choice?.finish_reason, ['stop'], ['content_filter', 'refusal']);
  const content = choice?.message?.content;
  return typeof content === 'string' ? content : textBlocks(content, 'text');
}

export function createOpenAICompatAdapter(provider) {
  return createAdapter(provider, request, readText);
}

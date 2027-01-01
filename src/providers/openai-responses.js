import { checkFinish, createAdapter, textBlocks } from './adapter.js';

function request({ model, prompt, system, classify, temperature, maxTokens }) {
  return {
    model, instructions: system, input: prompt,
    ...(classify && { text: { format: { type: 'json_object' } } }),
    store: false, temperature, max_output_tokens: maxTokens
  };
}

function readText(result) {
  checkFinish(result.incomplete_details?.reason, [], ['content_filter']);
  checkFinish(result.status, ['completed']);
  if (!Array.isArray(result.output)) return '';

  let text = '';
  for (const item of result.output) {
    if (item?.type !== 'message') continue;
    checkFinish(item.status, ['completed']);
    const part = textBlocks(item.content, 'output_text');
    if (item.phase !== 'commentary') text += part;
  }
  return text;
}

export const openaiResponsesAdapter = createAdapter('openai', request, readText);

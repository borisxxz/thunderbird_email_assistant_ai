import { checkFinish, createAdapter, textBlocks } from './adapter.js';

function request({ model, prompt, system, classify, temperature, maxTokens }) {
  return {
    model,
    max_tokens: maxTokens ?? (classify ? 4096 : 2048),
    temperature,
    system,
    messages: [{ role: 'user', content: prompt }]
  };
}

function readText(result) {
  checkFinish(result.stop_reason, ['end_turn', 'stop_sequence'], ['refusal']);
  return textBlocks(result.content, 'text');
}

export const claudeAdapter = createAdapter('claude', request, readText);

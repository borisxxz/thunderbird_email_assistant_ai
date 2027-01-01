import { checkFinish, createAdapter } from './adapter.js';

function request({ model, prompt, system, classify, temperature, maxTokens }) {
  return {
    model,
    prompt: classify ? prompt : `${system}\n\n${prompt}`,
    ...(classify && { format: 'json' }),
    stream: false,
    ...(temperature !== undefined || maxTokens !== undefined
      ? { options: { temperature, num_predict: maxTokens } } : {})
  };
}

function readText(result) {
  checkFinish(result.done, [true]);
  checkFinish(result.done_reason, ['stop']);
  return result.response;
}

export const ollamaAdapter = createAdapter('ollama', request, readText);

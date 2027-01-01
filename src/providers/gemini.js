import { t } from '../core/i18n.js';
import { checkFinish, createAdapter } from './adapter.js';

function request({ prompt, system, classify, temperature, maxTokens }) {
  return {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      ...(classify && { responseMimeType: 'application/json' }),
      temperature, maxOutputTokens: maxTokens
    }
  };
}

function readText(result) {
  if (result.promptFeedback?.blockReason) throw new Error(t('providerRefused'));
  const candidate = result.candidates?.[0];
  checkFinish(candidate?.finishReason, ['STOP'], [
    'SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT'
  ]);
  const parts = candidate?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts.filter(part => !part?.thought && typeof part?.text === 'string').map(part => part.text).join('');
}

export const geminiAdapter = createAdapter('gemini', request, readText);

import { buildPrompt } from '../core/analysis.js';
import { providerSettings, SYSTEM_PROMPT, SYSTEM_PROMPT_SUMMARY } from '../core/config.js';
import { genParams, isAbortError, parseJsonResponse, postJson, trimBaseUrl } from './utils.js';

// OpenAI's current recommended API: POST {base}/responses with top-level
// instructions + input, structured output via text.format, text extracted
// from output[].content[].text. store:false keeps email content out of
// OpenAI's response storage.
function credentials(settings) {
  const { apiKey: apiKeyField, baseUrl: baseUrlField, model: modelField } = providerSettings('openai');
  return {
    apiKey: settings[apiKeyField],
    baseUrl: trimBaseUrl(settings[baseUrlField]),
    model: settings[modelField]
  };
}

function headers(apiKey) {
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${apiKey}`
  };
}

function checkConfig({ apiKey, baseUrl }) {
  if (!apiKey) {
    console.error('OpenAI Error: API key is not set.');
    return false;
  }
  if (!baseUrl) {
    console.error('OpenAI Error: Base URL is not set.');
    return false;
  }
  return true;
}

// Refusals and truncated responses carry no output_text; report why instead
// of silently returning null (which surfaces as a generic analysis failure).
function responseError(result) {
  for (const item of result.output || []) {
    for (const part of item.content || []) {
      if (part.type === 'refusal' && part.refusal) {
        return `OpenAI refused the request: ${part.refusal}`;
      }
    }
  }
  if (result.status === 'incomplete') {
    const reason = result.incomplete_details && result.incomplete_details.reason;
    return `OpenAI response incomplete: ${reason || 'unknown reason'}`;
  }
  return null;
}

function extractResponseText(result) {
  for (const item of result.output || []) {
    if (item.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part.type === 'output_text' && part.text) return part.text;
      }
    }
  }
  return null;
}

async function analyze(settings, structuredData, customTags) {
  const cred = credentials(settings);
  if (!checkConfig(cred)) return null;

  const prompt = buildPrompt(structuredData, customTags, settings.provider);
  const gen = genParams(settings);

  try {
    const result = await postJson('OpenAI', `${cred.baseUrl}/responses`, headers(cred.apiKey), {
      model: cred.model,
      instructions: SYSTEM_PROMPT,
      input: prompt,
      text: { format: { type: 'json_object' } },
      store: false,
      ...(gen.temperature !== undefined && { temperature: gen.temperature }),
      ...(gen.maxTokens !== undefined && { max_output_tokens: gen.maxTokens })
    });
    const failure = result ? responseError(result) : 'Empty response';
    if (failure) throw new Error(failure);
    const rawText = extractResponseText(result);
    return rawText ? parseJsonResponse('OpenAI', rawText) : null;
  } catch (error) {
    if (isAbortError(error)) throw error;
    console.error(`OpenAI Error (URL: ${cred.baseUrl}, model: ${cred.model}):`, error);
    throw error;
  }
}

async function summarize(settings, prompt, systemPrompt = SYSTEM_PROMPT_SUMMARY) {
  const cred = credentials(settings);
  if (!checkConfig(cred)) return null;
  const gen = genParams(settings);

  try {
    const result = await postJson('OpenAI', `${cred.baseUrl}/responses`, headers(cred.apiKey), {
      model: cred.model,
      instructions: systemPrompt,
      input: prompt,
      store: false,
      ...(gen.temperature !== undefined && { temperature: gen.temperature }),
      ...(gen.maxTokens !== undefined && { max_output_tokens: gen.maxTokens })
    });
    const failure = result ? responseError(result) : 'Empty response';
    if (failure) throw new Error(failure);
    return extractResponseText(result);
  } catch (error) {
    if (isAbortError(error)) throw error;
    console.error(`OpenAI summarize error (URL: ${cred.baseUrl}, model: ${cred.model}):`, error);
    throw error;
  }
}

export const openaiResponsesAdapter = { analyze, summarize };

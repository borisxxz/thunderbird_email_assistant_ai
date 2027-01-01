import { t } from './i18n.js';
import { requestConfig, requestJson } from '../providers/utils.js';

const PROBE_TIMEOUT_MS = 20000;
const MAX_MODEL_PAGES = 20;

function listEndpoint({ meta, baseUrl }) {
  switch (meta.kind) {
    case 'ollama': return baseUrl.replace(/\/api\/generate$/, '') + '/api/tags';
    case 'gemini': return baseUrl + '/models?pageSize=100';
    case 'claude': return baseUrl + '/v1/models?limit=100';
    default: return baseUrl + '/models';
  }
}

function nextPage(kind, data) {
  if (kind === 'gemini' && data.nextPageToken) return ['pageToken', data.nextPageToken];
  if (kind === 'claude' && data.has_more) return ['after_id', data.last_id];
  return null;
}

export async function listModels(settings, signal) {
  const { provider } = settings;
  const config = requestConfig(settings, { listing: true });
  const { meta: { kind }, headers } = config;
  const first = listEndpoint(config);
  const models = new Set();
  const cursors = new Set();
  const deadline = Date.now() + PROBE_TIMEOUT_MS;
  let url = first;
  while (true) {
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) throw new Error(t('providerTimeout'));
    const data = await requestJson(url, headers, { signal, timeoutMs });
    const named = kind === 'gemini' || kind === 'ollama';
    const items = named ? data.models : data.data;
    if (!Array.isArray(items)) throw new Error(t('providerInvalid'));
    for (const item of items) {
      if (kind === 'gemini' && Array.isArray(item?.supportedGenerationMethods) &&
        !item.supportedGenerationMethods.includes('generateContent')) continue;
      if (provider === 'mistral' && item?.capabilities?.completion_chat === false) continue;
      const id = named ? item?.name : item?.id;
      if (typeof id !== 'string' || !id.trim()) continue;
      const name = kind === 'gemini' ? id.trim().replace(/^models\//, '') : id.trim();
      if (name) models.add(name);
    }

    // Only carry opaque cursors forward, never a URL supplied by the server.
    const next = nextPage(kind, data);
    if (!next) break;
    const [key, cursor] = next;
    if (typeof cursor !== 'string' || !cursor.trim() || cursors.has(cursor) || cursors.size >= MAX_MODEL_PAGES - 1) {
      throw new Error(t('providerModels'));
    }
    cursors.add(cursor);
    url = first + '&' + key + '=' + encodeURIComponent(cursor);
  }
  const names = [...models];
  return kind === 'openai-compat' || kind === 'openai-responses' ? names.sort() : names;
}

function pingBody(kind, model) {
  const messages = [{ role: 'user', content: 'ping' }];
  switch (kind) {
    case 'ollama':
      return { model, prompt: 'ping', stream: false, options: { num_predict: 1 } };
    case 'openai-responses':
      return { model, input: 'ping', max_output_tokens: 64, store: false };
    case 'openai-compat':
    case 'claude':
      return { model, messages, max_tokens: 1 };
    case 'gemini':
      return { contents: [{ parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 1 } };
    default:
      throw new Error(t('providerInvalid'));
  }
}

export async function testConnection(settings, signal) {
  const { meta, model, endpoint, headers } = requestConfig(settings);
  await requestJson(endpoint, headers, {
    body: pingBody(meta.kind, model), signal, ping: true, timeoutMs: PROBE_TIMEOUT_MS
  });
}

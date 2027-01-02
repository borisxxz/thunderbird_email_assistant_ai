import { providerEndpoint, providerSettings } from '../core/config.js';
import { requireHostAccess } from '../core/host-access.js';
import { t } from '../core/i18n.js';

// Extract a JSON object by scanning for balanced braces while respecting
// strings and escapes. Greedy first-{/last-} slicing breaks when the model
// appends commentary containing "}" after the JSON.
export function extractJson(text) {
  const start = text.indexOf('{');
  if (start === -1) throw new Error("Could not find a valid JSON object in the response.");
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.substring(start, i + 1);
    }
  }
  throw new Error("Could not find a valid JSON object in the response.");
}

export function trimBaseUrl(url) {
  return (url || '').trim().replace(/\/+$/, '');
}

// Use the same credentials, endpoint and authentication scheme for model
// discovery, the settings page ping, and requests containing mail.
export function requestConfig(settings, { provider = settings.provider, listing = false } = {}) {
  const fields = providerSettings(provider);
  const { meta } = fields;
  const baseUrl = trimBaseUrl(settings[fields.baseUrl]);
  const model = (settings[fields.model] || '').trim();
  const apiKey = (settings[fields.apiKey] || '').trim();
  if (!meta || !baseUrl) throw new Error(t('baseUrlInvalid'));
  if (meta.needsApiKey && !apiKey) throw new Error(t('apiKeyRequired'));
  if (!listing && (!model || (meta.kind === 'gemini' && model === 'models/'))) throw new Error(t('modelRequired'));

  const headers = { Accept: 'application/json' };
  if (meta.kind === 'gemini') {
    headers['x-goog-api-key'] = apiKey;
  } else if (meta.kind === 'claude') {
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
    headers['anthropic-dangerous-direct-browser-access'] = 'true';
  } else if (meta.kind !== 'ollama' && apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return { meta, baseUrl, model, headers, endpoint: providerEndpoint(meta, baseUrl, model) };
}

// Map the user's advanced settings onto the protocol-specific request fields.
// temperature/maxTokens are null when unset ("use provider default").
export function genParams(settings) {
  const out = {};
  const temp = Number(settings.temperature);
  if (settings.temperature !== null && settings.temperature !== '' && Number.isFinite(temp)) {
    out.temperature = temp;
  }
  const tokens = Number(settings.maxTokens);
  if (settings.maxTokens !== null && settings.maxTokens !== '' && Number.isInteger(tokens) && tokens > 0) {
    out.maxTokens = tokens;
  }
  return out;
}

export function parseJsonResponse(_label, rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  try {
    // Allow Markdown fences and commentary, but never take the first
    // object out of an array or choose between contradictory answers.
    const start = rawText.indexOf('{');
    if (start < 0 || rawText.slice(0, start).includes('[')) return null;
    const json = extractJson(rawText);
    if (rawText.includes('{', start + json.length)) return null;
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export function isAbortError(error) {
  return error && (error.name === 'AbortError' || /aborted|cancelled/i.test(String(error.message || error)));
}

// A hanging LLM request must not wedge a batch worker forever. Callers that
// want cancellation without a timeout can pass Infinity.
export const LLM_TIMEOUT_MS = 120000;

// Do not display server-controlled status text, error bodies or parser
// exceptions. They can contain the submitted key or portions of an email.
const HTTP_REASONS = {
  400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found',
  408: 'Request Timeout', 429: 'Too Many Requests', 500: 'Internal Server Error',
  502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout'
};

async function readResponse(response, ping) {
  if (!response.ok) {
    const { status } = response;
    const reason = HTTP_REASONS[status] || '';
    const hint = status === 401 || status === 403 ? t('providerAccess')
      : status === 429 ? t('providerBusy') : '';
    throw new Error(`HTTP ${status} ${reason} ${hint}`.trim());
  }

  let data;
  try {
    if (ping && response.text) {
      // Local gateways sometimes acknowledge a ping with empty or plain text.
      // A one-token test may also legitimately end due to the output limit.
      const raw = (await response.text()).trim();
      if (!raw) return true;
      if (!'{[<'.includes(raw[0]) && !/json/i.test(response.headers?.get('content-type'))) return true;
      data = JSON.parse(raw);
    } else {
      data = await response.json();
    }
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new Error(t('providerInvalid'));
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(t('providerInvalid'));
  if (data.error || data.type === 'error' || data.status === 'failed') throw new Error(t('providerFailed'));
  return data;
}

export async function requestJson(url, headers, { body, ping = false, signal: source, canSend, timeoutMs = LLM_TIMEOUT_MS }) {
  const controller = new AbortController();
  const { signal } = controller;
  const relay = () => controller.abort(source.reason);
  if (source?.aborted) relay();
  else source?.addEventListener('abort', relay, { once: true });

  // In a throttled window a body can resolve after the deadline but before
  // the timer callback. Check elapsed time at each asynchronous boundary.
  const deadline = Number.isFinite(timeoutMs) ? Date.now() + timeoutMs : Infinity;
  const expire = () => controller.abort(new DOMException(t('providerTimeout'), 'TimeoutError'));
  const check = () => {
    if (!signal.aborted && Date.now() >= deadline) expire();
    signal.throwIfAborted();
  };
  let timer;
  function schedule(remaining) {
    // Recalculate long waits against the same deadline when the window wakes.
    if (remaining > 30000) timer = setTimeout(() => schedule(deadline - Date.now()), 30000);
    else if (remaining > 0) timer = setTimeout(expire, remaining);
    else expire();
  }
  if (Number.isFinite(timeoutMs)) schedule(timeoutMs);
  try {
    check();
    await requireHostAccess(url);
    check();
    // Host permissions do not distinguish ports, models or credentials.
    if (canSend && !await canSend()) throw new DOMException('Request cancelled', 'AbortError');
    check();
    const request = body === undefined ? { method: 'GET', headers } : {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    };
    const response = await fetch(url, { redirect: 'error', credentials: 'omit', ...request, signal });
    check();
    const result = await readResponse(response, ping);
    check();
    return result;
  } catch (error) {
    // Fetch and body readers may differ in how they surface an abort.
    // Preserve the original reason, including timeout vs. user cancellation.
    check();
    if (error instanceof TypeError || error.name === 'NetworkError') throw new Error(t('testHint'));
    throw error;
  } finally {
    clearTimeout(timer);
    source?.removeEventListener('abort', relay);
  }
}

export function postJson(_label, url, headers, body, timeoutMs = LLM_TIMEOUT_MS, requestGuard = null) {
  return requestJson(url, headers, {
    body, timeoutMs: requestGuard?.timeoutMs ?? timeoutMs,
    signal: requestGuard ? requestGuard.signal : currentAbort?.signal,
    canSend: requestGuard?.canSend
  });
}

// Abort plumbing: lets the batch cancel button kill in-flight LLM requests
// immediately instead of waiting them to time out. A per-request timeout
// controller is always created inside postJson, so cancelling one request
// never disables timeouts on later ones.
let currentAbort = null;

export function armAbort() {
  currentAbort = new AbortController();
  return currentAbort;
}

export function triggerAbort() {
  if (currentAbort) currentAbort.abort();
}

import { DEFAULTS, SYSTEM_PROMPT_TRANSLATE, providerSettings } from '../core/config.js';
import { accessFor, isLoopbackHost } from '../core/automation.js';
import { findEmailParts } from '../core/analysis.js';
import { tagsFromAnalysis } from '../core/processor.js';
import { buildSummaryPrompt, summaryBody, SUMMARY_BODY_CHAR_LIMIT } from '../core/summary.js';
import { prepareTranslation } from '../core/translation.js';
import { PROVIDER_ENGINES } from '../providers/index.js';
import { getLanguage, LANGUAGES, t } from '../core/i18n.js';
import { icons } from '../ui/icons.js';
import { createReplyView } from './reply.js';

const $ = (id) => document.getElementById(id);

const messageId = new URLSearchParams(location.search).get('id');
let summaryText = '';
let analysis = null;
let customTags = [];
let emailBody = '';
let session = null;
let copyTimer;
let currentLang = 'en';
let sourceNote = '';
let translatedLanguage = '';
let missingZones = [];
let translating = false;
let view = 'overview';
const views = {
  overview: ['sum-overview-btn', 'sum-overview'],
  translation: ['sum-translate', 'sum-translation'],
  reply: ['reply-tab', 'reply-panel']
};
const reply = createReplyView(Number(messageId), () => ({ session, body: emailBody }));
globalThis.addEventListener?.('pagehide', () => session?.controller.abort(), { once: true });

// A window may outlive a change of gateway, model or credentials. A change
// followed by a restore must also invalidate this window's pending requests.
messenger.storage.onChanged?.addListener((changes, area) => {
  if (area !== 'local') return;
  const language = changes.language?.newValue;
  if (language && LANGUAGES.some(item => item.code === language)) {
    // Update controls and the language of future requests. Never re-send
    // the message just because the UI language changed.
    currentLang = language;
    applyTexts();
  }
  if (!session) return;
  for (const field of session.fields) {
    if (Object.hasOwn(changes, field) && changes[field].newValue !== session.settings[field]) {
      session.controller.abort();
      return;
    }
  }
});
messenger.permissions?.onRemoved?.addListener(({ origins }) => {
  if (session && origins?.includes(session.origin)) session.controller.abort();
});

async function readSession() {
  // Read only the active provider's credentials, and verify that the two
  // storage reads still refer to the same provider.
  const { provider } = await messenger.storage.local.get({ provider: DEFAULTS.provider });
  if (!Object.hasOwn(PROVIDER_ENGINES, provider)) throw new Error(t('summaryErrorHint'));
  const { apiKey, baseUrl, model, meta } = providerSettings(provider);
  const fields = ['provider', baseUrl, model, apiKey];
  const defaults = Object.fromEntries(fields.map(key => [key, DEFAULTS[key]]));
  const settings = await messenger.storage.local.get({
    ...defaults, temperature: DEFAULTS.temperature, maxTokens: DEFAULTS.maxTokens, customTags: DEFAULTS.customTags
  });
  if (provider !== settings.provider) throw new Error(t('summaryChanged'));
  const access = accessFor(settings[baseUrl]);
  if (!access) throw new Error(t('baseUrlInvalid'));
  if (!settings[model]?.trim()) throw new Error(t('modelRequired'));
  if (meta.needsApiKey && !settings[apiKey]?.trim()) throw new Error(t('apiKeyRequired'));

  const controller = new AbortController();
  const { signal } = controller;
  const canSend = async () => {
    if (signal.aborted) return false;
    const saved = await messenger.storage.local.get(defaults);
    if (fields.some(key => saved[key] !== settings[key])) controller.abort();
    return !signal.aborted;
  };
  return {
    settings, fields, controller, origin: access.origins[0], engine: PROVIDER_ENGINES[provider],
    local: isLoopbackHost(new URL(settings[baseUrl]).hostname),
    async check() {
      if (!await canSend()) throw new Error(t('summaryChanged'));
    },
    request(timeoutMs) {
      return { ...settings, requestGuard: { canSend, signal, timeoutMs } };
    }
  };
}

function updateViews() {
  const hasBody = !!emailBody.trim();
  // A failed retry can lose access to the model or message. Keep any
  // existing draft reachable for editing and copying, even in that case.
  const showTools = hasBody || reply.hasDraft();
  $('sum-title').hidden = showTools;
  $('sum-tools').hidden = !showTools;
  $('sum-translate-block').hidden = !hasBody;
  $('sum-source-note').textContent = sourceNote ? t(sourceNote) : '';
  $('sum-source-note').hidden = !sourceNote;
  $('sum-loading-hint').textContent = t(session?.local ? 'summaryLocalLoading' : 'summaryLoadingHint');
  const note = $('sum-translation-note');
  note.hidden = !missingZones.length;
  note.textContent = note.hidden ? '' : t('translationCheckZones', {
    zones: missingZones.slice(0, 3).join(currentLang === 'zh-CN' ? '、' : ', ')
  });
  $('sum-translate').textContent = t(sourceNote === 'summaryShortened' ? 'translateExcerpt' : 'translateBtn');
  for (const [name, [button, panel]] of Object.entries(views)) {
    $(button).setAttribute('aria-pressed', String(name === view));
    $(panel).hidden = name !== view;
  }
  const label = showTools ? views[view][0] : 'sum-title';
  document.title = $(label).textContent;
  $('sum-body').setAttribute('aria-labelledby', label);
  const busy = view === 'overview' ? $('sum-body').dataset.phase === 'loading'
    : view === 'translation' && translating;
  $('sum-body').setAttribute('aria-busy', String(busy));
  $('sum-copy').hidden = view !== 'overview';
  $('sum-translate-again').hidden = view !== 'translation';
  $('sum-translate-again').disabled = translating;
  reply.update();
}

function showView(next) {
  if (view !== next) $('sum-body').scrollTop = 0;
  view = next;
  updateViews();
}

function applyTexts() {
  document.documentElement.lang = currentLang === 'zh-CN' ? 'zh-CN' : 'en';
  $('sum-title').textContent = t('summaryTitle');
  $('sum-tools').setAttribute('aria-label', t('messageTools'));
  $('sum-overview-btn').textContent = t('summaryTitle');
  $('sum-from-label').textContent = t('from') + ':';
  $('sum-error-title').textContent = t('summaryFailedTitle');
  $('sum-retry').textContent = t('retry');
  $('sum-settings').textContent = t('openSettings');
  $('sum-tags-title').textContent = t('suggestedTags');
  if (!copyTimer) $('sum-copy-label').textContent = t('copySummary');
  $('sum-translate-again').textContent = t('translateAgain');
  $('sum-close').setAttribute('aria-label', t('close'));
  reply.applyTexts();
  updateViews();
}

function setPhase(phase) {
  $('sum-body').dataset.phase = phase;
  $('sum-copy').disabled = phase !== 'success';
  $('sum-retry').disabled = phase !== 'error';
  updateViews();
}

function parseFromHeader(value) {
  if (!value) return { name: '', addr: '' };
  const match = value.match(/^\s*"?([^"<]*)"?\s*<([^>]+)>\s*$/);
  if (match) return { name: match[1].trim(), addr: match[2].trim() };
  return { name: '', addr: value.trim() };
}

function showHeader(subject, from) {
  $('sum-subject').textContent = subject || t('summaryNoSubject');
  const { name, addr } = parseFromHeader(from);
  $('sum-from-name').textContent = name;
  $('sum-from-addr').textContent = addr;
}

function renderChips() {
  if (!analysis) return;
  const matches = tagsFromAnalysis(analysis, customTags);
  const suggestions = [];

  for (const tag of customTags) {
    if (matches.has(tag.key)) suggestions.push({ key: tag.key, name: tag.name, color: tag.color });
  }
  if (!suggestions.length) return;

  $('sum-tags-block').hidden = false;
  const wrap = $('sum-chips');
  wrap.innerHTML = '';

  // Thunderbird replaces the complete tag array. Serialize read/modify/write
  // cycles so two quick selections cannot undo each other.
  let writes = Promise.resolve();
  for (const tag of suggestions) {
    const chip = document.createElement('button');
    chip.className = 'ea-chip';
    chip.type = 'button';
    chip.setAttribute('aria-pressed', 'false');
    chip.dataset.key = tag.key;

    const dot = document.createElement('span');
    dot.className = 'ea-chip__dot';
    dot.style.background = tag.color;
    chip.appendChild(dot);
    chip.appendChild(document.createTextNode(tag.name));

    async function applyTag() {
      const error = $('sum-tag-error');
      error.hidden = true;
      try {
        // A key can be reused after a manual rename. Resolve again before
        // applying it and never fall back to an unverified raw key.
        const resolveTag = async () => {
          const { tagKeys, customTags: rules } = await messenger.storage.local.get({
            tagKeys: {}, customTags: DEFAULTS.customTags
          });
          const realKey = tagKeys[tag.key];
          if (!realKey || !rules.some(rule => rule.key === tag.key && rule.name === tag.name)) return null;
          const defs = await messenger.messages.tags.list();
          return defs.some(item => item.key === realKey && item.tag === tag.name) ? realKey : null;
        };
        let realKey = await resolveTag();
        if (!realKey) {
          await messenger.runtime.sendMessage({ type: 'ea.tags.ensure' });
          realKey = await resolveTag();
        }
        if (!realKey) throw new Error('Unavailable tag');
        const details = await messenger.messages.get(Number(messageId));
        if (!Array.isArray(details.tags)) throw new Error('Unavailable message tags');
        if (!details.tags.includes(realKey)) {
          await messenger.messages.update(Number(messageId), { tags: [...details.tags, realKey] });
          const after = await messenger.messages.get(Number(messageId));
          if (!after.tags?.includes(realKey)) throw new Error('Unconfirmed tag');
        }
        chip.classList.add('is-applied');
        chip.setAttribute('aria-pressed', 'true');
        const check = icons.check();
        check.classList.add('ea-chip__check');
        chip.appendChild(check);
      } catch {
        chip.removeAttribute('aria-disabled');
        error.textContent = t('summaryTagFailed');
        error.hidden = false;
      }
    }
    chip.addEventListener('click', () => {
      if (chip.getAttribute('aria-disabled') === 'true') return;
      chip.setAttribute('aria-disabled', 'true');
      writes = writes.then(applyTag);
      return writes;
    });
    wrap.appendChild(chip);
  }
}

function renderSuccess() {
  const wrap = $('sum-text');
  wrap.innerHTML = '';
  const paragraphs = summaryText.split(/\n{2,}/).filter(p => p.trim());
  for (const text of paragraphs) {
    const p = document.createElement('p');
    p.textContent = text.trim();
    wrap.appendChild(p);
  }
  renderChips();
  setPhase('success');
}

async function doTranslate(refresh = false) {
  if (!emailBody.trim() || !session) return;
  showView('translation');
  if (translating || (!refresh && translatedLanguage === currentLang)) return;
  const run = session;
  const language = currentLang;
  const text = $('sum-translation-text');
  translatedLanguage = '';
  missingZones = [];
  translating = true;
  $('sum-body').scrollTop = 0;
  text.textContent = t('translating');
  updateViews();
  try {
    await run.check();
    const translation = prepareTranslation(emailBody, language);
    const result = await run.engine.summarize(run.request(120000), translation.prompt, SYSTEM_PROMPT_TRANSLATE);
    await run.check();
    if (run !== session) return;
    if (typeof result !== 'string' || !result.trim()) {
      text.textContent = t('translationEmpty');
      return;
    }
    missingZones = translation.missingZones(result);
    text.textContent = result;
    translatedLanguage = language;
  } catch {
    if (run === session) text.textContent = t(run.controller.signal.aborted ? 'translationChanged' : 'translateFailed');
  } finally {
    if (run === session) {
      translating = false;
      updateViews();
    }
  }
}

async function runSummary() {
  session?.controller.abort();
  session = null;
  emailBody = '';
  sourceNote = '';
  translatedLanguage = '';
  missingZones = [];
  translating = false;
  $('sum-translation-text').textContent = '';
  showView('overview');
  setPhase('loading');

  try {
    session = await readSession();
    const { engine, settings } = session;
    const full = await messenger.messages.getFull(Number(messageId));
    showHeader(full.headers.subject?.[0], full.headers.from?.[0]);
    const { body, attachments } = findEmailParts(full.parts);
    emailBody = summaryBody(body);
    sourceNote = !body.trim() ? 'summaryNoBody' : body.length > SUMMARY_BODY_CHAR_LIMIT ? 'summaryShortened' : '';
    // The original body is enough for both tools, even if the summary fails.
    updateViews();
    customTags = settings.customTags;
    const langName = currentLang === 'zh-CN' ? 'Chinese (中文)' : 'English';
    const prompt = buildSummaryPrompt(full.headers, body, attachments, langName);
    await session.check();
    // A local model may still be loading its weights on the first request.
    const summary = await engine.summarize(session.request(session.local ? 120000 : 60000), prompt);
    await session.check();
    if (typeof summary !== 'string' || !summary.trim()) throw new Error(t('summaryEmpty'));
    const structured = { headers: full.headers, body: emailBody, attachments };
    analysis = customTags.length
      ? await engine.analyze(session.request(15000), structured, customTags).catch(() => null)
      : null;
    await session.check();
    summaryText = summary;
    renderSuccess();
  } catch (err) {
    // Let the user identify the message before retrying an incomplete setup,
    // without loading the body just to show the error.
    if (!session) {
      const header = await messenger.messages.get(Number(messageId)).catch(() => null);
      if (header) showHeader(header.subject, header.author);
    }
    $('sum-error-hint').textContent = session?.controller.signal.aborted ? t('summaryChanged')
      : session?.local && err.name === 'TimeoutError' ? t('summaryLocalTimeout')
      : String(err.message || err) || t('summaryErrorHint');
    setPhase('error');
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  currentLang = await getLanguage();
  applyTexts();

  await runSummary();
});

$('sum-retry').addEventListener('click', () => {
  if (!$('sum-retry').disabled) return runSummary();
});
$('sum-overview-btn').addEventListener('click', () => showView('overview'));
$('sum-translate').addEventListener('click', () => doTranslate());
$('sum-translate-again').addEventListener('click', () => doTranslate(true));
$('reply-tab').addEventListener('click', () => {
  if (emailBody.trim() || reply.hasDraft()) showView('reply');
});
$('sum-settings').addEventListener('click', () => messenger.runtime.openOptionsPage());
$('sum-close').addEventListener('click', () => window.close());

$('sum-copy').addEventListener('click', async () => {
  const btn = $('sum-copy');
  if (!summaryText || btn.disabled) return;
  btn.disabled = true;
  clearTimeout(copyTimer);
  try {
    await navigator.clipboard.writeText(summaryText);
    btn.classList.add('is-copied');
    $('sum-copy-label').textContent = t('copied');
  } catch {
    btn.classList.remove('is-copied');
    $('sum-copy-label').textContent = t('summaryCopyFailed');
  } finally {
    btn.disabled = false;
    copyTimer = setTimeout(() => {
      copyTimer = null;
      btn.classList.remove('is-copied');
      $('sum-copy-label').textContent = t('copySummary');
    }, 2000);
  }
});

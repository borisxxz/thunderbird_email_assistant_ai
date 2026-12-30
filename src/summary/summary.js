import { DEFAULTS, SYSTEM_PROMPT_TRANSLATE, providerSettings } from '../core/config.js';
import { findEmailParts } from '../core/analysis.js';
import { tagsFromAnalysis } from '../core/processor.js';
import { buildSummaryPrompt } from '../core/summary.js';
import { PROVIDER_ENGINES } from '../providers/index.js';
import { getLanguage, t } from '../core/i18n.js';
import { icons } from '../ui/icons.js';

const $ = (id) => document.getElementById(id);

const messageId = new URLSearchParams(location.search).get('id');
let summaryText = '';
let analysis = null;
let customTags = [];
let emailBody = '';
let cachedSettings = null;

function applyTexts() {
  document.documentElement.lang = currentLang === 'zh-CN' ? 'zh-CN' : 'en';
  document.title = t('summaryTitle');
  $('sum-title').textContent = t('summaryTitle');
  $('sum-from-label').textContent = t('from') + ':';
  $('sum-loading-hint').textContent = t('summaryLoadingHint');
  $('sum-error-title').textContent = t('summaryFailedTitle');
  $('sum-error-hint').textContent = t('summaryErrorHint');
  $('sum-retry').textContent = t('retry');
  $('sum-settings').textContent = t('openSettings');
  $('sum-tags-title').textContent = t('suggestedTags');
  $('sum-copy-label').textContent = t('copySummary');
  $('sum-translate').textContent = t('translateBtn');
  $('sum-close').setAttribute('aria-label', t('close'));
}

function setPhase(phase) {
  $('sum-body').dataset.phase = phase;
  $('sum-body').setAttribute('aria-busy', String(phase === 'loading'));
  $('sum-copy').disabled = phase !== 'success';
}

function parseFromHeader(value) {
  if (!value) return { name: '', addr: '' };
  const match = value.match(/^\s*"?([^"<]*)"?\s*<([^>]+)>\s*$/);
  if (match) return { name: match[1].trim(), addr: match[2].trim() };
  return { name: '', addr: value.trim() };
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
  $('sum-translate-block').hidden = !emailBody.trim();
  setPhase('success');
}

async function doTranslate() {
  if (!emailBody || !cachedSettings) return;
  const btn = $('sum-translate');
  const box = $('sum-translation');
  const text = $('sum-translation-text');
  box.hidden = false;
  text.textContent = t('translating');
  btn.disabled = true;
  try {
    const engine = PROVIDER_ENGINES[cachedSettings.provider];
    const langName = currentLang === 'zh-CN' ? 'Simplified Chinese (简体中文)' : 'English';
    const prompt = [
      `Translate the following email into ${langName}.`,
      'Output ONLY the translation itself — no summary, no commentary, no quotes.',
      'Preserve paragraph breaks.',
      '',
      '--- EMAIL START ---',
      emailBody.length > 24000 ? emailBody.substring(0, 24000) + '\n…[truncated]' : emailBody,
      '--- EMAIL END ---'
    ].join('\n');
    const result = await withTimeout(engine.summarize(cachedSettings, prompt, SYSTEM_PROMPT_TRANSLATE), 120000);
    if (!result) throw new Error('empty translation');
    text.textContent = result;
  } catch (err) {
    console.error('Email Assistant: translation failed:', err);
    text.textContent = `${t('translateFailed')} — ${String(err.message || err)}`;
  } finally {
    btn.disabled = false;
  }
}

function withTimeout(promise, ms) {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise).finally(() => { if (timer) clearTimeout(timer); }),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), ms);
    })
  ]);
}

async function runSummary(preloadedFull = null) {
  setPhase('loading');
  $('sum-copy').classList.remove('is-copied');

  try {
    // Fetch only the keys this window needs. Reading DEFAULTS would pull every
    // provider's plaintext API key into this page context.
    const { provider } = await messenger.storage.local.get({ provider: DEFAULTS.provider });
    const fields = providerSettings(provider);
    const defaults = {
      provider,
      temperature: DEFAULTS.temperature,
      maxTokens: DEFAULTS.maxTokens,
      customTags: DEFAULTS.customTags,
      [fields.apiKey]: DEFAULTS[fields.apiKey],
      [fields.baseUrl]: DEFAULTS[fields.baseUrl],
      [fields.model]: DEFAULTS[fields.model]
    };
    const settings = await messenger.storage.local.get(defaults);
    ({ customTags } = settings);
    const engine = PROVIDER_ENGINES[settings.provider];
    if (!engine) throw new Error(`No engine for provider: ${settings.provider}`);

    const full = preloadedFull || await messenger.messages.getFull(Number(messageId));
    const { body, attachments } = findEmailParts(full.parts);
    const structured = { headers: full.headers, body, attachments };
    emailBody = body;
    cachedSettings = settings;

    const langName = currentLang === 'zh-CN' ? 'Chinese (中文)' : 'English';
    const prompt = buildSummaryPrompt(full.headers, body, attachments, langName);

    const summary = await withTimeout(engine.summarize(settings, prompt), 60000);
    if (typeof summary !== 'string' || !summary.trim()) throw new Error(t('summaryErrorHint'));
    const analysisResult = await withTimeout(
      engine.analyze(settings, structured, settings.customTags).catch(() => null), 15000
    ).catch(() => null);

    summaryText = summary;
    analysis = analysisResult;
    renderSuccess();
  } catch (err) {
    console.error('Email Assistant: summary failed:', err);
    $('sum-error-hint').textContent = `${t('summaryErrorHint')} — ${String(err.message || err)}`;
    setPhase('error');
  }
}

let currentLang = 'en';

document.addEventListener('DOMContentLoaded', async () => {
  currentLang = await getLanguage();
  applyTexts();

  let initialFull = null;
  try {
    initialFull = await messenger.messages.getFull(Number(messageId));
    $('sum-subject').textContent = (initialFull.headers.subject && initialFull.headers.subject[0]) || '(no subject)';
    const { name, addr } = parseFromHeader(initialFull.headers.from && initialFull.headers.from[0]);
    $('sum-from-name').textContent = name;
    $('sum-from-addr').textContent = addr;
  } catch {
    $('sum-subject').textContent = '';
  }

  runSummary(initialFull);
});

$('sum-retry').addEventListener('click', () => runSummary());
$('sum-translate').addEventListener('click', doTranslate);
$('sum-settings').addEventListener('click', () => messenger.runtime.openOptionsPage());
$('sum-close').addEventListener('click', () => window.close());

$('sum-copy').addEventListener('click', async () => {
  if (!summaryText) return;
  try {
    await navigator.clipboard.writeText(summaryText);
    $('sum-copy').classList.add('is-copied');
    $('sum-copy-label').textContent = t('copied');
    setTimeout(() => {
      $('sum-copy').classList.remove('is-copied');
      $('sum-copy-label').textContent = t('copySummary');
    }, 1500);
  } catch (err) {
    console.error('Clipboard write failed:', err);
  }
});

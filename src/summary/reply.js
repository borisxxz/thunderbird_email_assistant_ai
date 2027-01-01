import { t } from '../core/i18n.js';
import { buildReplyPrompt, detectReplyLanguage, openReply, REPLY_INSTRUCTION_LIMIT, REPLY_SYSTEM } from '../core/reply.js';

const $ = id => document.getElementById(id);

// Keep drafts scoped to this message window. Neither the model output nor
// subsequent edits go into extension storage or the next generation request.
export function createReplyView(messageId, getSource) {
  const draft = $('reply-draft');
  const instructions = $('reply-instructions');
  const tone = $('reply-tone');
  const language = $('reply-language');
  const generate = $('reply-generate');
  const copy = $('reply-copy');
  const open = $('reply-open');
  const status = $('reply-status');
  let original = '';
  let busy = '';
  let confirming = false;
  let notice = '';
  instructions.maxLength = REPLY_INSTRUCTION_LIMIT;

  function hasDraft() {
    return !!original;
  }

  function update() {
    const generated = hasDraft();
    const ready = generated && !!draft.value.trim();
    const { body, session } = getSource();
    const canGenerate = !!session && !!body.trim();
    $('reply-actions').hidden = $('reply-panel').hidden || confirming;
    $('reply-confirm').hidden = $('reply-panel').hidden || !confirming;
    $('reply-result').hidden = !generated;
    copy.hidden = open.hidden = !generated;
    copy.disabled = open.disabled = !!busy || !ready;
    generate.disabled = !!busy || !canGenerate;
    generate.textContent = t(busy === 'generate' ? 'replyGenerating' : generated ? 'replyRegenerate' : 'replyGenerate');
    generate.classList.toggle('ea-btn--primary', !generated);
    generate.classList.toggle('ea-btn--secondary', generated);
    generate.classList.toggle('is-loading', busy === 'generate');
    open.textContent = t(busy === 'open' ? 'replyOpening' : 'replyOpen');
    tone.disabled = language.disabled = instructions.disabled = busy === 'generate';
    draft.readOnly = busy === 'generate' || busy === 'open';
    $('reply-panel').setAttribute('aria-busy', String(busy === 'generate'));
    status.textContent = notice ? t(notice) : busy === 'open' ? t('replyPermissionHint') : '';
    status.hidden = !status.textContent;
    status.classList.toggle('is-error', !!notice && !['copied', 'replyOpened'].includes(notice));
  }

  function applyTexts() {
    for (const [id, key] of Object.entries({
      tab: 'replyTab', options: 'replyOptions', 'tone-label': 'replyTone',
      concise: 'replyConcise', formal: 'replyFormal', friendly: 'replyFriendly',
      'language-label': 'replyLanguage', original: 'replyOriginal',
      'instructions-label': 'replyInstructions', hint: 'replyHint',
      'draft-label': 'replyDraft', review: 'replyReview', copy: 'replyCopy',
      'replace-note': 'replyReplaceNote', keep: 'replyKeep', replace: 'replyReplace'
    })) $('reply-' + id).textContent = t(key);
    instructions.placeholder = t('replyExample');
  }

  async function generateDraft(replace = false) {
    const { session, body } = getSource();
    if (busy || !session || !body.trim() || confirming !== replace) return;
    if (original && draft.value !== original && !replace) {
      confirming = true;
      update();
      $('reply-keep').focus();
      return;
    }
    confirming = false;
    notice = '';
    busy = 'generate';
    update();
    try {
      const detected = language.value === 'original' ? await detectReplyLanguage(body) : '';
      const prompt = buildReplyPrompt(body, {
        tone: tone.value, language: language.value, instructions: instructions.value, detected
      });
      await session.check();
      const text = await session.engine.summarize(session.request(120000), prompt, REPLY_SYSTEM);
      await session.check();
      if (typeof text !== 'string' || !text.trim()) {
        notice = 'replyEmpty';
        return;
      }
      draft.value = text.trim();
      original = draft.value;
      $('reply-settings').open = false;
    } catch {
      notice = session.controller.signal.aborted ? 'replyChanged' : 'replyFailed';
    } finally {
      busy = '';
      update();
      if (!$('reply-panel').hidden) {
        if (notice) status.scrollIntoView({ block: 'nearest' });
        else draft.focus();
      }
    }
  }

  async function useDraft(action) {
    if (busy || !original || !draft.value.trim()) return;
    busy = action;
    notice = '';
    update();
    try {
      if (action === 'copy') {
        await navigator.clipboard.writeText(draft.value);
        notice = 'copied';
      } else {
        notice = await openReply(messageId, draft.value);
      }
    } catch {
      notice = action === 'copy' ? 'summaryCopyFailed' : 'replyOpenFailed';
    } finally {
      busy = '';
      update();
      if (!$('reply-panel').hidden) status.scrollIntoView({ block: 'nearest' });
    }
  }

  generate.addEventListener('click', () => generateDraft());
  $('reply-replace').addEventListener('click', () => generateDraft(true));
  $('reply-keep').addEventListener('click', () => {
    confirming = false;
    update();
    draft.focus();
  });
  draft.addEventListener('input', () => {
    notice = '';
    confirming = false;
    update();
  });
  copy.addEventListener('click', () => useDraft('copy'));
  open.addEventListener('click', () => useDraft('open'));
  return { update, applyTexts, hasDraft };
}

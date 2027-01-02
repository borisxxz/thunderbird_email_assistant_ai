import { SYSTEM_PROMPT_TRANSLATE } from '../core/config.js';
import { t } from '../core/i18n.js';
import { SUMMARY_BODY_CHAR_LIMIT } from '../core/summary.js';
import { prepareTranslation, preserveTranslationLayout, splitTranslation } from '../core/translation.js';

const $ = id => document.getElementById(id);

// All text, results and retry state belong to this message window. The
// summary and reply share the provider session, never this cancellation.
export function createTranslationView(getSource, updateBusy) {
  const output = $('sum-translation-text');
  const plan = $('sum-translation-plan');
  const start = $('sum-translate-start');
  const excerpt = $('sum-translate-excerpt');
  const again = $('sum-translate-again');
  const back = $('sum-translate-back');
  const cancel = $('sum-translate-cancel');
  const retry = $('sum-translate-retry');
  const resume = $('sum-translate-resume');
  const review = $('sum-translate-review');
  const status = $('sum-translation-status');
  const progress = $('sum-translation-progress');
  const note = $('sum-translation-note');
  let readBody;
  let body;
  let excerptText;
  let parts;
  let job;
  let active;
  let choosing = false;

  function stop() {
    const controller = active;
    active = null;
    controller?.abort();
  }

  function reset(read) {
    stop();
    readBody = read;
    body = excerptText = undefined;
    parts = job = null;
    choosing = false;
    output.textContent = '';
    note.textContent = '';
  }

  function updateReview() {
    const { flagged, nextCheck } = job;
    const position = flagged.length > 1 ? ' · ' + (nextCheck + 1) + '/' + flagged.length : '';
    review.textContent = t('translationReview', { part: flagged[nextCheck] + 1 }) + position;
  }

  function update() {
    const { session, language } = getSource();
    const visible = !$('sum-translation').hidden;
    const invalid = session?.controller.signal.aborted;
    if (active && (invalid || job.language !== language)) stop();
    const full = job?.kind === 'full';
    const total = job?.items.length || 0;
    const done = job?.done || 0;
    const failed = job?.failed || 0;
    const pending = total - done - failed;
    const current = job?.language === language;
    const showPlan = choosing && !invalid;
    plan.hidden = !showPlan;
    if (showPlan) {
      const count = parts.length;
      $('sum-plan-title').textContent = t('translationPlan');
      $('sum-plan-detail').textContent = t(count === 1 ? 'translationOnePart' : 'translationDetail', { count });
      $('sum-plan-privacy').textContent = t('translationPrivacy');
      start.textContent = t(count === 1 ? 'translationStartOne' : 'translationStart', { count });
      excerpt.hidden = !excerptText;
      excerpt.textContent = t('translateExcerpt');
    }

    const showing = visible && !showPlan;
    output.hidden = showPlan;
    const warnings = [];
    if (job?.zones.size) warnings.push(t('translationCheckZones', {
      zones: [...job.zones].slice(0, 3).join(language === 'zh-CN' ? '、' : ', ')
    }));
    if (job?.review) warnings.push(t('translationCheckLayout'));
    note.hidden = !showing || !warnings.length;
    note.textContent = note.hidden ? '' : warnings.join(' ');
    review.hidden = !showing || !!active || !job?.flagged.length;
    if (!review.hidden) updateReview();
    const canRetry = showing && full && current && !active && !invalid;
    retry.hidden = !canRetry || !failed;
    resume.hidden = !canRetry || !pending;
    again.hidden = !showing || !!active || invalid || !job || (canRetry && done < total);
    back.hidden = !visible || !showPlan || !current;
    cancel.hidden = !showing || !active;
    $('sum-translation-loading').hidden = !active || done + failed > 0;
    $('sum-footer').hidden = visible && (showPlan ? back.hidden : !job);
    $('sum-translation-actions').hidden = !visible;
    $('sum-translation-feedback').hidden = !showing;
    retry.textContent = t('translationRetry', { count: failed });
    resume.textContent = t('translationResume', { count: pending });
    again.textContent = t(parts ? 'translationChoose' : 'translateAgain');
    back.textContent = t('translationBack');
    cancel.textContent = t('translationCancel');

    let message = '';
    if (invalid) {
      message = t('translationChanged');
      if (!done) output.textContent = message;
    } else if (active) {
      message = full ? t('translationProgress', { part: job.index + 1, total, done }) : t('translating');
    } else if (full) {
      message = done === total ? t('translationComplete', { total })
        : t(pending ? 'translationPaused' : 'translationPartial', { done, total, failed });
      if (!done && !failed) output.textContent = t('translationStopped');
    } else if (job) {
      message = t(job.error || (!done ? 'translationStopped'
        : job.kind === 'excerpt' ? 'translationExcerptReady' : 'translationReady'));
      if (!done) output.textContent = message;
    }
    status.textContent = message;
    // For a single failed or cancelled request the same message is already
    // visible in the body. Keep only its live announcement in the footer.
    status.classList.toggle('ea-translation__announcement', !active && !done && (!full || !!invalid));
    status.classList.toggle('is-error', !!invalid || (!active && failed > 0));
    progress.hidden = !full || !active;
    if (!progress.hidden) {
      progress.max = total;
      progress.value = done;
    }
    updateBusy();
  }

  function showPlan() {
    if (!parts) {
      parts = splitTranslation(body);
      const prefix = body.slice(0, SUMMARY_BODY_CHAR_LIMIT).replace(/[\uD800-\uDBFF]$/, '');
      excerptText = prefix.trim() ? prefix : '';
    }
    const returning = document.activeElement === again;
    choosing = true;
    $('sum-body').scrollTop = 0;
    update();
    if (returning) start.focus();
  }

  function open(refresh = false) {
    const { session, language } = getSource();
    if (!session || active || $('sum-translation').hidden) return;
    if (session.controller.signal.aborted) return update();
    if (readBody) {
      try {
        body = readBody();
      } catch {
        body = '';
      }
      readBody = null;
    }
    if (!body?.trim()) {
      output.textContent = t('translationReadFailed');
      return;
    }
    if (!refresh && job?.language === language && (parts || job.done || !job.error)) return;
    if (body.length > SUMMARY_BODY_CHAR_LIMIT) return showPlan();
    return begin('single');
  }

  function begin(kind) {
    const { session, language } = getSource();
    if (!session || active || session.controller.signal.aborted || $('sum-translation').hidden) return;
    if (kind !== 'single' && (!choosing || !parts)) return;
    if (kind === 'excerpt' && !excerptText) return;
    choosing = false;
    $('sum-body').scrollTop = 0;
    const items = kind === 'full' ? parts.map(part => ({ ...part, state: 'pending' }))
      : [{ text: kind === 'excerpt' ? excerptText : body, state: 'pending' }];
    job = { kind, language, items, done: 0, failed: 0, zones: new Set(), review: false, flagged: [], nextCheck: 0 };
    return process('pending');
  }

  // Work in order so a cancel, permission change or timeout never leaves a
  // queue of already dispatched requests. A retry visits failed slots only.
  async function process(state) {
    const { session, language } = getSource();
    if (!job || active || choosing || $('sum-translation').hidden || job.language !== language || session.controller.signal.aborted) return;
    const controller = new AbortController();
    active = controller;
    if (!job.done && !job.failed) output.textContent = '';
    const { items, kind } = job;
    try {
      for (const [index, item] of items.entries()) {
        if (item.state !== state) continue;
        job.index = index;
        update();
        if (controller.signal.aborted) return;
        const translation = prepareTranslation(item.text, language);
        let result;
        let error;
        try {
          await session.check();
          if (controller.signal.aborted) return;
          const settings = session.request(120000, controller.signal);
          result = await session.engine.summarize(settings, translation.prompt, SYSTEM_PROMPT_TRANSLATE);
          await session.check();
          if (typeof result !== 'string' || !result.trim()) error = 'translationEmpty';
        } catch {
          error = 'translateFailed';
        }
        // Some adapters can still resolve after a cancelled request. Never
        // let that response update a replacement run or a different language.
        if (controller.signal.aborted || session.controller.signal.aborted) return;
        if (item.state === 'failed') job.failed--;
        if (error) {
          item.state = 'failed';
          job.failed++;
          job.error = error;
        } else {
          item.state = 'done';
          job.done++;
          const layout = preserveTranslationLayout(item.text, result);
          result = layout.text;
          job.review ||= layout.review;
          const missing = translation.missingZones(result);
          for (const zone of missing) job.zones.add(zone);
          if (kind === 'full' && (layout.review || missing.length)) job.flagged.push(index);
        }
        if (kind === 'full') {
          if (!item.node) {
            item.node = document.createElement('span');
            output.appendChild(item.node);
          }
          item.node.classList.toggle('is-missing', !!error);
          item.node.textContent = error ? t('translationGap', { part: index + 1 })
            : item.before + result.trim() + item.after;
        } else if (!error) {
          output.textContent = result;
        }
      }
    } finally {
      if (active === controller) {
        active = null;
        if (state === 'failed') job.flagged.sort((a, b) => a - b);
        update();
      }
    }
  }

  start.addEventListener('click', () => begin('full'));
  excerpt.addEventListener('click', () => begin('excerpt'));
  again.addEventListener('click', () => open(true));
  retry.addEventListener('click', () => process('failed'));
  resume.addEventListener('click', () => process('pending'));
  review.addEventListener('click', () => {
    if (review.hidden || !job?.flagged.length) return;
    const { items, flagged, nextCheck } = job;
    const node = items[flagged[nextCheck]].node;
    node.tabIndex = -1;
    node.focus({ preventScroll: true });
    node.scrollIntoView({ block: 'start' });
    job.nextCheck = (nextCheck + 1) % flagged.length;
    updateReview();
  });
  cancel.addEventListener('click', () => {
    if (!active) return;
    stop();
    update();
    (resume.hidden ? retry.hidden ? again : retry : resume).focus();
  });
  back.addEventListener('click', () => {
    choosing = false;
    update();
    again.focus();
  });
  return { open, reset, update, busy: () => !!active, available: () => !!readBody || body !== undefined };
}

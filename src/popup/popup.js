import { DEFAULTS, PROVIDERS, providerSettings } from '../core/config.js';
import { batchCheckNote, getLanguage, t } from '../core/i18n.js';
import { scanSelection } from '../core/selection.js';

const $ = (id) => document.getElementById(id);

let pollTimer = null;
let selection = [];
let runningId;
let retryBatchId;
let sourceClosed = false;
const params = new URLSearchParams(location.search);
const sourceWindow = Number(params.get('win'));
const sourceTab = params.has('tab') ? Number(params.get('tab')) : null;

async function send(msg) {
  const status = await messenger.runtime.sendMessage(msg);
  // Opening or refreshing another panel must not offer Retry for this tab's
  // selection, or clear the error in the panel that can actually retry it.
  if (status?.phase === 'error' && status.source?.windowId != null &&
      (status.source.windowId !== sourceWindow || status.source.tabId !== sourceTab)) {
    return { phase: 'idle', selectionEmpty: status.selectionEmpty };
  }
  return status;
}

function applyTexts() {
  document.documentElement.lang = currentLang === 'zh-CN' ? 'zh-CN' : 'en';
  $('popup-title').textContent = t('brandTitle');
  $('empty-title').textContent = t('emptyTitle');
  $('empty-desc').textContent = t('emptyDesc');
  $('btn-refresh').textContent = t('refreshSelection');
  $('idle-desc').textContent = t('popupIdleDesc');
  $('btn-start-label').textContent = t('startBatch');
  $('btn-cancel').textContent = t('cancelRun');
  $('ok-label').textContent = t('okStat');
  $('fail-label').textContent = t('failStat');
  $('ok-label-2').textContent = t('okStat');
  $('fail-label-2').textContent = t('failStat');
  $('btn-rescan-done').textContent = t('rescan');
  $('btn-rescan-cancelled').textContent = t('rescan');
  $('cancelled-title').textContent = t('popupStatusCancelled');
  $('error-title').textContent = t('errorTitle');
  $('error-desc').textContent = t('errorHint');
  $('btn-retry').textContent = t('retry');
  $('btn-error-settings').textContent = t('openSettings');
  $('foot-local').textContent = t('localBadge');
  $('btn-settings').textContent = t('openSettings') + ' →';
  $('review-title').textContent = t('reviewTitle');
  $('review-desc').textContent = t('reviewDesc');
  $('btn-review-discard').textContent = t('reviewDiscard');
  $('action-label').textContent = t('batchActionLabel');
  $('action-tag').textContent = t('actionTagOnly');
  $('action-tagmove').textContent = t('actionTagMove');
  $('action-move').textContent = t('actionMoveOnly');
}

function setInlineStatus(kind, text) {
  const node = $('inline-status');
  node.className = kind ? `ea-status ea-status--${kind}` : 'ea-status';
  node.innerHTML = '';
  const dot = document.createElement('span');
  dot.className = 'ea-status__dot';
  node.append(dot, document.createTextNode(text));
  if (review && (kind === 'warning' || kind === 'danger')) node.scrollIntoView?.({ block: 'nearest' });
}

function setPhase(phase) {
  $('popup-body').dataset.phase = phase;
}

async function renderFooter() {
  // Only the provider label and model are needed here — reading DEFAULTS would
  // pull every provider's plaintext API key into this page context.
  const { provider } = await messenger.storage.local.get({ provider: DEFAULTS.provider });
  const meta = PROVIDERS[provider] || {};
  const { model: modelField } = providerSettings(provider);
  const model = (await messenger.storage.local.get({ [modelField]: '' }))[modelField] || '';
  $('foot-provider').textContent = meta.label || provider;
  $('foot-model').textContent = model;
  $('foot-local').hidden = provider !== 'ollama';
}

function renderSelectionCount() {
  $('idle-title').textContent = t('popupSelected', { count: selection.length });
}

// Keep the original review numbers even when analysis skipped a row or a
// retry finished out of order. Collapse adjacent rows for narrow panels.
function reviewNumbers(rows) {
  if (!rows?.length) return '';
  const ranges = [];
  for (let i = 0; i < rows.length; i++) {
    const first = rows[i];
    while (rows[i + 1] === rows[i] + 1) i++;
    ranges.push(first === rows[i] ? `#${first}` : `#${first}–#${rows[i]}`);
  }
  return ` (${ranges.join(', ')})`;
}

function renderBatch(status) {
  retryBatchId = status.phase === 'error' ? status.batchId : undefined;
  const checkNote = batchCheckNote(status, reviewNumbers(status.unconfirmedRows));
  const failLabel = t(status.unconfirmedMoves ? 'checkStat' : 'failStat');
  const failed = status.fail - (status.unconfirmedMoves || 0);
  $('popup-body').dataset.checkMoves = String(!!status.unconfirmedMoves);
  if (status.phase === 'reviewing') return startReview(status);
  if (review) {
    closeTagMenu();
    review = null;
  }
  if (status.phase === 'idle') return renderIdleOrEmpty();
  if (status.phase === 'analyzing' || status.phase === 'applying') {
    runningId = status.batchId;
    const label = status.phase === 'applying' ? t('applyingLabel') : t('runningLabel');
    $('run-label').textContent = `${label} ${status.current}/${status.total}`;
    const pct = status.total ? Math.round((status.current / status.total) * 100) : 0;
    $('run-pct').textContent = pct + '%';
    $('run-fill').style.width = pct + '%';
    $('run-progress').setAttribute('aria-valuenow', pct);
    $('run-subject').textContent = status.lastSubject || '';
    $('run-subject').title = status.lastSubject || '';
    setPhase(status.phase === 'applying' ? 'applying' : 'running');
    setInlineStatus('accent', status.phase === 'applying' ? t('applyingLabel') : t('popupStatusRunning'));
  } else if (status.phase === 'done') {
    $('ok-label').textContent = t(checkNote ? 'processedStat' : 'okStat');
    $('fail-label').textContent = failLabel;
    $('ok-num').textContent = status.ok;
    $('fail-num').textContent = status.fail;
    $('done-moved').hidden = !(status.moved || (status.skippedNotes || []).length);
    $('done-moved').textContent = [
      status.moved ? t('movedStat', { count: status.moved }) : '',
      ...new Set((status.skippedNotes || []).map(n => n.split(' · ').pop()))
    ].filter(Boolean).join('\n');
    renderFailDetails(status);
    setPhase('done');
    const done = failed > 0 ? t('popupStatusPartial', { fail: failed })
      : status.unconfirmedMoves ? '' : t('popupStatusDone');
    const warn = status.fail > 0 || status.uncheckedDestinations;
    setInlineStatus(warn ? 'warning' : checkNote ? '' : 'success', [done, checkNote].filter(Boolean).join(' '));
  } else if (status.phase === 'cancelled') {
    $('ok-label-2').textContent = t(checkNote ? 'processedStat' : 'okStat');
    $('fail-label-2').textContent = failLabel;
    $('cancelled-ok').textContent = status.ok;
    $('cancelled-fail').textContent = status.fail;
    $('cancelled-desc').textContent = `${$('ok-label-2').textContent} ${status.ok} · ${t('failStat')} ${failed}`;
    setPhase('cancelled');
    setInlineStatus('warning', [t('popupStatusCancelled'), checkNote].filter(Boolean).join(' '));
  } else if (status.phase === 'error') {
    $('error-desc').textContent = [status.lastError, t('errorHint')].filter(Boolean).join(' — ');
    setPhase('error');
    setInlineStatus('danger', t('popupStatusError'));
  }
}

function renderFailDetails(status) {
  const wrap = $('fail-details');
  wrap.innerHTML = '';
  if (status.analysisFailed) {
    wrap.appendChild(document.createElement('div')).textContent = t('analysisFailedNote', { count: status.analysisFailed });
  }
  const details = status.failDetails || [];
  const shown = details.slice(0, 2);
  for (const d of shown) {
    const line = document.createElement('div');
    line.textContent = `#${d.n} ${d.subject ? d.subject + ' · ' : ''}${d.reason || ''}`;
    line.title = line.textContent;
    wrap.appendChild(line);
  }
  if (status.fail > shown.length) {
    const key = status.unconfirmedMoves ? 'checkDetailMore' : 'failDetailMore';
    wrap.appendChild(document.createElement('div')).textContent = t(key, { count: status.fail - shown.length });
  }
}

// idle/empty 由本地 selection 驱动；其余阶段由 background 驱动
function renderIdleOrEmpty() {
  if (selection.length === 0) {
    setPhase('empty');
    setInlineStatus(null, t('popupStatusEmpty'));
  } else {
    renderSelectionCount();
    setPhase('idle');
    setInlineStatus(null, t('popupStatusReady'));
  }
}

// ---------- Review（标签确认）视图 ----------
let review = null;

function startReview(status) {
  const same = review && review.id === status.batchId;
  const revision = status.reviewRevision ?? 0;
  // A routine poll must not undo a local edit. A rejected operation returns
  // the current draft so the user can review it before trying again.
  if (same && !status.reviewConflict && (review.saving || review.revision >= revision)) return;
  closeTagMenu();
  review = {
    id: status.batchId, revision, action: status.batchAction,
    rows: status.reviewItems.map(item => ({ ...item, tags: [...item.tags] })),
    catalog: status.catalog, saving: false, submitting: false
  };
  const actionLabel = { tag: 'actionTagOnly', move: 'actionMoveOnly', tag_move: 'actionTagMove' };
  $('review-desc').textContent = t(actionLabel[review.action]) + ' · ' + t('reviewDesc');
  renderReview();
  setPhase('reviewing');
  if (same || status.reviewConflict) setInlineStatus('warning', t('reviewChanged'));
  else setInlineStatus('accent', t('reviewTitle'));
}

function updateReviewButtons() {
  const count = review.rows.filter(item => !item.failed).length;
  const busy = review.saving || review.submitting;
  const label = { tag: 'reviewApplyCount', move: 'reviewMoveCount', tag_move: 'reviewTagMoveCount' };
  $('btn-apply').textContent = t(label[review.action], { count });
  $('btn-apply').disabled = busy || count === 0;
  $('btn-review-discard').disabled = busy;
}

function reviewRequest(draft, type) {
  const items = draft.rows.filter(item => !item.failed).map(item => ({ id: item.id, tags: [...item.tags] }));
  return { type, batchId: draft.id, reviewRevision: draft.revision, items };
}

// Save in order. Edits made while waiting are sent together against the
// accepted revision; a response for an old review cannot replace a new one.
async function syncReviewDraft() {
  const draft = review;
  draft.dirty = true;
  if (draft.saving) return;
  draft.saving = true;
  try {
    while (draft.dirty) {
      draft.dirty = false;
      const status = await send(reviewRequest(draft, 'ea.batch.review'));
      if (draft !== review) return;
      if (status.reviewConflict || status.phase !== 'reviewing' || status.batchId !== draft.id) {
        return renderBatch(status);
      }
      draft.revision = status.reviewRevision;
    }
  } catch {
    if (draft === review) setInlineStatus('danger', t('reviewSaveFailed'));
  } finally {
    draft.saving = false;
    if (draft === review) updateReviewButtons();
  }
}

function renderReview(focusItem) {
  const wrap = $('review-list');
  const scrollTop = wrap.scrollTop;
  wrap.replaceChildren();
  const draft = review;
  let focus;

  for (const [index, item] of draft.rows.entries()) {
    const row = document.createElement('div');
    row.className = 'ea-review-item' + (item.failed ? ' ea-review-item--failed' : '');

    const subject = document.createElement('div');
    subject.className = 'ea-review-item__subject';
    subject.textContent = item.subject ? `#${index + 1} ${item.subject}` : `#${index + 1}`;
    subject.title = subject.textContent;
    row.appendChild(subject);

    const target = draft.action === 'tag'
      ? null
      : item.tags
        .map(key => draft.catalog[key])
        .find(meta => meta && !meta.moveNone && (meta.folderId || meta.folderAuto));
    if (target) {
      const moveLine = document.createElement('div');
      moveLine.className = 'ea-review-item__move';
      moveLine.textContent = `→ ${target.folderLabel || target.folderId}`;
      moveLine.title = moveLine.textContent;
      row.appendChild(moveLine);
    }

    const tags = document.createElement('div');
    tags.className = 'ea-review-item__tags';

    if (item.failed) {
      tags.appendChild(makeChip(t('reviewFailed'), item.failed, 'ea-chip--failed'));
    } else if (!item.tags.length) {
      tags.appendChild(makeChip(t('noTags'), '', 'ea-chip--none'));
    } else {
      for (const key of item.tags) {
        const meta = draft.catalog[key] || { name: key, color: '' };
        const chip = makeChip(meta.name, key, '', meta.color);
        chip.setAttribute('aria-label', t('reviewRemoveTag', { name: meta.name }));
        chip.addEventListener('click', () => {
          if (draft !== review || draft.submitting) return;
          item.tags = item.tags.filter(k => k !== key);
          closeTagMenu();
          syncReviewDraft();
          renderReview(item);
        });
        tags.appendChild(chip);
      }
    }

    if (!item.failed) {
      const add = document.createElement('button');
      add.className = 'ea-chip ea-chip--add';
      add.type = 'button';
      add.textContent = '+ ' + t('addTagShort');
      add.setAttribute('aria-label', t('addTagShort'));
      add.setAttribute('aria-expanded', 'false');
      if (item === focusItem) focus = add;
      add.addEventListener('click', (e) => {
        if (draft !== review || draft.submitting) return;
        e.stopPropagation();
        const existing = menuAnchor === add;
        closeTagMenu();
        if (existing) return;
        openTagMenu(item, add);
      });
      tags.appendChild(add);
    }

    row.appendChild(tags);
    wrap.appendChild(row);
  }

  wrap.scrollTop = scrollTop;
  if (focus) focus.focus({ preventScroll: true });
  updateReviewButtons();
}

function makeChip(text, key, extra, color) {
  const chip = document.createElement(extra ? 'span' : 'button');
  if (!extra) chip.type = 'button';
  chip.className = 'ea-chip' + (extra ? ' ' + extra : '');
  chip.textContent = text;
  if (key && !extra) chip.dataset.tagKey = key;
  if (extra === 'ea-chip--failed') chip.title = key;
  if (color) chip.style.setProperty('--chip-color', color);
  return chip;
}

let menuAnchor = null;
function openTagMenu(item, anchor) {
  const draft = review;
  menuAnchor = anchor;
  anchor.setAttribute('aria-expanded', 'true');
  const menu = document.createElement('div');
  menu.className = 'ea-tag-menu ea-tag-menu--floating';
  menu.tabIndex = -1;
  menu.setAttribute('role', 'group');
  menu.setAttribute('aria-label', t('addTagShort'));
  for (const [key, meta] of Object.entries(draft.catalog)) {
    if (meta.reserved) continue; // failure marker is background-managed only
    const picked = item.tags.includes(key);
    const opt = document.createElement('button');
    opt.type = 'button';
    opt.disabled = picked;
    if (picked) opt.classList.add('is-picked');
    const dot = document.createElement('span');
    dot.className = 'ea-tag-menu__dot';
    dot.style.background = meta.color || 'var(--border-1)';
    opt.append(dot, document.createTextNode(meta.name || key));
    opt.addEventListener('click', () => {
      if (draft !== review || draft.submitting || menuAnchor !== anchor) return;
      if (!item.tags.includes(key)) item.tags.push(key);
      closeTagMenu();
      syncReviewDraft();
      renderReview(item);
    });
    menu.appendChild(opt);
  }
  // Render as a fixed overlay on <body>: an absolutely positioned menu inside
  // the scrollable review list gets clipped by the scroll container, which is
  // exactly why the menu appeared "below the page" until the list was scrolled.
  document.body.appendChild(menu);
  positionTagMenu(menu, anchor);
  const choices = [...menu.querySelectorAll('button:enabled')];
  (choices[0] || menu).focus({ preventScroll: true });
  menu.addEventListener('keydown', event => {
    if (choices.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const index = (choices.indexOf(document.activeElement) + step + choices.length) % choices.length;
      choices[index].focus();
    }
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') event.preventDefault();
      closeTagMenu();
      anchor.focus({ preventScroll: true });
    }
  });
}

// Place the floating menu using viewport coordinates: open below the anchor,
// flip above when it would overflow the bottom, and always keep it fully
// inside the window.
function positionTagMenu(menu, anchor) {
  const margin = 8;
  const gap = 4;
  const a = anchor.getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  const maxHeight = window.innerHeight - margin * 2;
  if (m.height > maxHeight) menu.style.maxHeight = `${maxHeight}px`;
  const height = Math.min(m.height, maxHeight);
  const left = Math.min(Math.max(margin, a.right - m.width), window.innerWidth - m.width - margin);
  let top = a.bottom + gap;
  // At the end of a scrolling list, keep the confirmation buttons clear.
  const bottom = Math.min($('review-list').getBoundingClientRect().bottom, window.innerHeight - margin);
  const above = a.top - gap - height;
  if (top + height > bottom && above >= margin) top = above;
  else top = Math.min(top, window.innerHeight - margin - height);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function closeTagMenu() {
  if (menuAnchor) menuAnchor.setAttribute('aria-expanded', 'false');
  menuAnchor = null;
  document.querySelectorAll('.ea-tag-menu').forEach(m => m.remove());
}

document.addEventListener('click', (e) => {
  if (!e.target.closest('.ea-tag-menu') && !e.target.closest('.ea-chip--add')) closeTagMenu();
});
// A fixed menu would detach from its row while the list scrolls — close it.
document.addEventListener('scroll', (e) => {
  const target = e.target;
  if (target && target.nodeType === 1 && target.closest('.ea-tag-menu')) return;
  closeTagMenu();
}, true);
window.addEventListener('resize', () => closeTagMenu());

function schedulePoll(delayMs) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, delayMs);
}

async function poll() {
  try {
    const status = await send({ type: 'ea.batch.status' });
    renderBatch(status);
    schedulePoll(['analyzing', 'applying'].includes(status.phase) ? 1000 : 4000);
  } catch {
    schedulePoll(2000);
  }
}

async function scanSelectionHere() {
  if (sourceClosed) return [];
  const messages = await scanSelection(sourceWindow, sourceTab);
  // A paginated query can finish after the originating tab has gone away.
  return sourceClosed ? [] : messages;
}

async function rescan() {
  try {
    selection = await scanSelectionHere();
  } catch {
    selection = [];
  }
  const status = await send({ type: 'ea.batch.status' });
  if (['analyzing', 'applying', 'reviewing'].includes(status.phase)) {
    renderBatch(status);
    return;
  }
  if (status.phase !== 'idle') await send({ type: 'ea.batch.reset', batchId: status.batchId });
  renderIdleOrEmpty();
}

let currentLang = 'en';
let batchAction = 'tag';

function renderActionSeg() {
  for (const btn of document.querySelectorAll('#action-seg button')) {
    const active = btn.dataset.action === batchAction;
    btn.tabIndex = active ? 0 : -1;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-checked', String(active));
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  currentLang = await getLanguage();
  applyTexts();
  renderFooter();
  const stored = await messenger.storage.local.get({ batchAction: DEFAULTS.batchAction });
  batchAction = stored.batchAction;
  renderActionSeg();
  for (const btn of document.querySelectorAll('#action-seg button')) {
    btn.setAttribute('role', 'radio');
    btn.addEventListener('keydown', event => {
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
      if (!step) return;
      event.preventDefault();
      const buttons = [...document.querySelectorAll('#action-seg button')];
      const next = buttons[(buttons.indexOf(btn) + step + buttons.length) % buttons.length];
      next.click();
      next.focus();
    });
    btn.addEventListener('click', async () => {
      batchAction = btn.dataset.action;
      renderActionSeg();
      await messenger.storage.local.set({ batchAction });
    });
  }
  await rescan();
  poll();

  // Thunderbird 121+: refresh the selection count live while the popup is open.
  if (messenger.mailTabs && messenger.mailTabs.onSelectedMessagesChanged) {
    messenger.mailTabs.onSelectedMessagesChanged.addListener(async tab => {
      if (tab.windowId !== sourceWindow || (sourceTab !== null && tab.id !== sourceTab)) return;
      const status = await send({ type: 'ea.batch.status' });
      if (status.phase === 'idle') await rescan();
    });
  }
  messenger.tabs?.onRemoved?.addListener(tabId => {
    if (tabId !== sourceTab) return;
    sourceClosed = true;
    selection = [];
    $('empty-desc').textContent = t('sourceClosed');
    if ($('popup-body').dataset.phase === 'idle') renderIdleOrEmpty();
  });
});

async function startSelection(retryId) {
  const start = $('btn-start');
  const retry = $('btn-retry');
  if (start.disabled || retry.disabled) return;
  start.disabled = retry.disabled = true;
  const action = batchAction;
  try {
    const messages = await scanSelectionHere().catch(() => []);
    const resp = await send({
      type: 'ea.batch.startWith', messages, batchAction: action, retryBatchId: retryId,
      windowId: sourceWindow, tabId: sourceTab
    });
    if (resp?.alreadyRunning) {
      $('popup-body').classList.add('ea-shake');
      setTimeout(() => $('popup-body').classList.remove('ea-shake'), 300);
      setInlineStatus('warning', t('popupStatusAlreadyRunning'));
    } else if (resp?.selectionEmpty) {
      selection = [];
      if (resp.phase === 'error') await send({ type: 'ea.batch.reset', batchId: resp.batchId });
      renderIdleOrEmpty();
    } else {
      schedulePoll(200);
    }
  } finally {
    start.disabled = retry.disabled = false;
  }
}

$('btn-start').addEventListener('click', () => startSelection());
$('btn-cancel').addEventListener('click', () => send({ type: 'ea.batch.cancel', batchId: runningId }));
$('btn-refresh').addEventListener('click', rescan);
$('btn-rescan-done').addEventListener('click', rescan);
$('btn-rescan-cancelled').addEventListener('click', rescan);
$('btn-retry').addEventListener('click', () => startSelection(retryBatchId));
$('btn-error-settings').addEventListener('click', () => messenger.runtime.openOptionsPage());
$('btn-settings').addEventListener('click', () => messenger.runtime.openOptionsPage());
async function finishReview(type) {
  const draft = review;
  if (!draft || draft.saving || draft.submitting) return;
  draft.submitting = true;
  closeTagMenu();
  updateReviewButtons();
  schedulePoll(200);
  try {
    const status = await send(reviewRequest(draft, type));
    if (review !== draft) return;
    renderBatch(status);
    if (status.phase === 'idle') await rescan();
  } catch {
    if (review === draft) setInlineStatus('danger', t('reviewSaveFailed'));
  } finally {
    draft.submitting = false;
    if (review === draft) updateReviewButtons();
    schedulePoll(200);
  }
}

$('btn-apply').addEventListener('click', () => finishReview('ea.batch.apply'));
$('btn-review-discard').addEventListener('click', () => finishReview('ea.batch.reset'));

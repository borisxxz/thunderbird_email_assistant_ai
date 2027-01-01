import { incomingHandler } from './core/incoming.js';
import { retireLegacyHosts } from './core/host-access.js';
import { analyzeMessage } from './core/processor.js';
import { armAbort, triggerAbort } from './providers/utils.js';
import { DEFAULTS, FAILED_TAG } from './core/config.js';
import { accountSkipReason, ensureTagsExist } from './core/tags.js';
import { batchCheckNote, getLanguage, t } from './core/i18n.js';
import { initVersionTracking } from './core/updates.js';
import {
  inspectDestination, isMovedCopy, matchesReviewedHeaders, moveIsUnconfirmed,
  MoveNeedsCheck, moveWithConfirmation, pendingMoveDestination, prepareMove, registerMove,
  rememberDestinationTags
} from './core/move.js';
import { scanSelection } from './core/selection.js';

console.log("Email Assistant: Background script loaded.");

function notifyBasic(text) {
  messenger.notifications.create({
    type: 'basic',
    title: t('notifyTitle'),
    message: text,
    iconUrl: messenger.runtime.getURL('icons/icon-48.png')
  });
}

// Toolbar button opens the batch panel as a tab inside the Thunderbird
// window it was clicked in: it stays visible when the user switches apps
// (unlike a popup) and lives inside Thunderbird (unlike a separate window).
// Bind the panel to the mail tab that was active before the panel opened.
const panelByWindow = new Map();

messenger.browserAction.onClicked.addListener(async (tab) => {
  const winId = tab.windowId;
  const source = tab.mailTab || tab.type === 'mail' ? tab.id : null;
  const url = messenger.runtime.getURL(`popup.html?win=${winId}${source ? '&tab=' + source : ''}`);
  const panel = panelByWindow.get(winId);
  if (panel) {
    try {
      const existing = await messenger.tabs.get(panel.id);
      if (existing.windowId === winId) {
        const rebind = source && source !== panel.source;
        await messenger.tabs.update(panel.id, rebind ? { active: true, url } : { active: true });
        if (rebind) panel.source = source;
        return;
      }
    } catch { /* stale id — create a new panel below */ }
  }
  const created = await messenger.tabs.create({ url, windowId: winId, active: true });
  panelByWindow.set(winId, { id: created.id, source });
});
messenger.tabs.onRemoved.addListener((tabId) => {
  for (const [win, panel] of panelByWindow) if (panel.id === tabId) panelByWindow.delete(win);
});

// Button in the message display toolbar: summarize the currently displayed message.
messenger.messageDisplayAction.onClicked.addListener(async (tab) => {
  try {
    const message = await messenger.messageDisplay.getDisplayedMessage(tab.id);
    if (message) await openSummaryWindow(message.id);
  } catch (error) {
    console.error('Email Assistant: no displayed message:', error);
  }
});

async function openSummaryWindow(messageId) {
  await messenger.windows.create({
    type: 'popup',
    url: messenger.runtime.getURL(`summary.html?id=${messageId}`),
    width: 440,
    height: 560
  });
}

// --- Batch tagging state machine (driven by the toolbar panel) ---
// idle → analyzing → reviewing → applying → done/cancelled/error
function freshBatch(overrides = {}) {
  return {
    phase: 'idle',
    current: 0, total: 0, ok: 0, fail: 0, moved: 0,
    analysisFailed: 0, imapTagChecks: 0, uncheckedDestinations: 0, unconfirmedRows: [],
    lastSubject: '', lastError: null,
    failDetails: [], skippedNotes: new Set(),
    cancelRequested: false,
    consecutiveFails: 0,
    reviewItems: [], reviewRevision: 0,
    catalog: {},
    ...overrides
  };
}
let batch = freshBatch();
let nextBatchId = 1;
let runningPromise = null; // non-null while analyze/apply workers are alive
let tagsReady = null;      // resolves when initial tag migration finishes

function batchStatus() {
  return {
    phase: batch.phase,
    batchId: batch.batchId,
    batchAction: batch.batchAction,
    // Reviews are shared, but Retry reads the selection of one mail tab.
    source: batch.phase === 'error' ? batch.source : undefined,
    current: batch.current,
    total: batch.total,
    ok: batch.ok,
    fail: batch.fail,
    moved: batch.moved,
    imapTagChecks: batch.imapTagChecks,
    uncheckedDestinations: batch.uncheckedDestinations,
    unconfirmedMoves: batch.unconfirmedRows.length,
    unconfirmedRows: [...batch.unconfirmedRows],
    analysisFailed: batch.analysisFailed,
    lastSubject: batch.lastSubject,
    lastError: batch.lastError,
    failDetails: batch.failDetails.slice(0, 8),
    // Repeated skips must not crowd later warnings out of the panel.
    skippedNotes: [...batch.skippedNotes].slice(0, 8),
    reviewItems: batch.reviewItems,
    reviewRevision: batch.reviewRevision,
    catalog: batch.catalog
  };
}

async function tagCatalog() {
  await getLanguage();
  const { customTags, tagKeys: keyMap } = await messenger.storage.local.get({
    customTags: DEFAULTS.customTags,
    tagKeys: {}
  });
  const catalog = {};
  const failureKey = keyMap[FAILED_TAG.key] || FAILED_TAG.key;
  catalog[failureKey] = {
    name: t('failedTagName'), color: FAILED_TAG.color, moveNone: true, reserved: true
  };
  for (const tag of customTags) {
    if ((keyMap[tag.key] || tag.key) === failureKey) continue;
    const entry = { name: tag.name, color: tag.color };
    const folder = tag.folder || 'auto'; // legacy '' behaves like auto
    if (folder === 'none') {
      entry.moveNone = true;
    } else if (folder === 'auto') {
      entry.folderAuto = true;
      entry.folderLabel = t('folderAutoLabel', { name: tag.name });
    } else {
      entry.folderId = folder;
      try {
        const target = await messenger.folders.get(folder);
        entry.folderLabel = target ? `${target.accountId}${target.path}` : folder;
      } catch {
        entry.folderLabel = folder;
      }
    }
    catalog[keyMap[tag.key] || tag.key] = entry;
  }
  return catalog;
}

async function batchConcurrency() {
  const { concurrency } = await messenger.storage.local.get({ concurrency: DEFAULTS.concurrency });
  return Math.min(8, Math.max(1, Number(concurrency) || 1));
}

async function runAnalysis(messages, notify, batchAction, source) {
  const myBatch = freshBatch({
    phase: 'analyzing',
    batchId: nextBatchId++,
    batchAction, source,
    total: messages.length,
    // Never include the private comparison fields in batchStatus or lastBatch.
    moveIdentities: new Map(),
    reviewItems: messages.map(m => ({ id: m.id, subject: m.subject || '', author: m.author || '', tags: [], failed: null }))
  });
  batch = myBatch;
  myBatch.catalog = await tagCatalog();
  if (notify) notifyBasic(t('notifyStart', { count: messages.length }));
  armAbort();

  const concurrency = await batchConcurrency();
  let next = 0;
  const results = new Array(messages.length).fill(null);
  let stopped = false;
  const worker = async () => {
    while (!myBatch.cancelRequested && myBatch.phase === 'analyzing') {
      const i = next++;
      if (i >= messages.length) break;
      const m = messages[i];
      const item = myBatch.reviewItems[i];
      myBatch.lastSubject = m.subject || '';

      let reason = null;
      try {
        const result = await analyzeMessage({ id: m.id });
        if (result) {
          item.tags = [...result.tagKeys];
          if (batchAction !== 'tag' && result.identity) myBatch.moveIdentities.set(m.id, result.identity);
        } else reason = 'LLM analysis failed';
      } catch (error) {
        reason = String(error.message || error).slice(0, 120);
      }

      if (myBatch.cancelRequested) break; // cancelled requests are not failures
      results[i] = reason ? 'fail' : 'ok';
      myBatch.current += 1;
      if (!reason) {
        myBatch.ok += 1;
      } else {
        item.failed = reason;
        myBatch.fail += 1;
        myBatch.analysisFailed += 1;
        myBatch.failDetails.push({ n: i + 1, subject: m.subject || '', reason });
      }

      // Evaluate consecutive failures in message order, not completion order.
      // Scan the known prefix: a success resets the run, an unknown (pending)
      // slot stops the scan — a later success there could break the run.
      let run = 0;
      for (let j = 0; j < results.length; j++) {
        if (!results[j]) break;
        if (results[j] === 'fail') {
          run += 1;
          if (run >= 3) break;
        } else {
          run = 0;
        }
      }
      myBatch.consecutiveFails = run;
      if (run >= 3) {
        myBatch.phase = 'error';
        myBatch.lastError = reason;
        stopped = true;
        console.error("Email Assistant: Batch aborted after 3 consecutive failures.");
        break;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, messages.length) }, worker));

  if (myBatch.phase === 'analyzing') {
    myBatch.phase = myBatch.cancelRequested ? 'cancelled' : 'reviewing';
    if (myBatch.phase === 'reviewing' && notify) {
      notifyBasic(t('notifyReviewReady', { count: myBatch.ok }));
    }
  }
  console.log(`Email Assistant: Analysis ${myBatch.phase} — ok: ${myBatch.ok}, fail: ${myBatch.fail}${stopped ? ', stopped early' : ''}`);
}

// First tag of the message (in tag-definition order) that has a move target.
function moveTargetFor(item, catalog) {
  for (const key of item.tags || []) {
    const meta = catalog[key];
    if (meta && !meta.moveNone && (meta.folderId || meta.folderAuto)) return meta;
  }
  return null;
}

const IMAP_TIMEOUT = 30000; // a hung IMAP call must not wedge the whole batch
const withTimeout = (p, ms, what) => {
  let interval = null;
  let timer = null;
  const cleanup = () => {
    if (interval) { clearInterval(interval); interval = null; }
    if (timer) { clearTimeout(timer); timer = null; }
  };
  return Promise.race([
    Promise.resolve(p).finally(cleanup),
    new Promise((_, reject) => {
      interval = setInterval(() => {
        if (batch.cancelRequested) { cleanup(); reject(new DOMException(`${what} cancelled`, 'AbortError')); }
      }, 100);
      timer = setTimeout(() => { cleanup(); reject(new DOMException(`${what} timed out (${ms / 1000}s)`, 'TimeoutError')); }, ms);
    })
  ]);
};
// Cancelling during a delay takes effect immediately, not after the wait.
const sleepOrCancel = async (ms) => {
  let waited = 0;
  while (waited < ms && !batch.cancelRequested) {
    await new Promise(resolve => setTimeout(resolve, 100));
    waited += 100;
  }
};

// Per apply run: cache auto-created tag folders so each tag+account creates once.
const autoFolderCache = new Map();

async function autoFolderIdFor(item, meta) {
  // Time out individual reads, so a late response cannot resume this
  // function and create a folder after its caller has stopped waiting.
  const details = await withTimeout(messenger.messages.get(item.id), IMAP_TIMEOUT, 'Folder source');
  checkCancel();
  const accountId = details.accountId || (details.folder && details.folder.accountId);
  if (!accountId) throw new Error('Message has no account');
  const cacheKey = `${accountId}/${meta.name}`;
  if (autoFolderCache.has(cacheKey)) return autoFolderCache.get(cacheKey);

  const account = await withTimeout(messenger.accounts.get(accountId), IMAP_TIMEOUT, 'Folder account');
  checkCancel();
  const root = account && account.rootFolder;
  if (!root) throw new Error(`No root folder for account ${accountId}`);

  const subFolders = await withTimeout(messenger.folders.getSubFolders(root.id), IMAP_TIMEOUT, 'Folder list');
  checkCancel();
  const existing = subFolders.find(f => f.name === meta.name);
  if (existing) {
    autoFolderCache.set(cacheKey, existing.id);
    return existing.id;
  }

  if (!messenger.folders || typeof messenger.folders.create !== 'function') {
    throw new Error('Folder creation unavailable (accountsFolders permission missing)');
  }
  await requireSourceDeletion(details.folder?.id);
  checkCancel();
  const created = await withTimeout(messenger.folders.create(root, meta.name), IMAP_TIMEOUT, 'Folder create');
  console.log(`Email Assistant: Created folder ${accountId}/${meta.name}`);
  autoFolderCache.set(cacheKey, created.id);
  return created.id;
}

// Thunderbird only renders tags whose key exists in its tag registry.
async function ensureTagDefinitions(keys, catalog) {
  const all = await messenger.messages.tags.list();
  const known = new Set(all.map(x => x.key));
  for (const key of keys) {
    if (batch.cancelRequested) return;
    if (known.has(key)) continue;
    const meta = catalog[key];
    try {
      await messenger.messages.tags.create(key, (meta && meta.name) || key, (meta && meta.color) || '#4f46e5');
      known.add(key);
      console.log(`Email Assistant: Recreated missing tag definition: ${key}`);
    } catch (error) {
      console.error(`Email Assistant: Could not recreate tag definition ${key}:`, error);
    }
  }
}

// A reset from any settings tab and an applying batch must not overwrite
// each other's account history. Keep all writers on the background page.
let historyWrites = Promise.resolve();
function updateTagHistory(change) {
  const write = historyWrites.then(change);
  historyWrites = write.catch(() => {});
  return write;
}

function resetTagHistory() {
  return updateTagHistory(async () => {
    await messenger.storage.local.set({ noTagAccounts: [], noTagFailures: {} });
    if (batch.phase === 'applying') batch.ignoreTagFailures = true;
    return true;
  });
}

async function recordTagFailures(current, failures) {
  if (!failures.length) return;
  await updateTagHistory(async () => {
    if (current.cancelRequested || current.ignoreTagFailures) return;
    const { noTagAccounts, noTagFailures } = await messenger.storage.local.get({
      noTagAccounts: [], noTagFailures: {}
    });
    if (current.cancelRequested) return;
    const skipped = new Set(noTagAccounts);
    const counts = { ...noTagFailures };
    for (const account of failures) {
      counts[account] = (Number(counts[account]) || 0) + 1;
      if (counts[account] >= 3) skipped.add(account);
    }
    await messenger.storage.local.set({ noTagAccounts: [...skipped], noTagFailures: counts });
    if (skipped.size > noTagAccounts.length) current.skippedNotes.add(t('tagUnsupportedNote'));
  });
}

const messageAccount = message => message.accountId || message.folder?.accountId;

// Only a complete, repeated readback of a valid tag definition is evidence
// for the account counter. An API error or an unreadable tag list is not.
class TagMismatch extends Error {
  constructor(accountId) {
    super(t('tagVerificationFailed'));
    this.accountId = accountId;
  }
}

async function tagDefinitionsMatch(keys, catalog) {
  const defs = await messenger.messages.tags.list();
  checkCancel();
  return keys.every(key => defs.some(def => def.key === key && def.tag === catalog[key].name));
}

// messages.update() can settle before an IMAP server processes the STORE.
// Count a mismatch only for a newly requested key that is still missing on
// the same message, in the same account and folder, with a valid definition.
async function writeAndVerifyTags(message, item, catalog, destination = false) {
  const { id, tags, folder, headerMessageId } = message;
  const accountId = messageAccount(message);
  if (!Array.isArray(tags) || message.external || (!destination && id !== item.id)) {
    throw new Error(t('tagReadFailed'));
  }
  const added = item.tags.filter(key => !tags.includes(key));
  const timeout = destination ? 10000 : IMAP_TIMEOUT;
  if (added.length) {
    await withTimeout(messenger.messages.update(id, { tags: [...tags, ...added] }), timeout, 'Tag write');
  }
  let missing;
  for (let attempt = 0; attempt < 5; attempt++) {
    await sleepOrCancel(attempt ? 1000 : 500);
    checkCancel();
    const after = await withTimeout(messenger.messages.get(id), timeout, 'Verify tags');
    checkCancel();
    if (!Array.isArray(after?.tags) || after.external || after.id !== id ||
        messageAccount(after) !== accountId || after.folder?.id !== folder?.id ||
        (headerMessageId && after.headerMessageId !== headerMessageId) ||
        (destination && !isMovedCopy(after, id, folder.id, item.hmid, item.sourceFields))) {
      throw new Error(t('tagReadFailed'));
    }
    if (destination) rememberDestinationTags(item, after.tags);
    missing = item.tags.filter(key => !after.tags.includes(key));
    if (!missing.length) break;
  }
  if (!await tagDefinitionsMatch(item.tags, catalog)) throw new Error(t('tagDefinitionMissing'));
  if (missing.some(key => added.includes(key) && !(destination && item.seenDestinationTags?.has(key)))) {
    throw new TagMismatch(accountId);
  }
  if (missing.length) throw new Error(t('tagReadFailed'));
}

// An addition event alone can be optimistic. An explicit removal on this
// copy before the first readback means the tag was not continuously absent.
// Report any missing result, but don't charge that edit to the IMAP account.
async function repairDestinationTags(target, item, catalog) {
  const updates = messenger.messages.onUpdated;
  const noteRemoval = (message, changes, previous) => {
    if (!Array.isArray(changes?.tags) || !Array.isArray(previous?.tags) ||
        !isMovedCopy(message, target.id, target.folder.id, item.hmid, item.sourceFields)) return;
    rememberDestinationTags(item, previous.tags.filter(key => !changes.tags.includes(key)));
  };
  updates?.addListener(noteRemoval);
  try {
    await writeAndVerifyTags(target, item, catalog, true);
  } finally {
    updates?.removeListener(noteRemoval);
  }
}

// Even "move only" can leave multiple copies if Thunderbird had to repeat
// a COPY. A failed lookup after a successful send must never trigger a retry.
async function locateDestination(item, destId, expectedId) {
  if (batch.cancelRequested || !item.hmid) return;
  let result;
  try {
    // Only the initial lookup may wait for indexing. After a candidate has
    // been seen, an empty page cannot authorize switching to a later arrival.
    const waitForIndex = expectedId == null ? async delay => {
      await sleepOrCancel(delay);
      return !batch.cancelRequested;
    } : undefined;
    result = await inspectDestination(messenger.messages, destId, item.hmid, withTimeout, waitForIndex, item.sourceFields);
  } catch {
    if (!batch.cancelRequested) console.warn('Email Assistant: destination lookup skipped');
    return;
  }
  if (result.multiple && !item.localMove) throw new MoveNeedsCheck('moveMultipleCopies');
  const { match } = result;
  if (!match || match.id === item.id || (expectedId != null && match.id !== expectedId)) return;
  rememberDestinationTags(item, match.tags);
  return match;
}

// Reading actual headers can take long enough for the folder index to
// change. A get(id) alone cannot reveal a second copy with the same ID.
async function verifyDestination(item, destId, confirmed, checkTags) {
  const moved = confirmed || await locateDestination(item, destId);
  if (!moved || batch.cancelRequested) return;
  const needsRepair = checkTags && (!Array.isArray(moved.tags) || item.tags.some(key => !moved.tags.includes(key)));
  if (!confirmed && !needsRepair) return { message: moved };
  try {
    // Confirmation after a lost reply already read the actual headers.
    if (!confirmed && !await matchesReviewedHeaders(messenger.messages, item, moved.id, withTimeout)) return;
    if (batch.cancelRequested) return;
    const defined = !needsRepair || await tagDefinitionsMatch(item.tags, batch.catalog);
    const current = await locateDestination(item, destId, moved.id);
    if (!current || batch.cancelRequested) return;
    if (!checkTags) return { message: current };

    // Merge only into the latest tags. If a previously present suggestion
    // disappeared during verification, a user may have removed it deliberately.
    const fresh = await withTimeout(messenger.messages.get(moved.id), 10000, 'Relocate read');
    if (batch.cancelRequested || !isMovedCopy(fresh, moved.id, destId, item.hmid, item.sourceFields)) return;
    const removed = item.tags.some(key => item.seenDestinationTags?.has(key) && !fresh.tags.includes(key));
    return { message: fresh, defined, removed };
  } catch (error) {
    if (error instanceof MoveNeedsCheck) throw error;
    if (batch.cancelRequested) return;
    console.warn('Email Assistant: post-move verification skipped');
  }
}

const CANCELLED = Symbol('cancelled');
const checkCancel = () => { if (batch.cancelRequested) throw CANCELLED; };

// Deterministic skips and completed moves bypass retries and failure labels.
class ActionBlocked extends Error {}

// Resolve the actual folder just before applying. A display label from a
// review, or the textual format of a folder ID, is not an account lookup.
async function folderAccount(id) {
  let folder;
  if (id) {
    try {
      folder = await withTimeout(messenger.folders.get(id, false), IMAP_TIMEOUT, 'Move folder');
    } catch { /* handled below */ }
    checkCancel();
  }
  if (!folder?.accountId || (folder.id && folder.id !== id)) throw new ActionBlocked(t('moveAccountUnknown'));
  return folder.accountId;
}

async function requireSourceDeletion(folderId) {
  if (!folderId) throw new ActionBlocked(t('moveRightsUnknown'));
  let caps;
  try {
    caps = await withTimeout(messenger.folders.getFolderCapabilities(folderId), IMAP_TIMEOUT, 'Source folder permissions');
  } catch {
    checkCancel();
    throw new ActionBlocked(t('moveRightsUnknown'));
  }
  checkCancel();
  if (typeof caps?.canDeleteMessages !== 'boolean') throw new ActionBlocked(t('moveRightsUnknown'));
  if (!caps.canDeleteMessages) throw new ActionBlocked(t('moveDeleteDenied'));
}

async function applyReview(items) {
  // Reserve this review before the first await. Other windows can change the
  // default action, but only the action shown in this review may run.
  const moveIdentities = batch.moveIdentities;
  const myBatch = freshBatch({
    phase: 'applying',
    batchId: batch.batchId, batchAction: batch.batchAction, source: batch.source,
    // Failed analyses have already finished. Carry them into the full batch
    // totals once, including the notification and persisted diagnostics.
    total: batch.total, current: batch.fail, fail: batch.fail,
    analysisFailed: batch.fail,
    failDetails: [...batch.failDetails],
    reviewItems: batch.reviewItems,
    reviewRevision: batch.reviewRevision,
    catalog: batch.catalog
  });
  batch = myBatch;
  const { batchAction } = myBatch;
  const { maxAttempts, noTagAccounts, tagKeys: failKeyMap } = await messenger.storage.local.get({
    maxAttempts: DEFAULTS.maxAttempts, noTagAccounts: [], tagKeys: {}
  });
  const doTag = batchAction !== 'move';
  const doMove = batchAction !== 'tag';
  const builtinNoTag = new Map();
  const imapAccounts = new Set();
  const localAccounts = new Set();
  try {
    for (const account of await messenger.accounts.list(false)) {
      if (account.type === 'imap') imapAccounts.add(account.id);
      if (account.type === 'none' || account.type === 'pop3') localAccounts.add(account.id);
      const reason = accountSkipReason(account);
      if (reason) builtinNoTag.set(account.id, reason);
    }
  } catch { /* detection is best-effort */ }
  const skipReason = account => builtinNoTag.get(account) || (noTagAccounts.includes(account) && 'tagUnsupportedNote');
  const failTag = failKeyMap[FAILED_TAG.key] || FAILED_TAG.key;
  const MAX_ATTEMPTS = Math.min(10, Math.max(1, Number(maxAttempts) || DEFAULTS.maxAttempts));

  autoFolderCache.clear();
  if (doTag && !myBatch.cancelRequested) await ensureTagDefinitions([...new Set(items.flatMap(i => i.tags || []))], myBatch.catalog);

  const sleep = sleepOrCancel;
  const IMAP_DELAY = 500; // breathing room around IMAP operations
  const moveOwners = new Map();
  let alreadyInTarget = 0;
  if (doMove) {
    for (const item of items) {
      const target = moveTargetFor(item, myBatch.catalog);
      if (!target) continue;
      item.identity = moveIdentities.get(item.id);
      registerMove(moveOwners, item, item.identity?.id, target.folderId);
    }
  }

  const tagFailures = [];
  const countMismatch = error => {
    if (error instanceof TagMismatch && imapAccounts.has(error.accountId)) tagFailures.push(error.accountId);
  };

  const checkDestinationTags = async (item, { message: target, defined, removed }) => {
    if (myBatch.cancelRequested || removed) return false;
    if (defined === false) throw new ActionBlocked(t('movedTagFailed'));
    const account = messageAccount(target);
    if (item.tags.some(key => !target.tags.includes(key))) {
      if (skipReason(account)) throw new ActionBlocked(t('movedTagFailed'));
      try {
        await repairDestinationTags(target, item, myBatch.catalog);
      } catch (error) {
        // MOVE already succeeded. Neither retry it nor touch the old ID.
        if (myBatch.cancelRequested) return false;
        countMismatch(error);
        throw new ActionBlocked(t('movedTagFailed'));
      }
    }
    if (imapAccounts.has(account)) item.imapChecked = true;
    return true;
  };

  const applyMove = async (item, destId) => {
    await sleep(IMAP_DELAY);
    checkCancel();
    if (pendingMoveDestination(item) == null) {
      const src = await withTimeout(messenger.messages.get(item.id), IMAP_TIMEOUT, 'Pre-move read');
      checkCancel();
      if (src.folder?.id === destId) {
        alreadyInTarget++;
        return;
      }
      if (!src.folder?.id) throw new ActionBlocked(t('moveRightsUnknown'));
      if (src.accountId && src.folder.accountId && src.accountId !== src.folder.accountId) {
        throw new ActionBlocked(t('moveAccountUnknown'));
      }
      const source = messageAccount(src) || await folderAccount(src.folder.id);
      const target = await folderAccount(destId);
      // Unknown account types get the same protection as IMAP. Local mail
      // stores can still use the normal completion path after a successful upload.
      const localSource = localAccounts.has(source);
      item.localMove = localSource && localAccounts.has(target);
      item.transfer = source !== target && !item.localMove
        ? { checkSource: !localSource } : null;
      await prepareMove(messenger.messages, item, src, destId, moveOwners, withTimeout);
      checkCancel();
    }
    const confirmed = await moveWithConfirmation(
      messenger.messages, item, destId, withTimeout, IMAP_TIMEOUT, checkCancel, requireSourceDeletion
    );
    const checkTags = doTag && item.tagApplied;
    const inspect = checkTags || !item.localMove;
    const destination = inspect ? await verifyDestination(item, destId, confirmed, checkTags) : null;
    // With no successful reply, losing the candidate also loses the only
    // evidence of delivery. Do not retry or mark the original as failed.
    if (confirmed && inspect && !destination) throw new MoveNeedsCheck('moveUnconfirmed');
    myBatch.moved += 1;
    const checked = destination && (!checkTags || await checkDestinationTags(item, destination));
    if (inspect && !checked) {
      // A read of the original says nothing about copies in the destination.
      item.imapChecked = false;
      myBatch.uncheckedDestinations++;
    }
    await sleep(IMAP_DELAY);
  };

  const applyOne = async (item) => {
    // The source ID may already be gone. Confirm an outstanding MOVE before
    // tag checks or automatic folder resolution attempt to read that ID again.
    const pendingDest = pendingMoveDestination(item);
    if (pendingDest != null) return applyMove(item, pendingDest);

    if (doTag && !item.tagApplied) {
      // Read after the delay so edits made while waiting survive the merge.
      await sleep(IMAP_DELAY);
      checkCancel();
      const defined = await tagDefinitionsMatch(item.tags, myBatch.catalog);
      const details = await withTimeout(messenger.messages.get(item.id), IMAP_TIMEOUT, "Tag read");
      checkCancel();
      const account = messageAccount(details);
      const skip = skipReason(account);
      if (skip) {
        const reason = t(skip);
        if (!doMove) throw new ActionBlocked(reason);
        if (!moveTargetFor(item, myBatch.catalog)) {
          throw new ActionBlocked(t('noFallbackFolder', { reason }));
        }
        myBatch.skippedNotes.add(reason);
        myBatch.lastSubject = t('tagSkippedLine', { subject: item.subject || '' });
      } else {
        if (!defined) throw new ActionBlocked(t('tagDefinitionMissing'));
        await writeAndVerifyTags(details, item, myBatch.catalog);
        item.tagApplied = true; // retries must not tag again — the move loop owns them now
        item.imapChecked = imapAccounts.has(account);
        await sleep(IMAP_DELAY);
        checkCancel();
      }
    }
    if (doMove) {
      const target = moveTargetFor(item, myBatch.catalog);
      if (target) {
        const destId = target.folderAuto ? await autoFolderIdFor(item, target) : target.folderId;
        await applyMove(item, destId);
      } else if (!doTag) {
        throw new Error(t('noMoveTarget'));
      }
    }
  };

  const applyAndCount = async item => {
    try {
      await applyOne(item);
      myBatch.ok += 1;
      if (item.imapChecked) myBatch.imapTagChecks++;
    } catch (error) {
      let reason;
      if (error instanceof MoveNeedsCheck) {
        // Keep ok + fail equal to the reviewed total. The panel separates
        // these unresolved rows from definite failures within that total.
        myBatch.unconfirmedRows.push(item.idx);
        reason = t(error.reasonKey);
      } else if (error instanceof ActionBlocked) reason = error.message;
      else throw error;
      myBatch.fail += 1;
      myBatch.failDetails.push({ n: item.idx, subject: item.subject || '', reason });
    }
  };

  let failed = [];
  items.forEach((item, idx) => { item.idx = Number.isFinite(Number(item.n)) && Number(item.n) > 0 ? Number(item.n) : idx + 1; });
  let cancelled = false;
  const markUnattempted = (fromIndex) => {
    for (const item of items.slice(fromIndex)) {
      failed.push({ item });
    }
  };
  for (let k = 0; k < items.length; k++) {
    const item = items[k];
    if (myBatch.cancelRequested) {
      cancelled = true;
      markUnattempted(k);
      break;
    }
    myBatch.current += 1;
    myBatch.lastSubject = item.subject || '';
    // A reviewed row with no tags has no action in any mode. Keep its
    // original index and count, without retrying or writing a failure tag.
    if (!item.tags.length) {
      myBatch.fail += 1;
      myBatch.failDetails.push({ n: item.idx, subject: myBatch.lastSubject,
        reason: t(doMove ? 'noReviewedMoveTags' : 'noReviewedTags') });
      continue;
    }
    try {
      await applyAndCount(item);
    } catch (error) {
      if (error === CANCELLED) {
        cancelled = true;
        markUnattempted(k); // this message and the rest were not completed
        break;
      }
      console.error("Email Assistant: Apply error for message ID:", item.id, error);
      failed.push({ item, error });
    }
  }

  // Retries: up to MAX_ATTEMPTS tries per message in total.
  for (let attempt = 2; attempt <= MAX_ATTEMPTS && failed.length && !myBatch.cancelRequested; attempt++) {
    myBatch.lastSubject = t('retryingLabel', { attempt, total: failed.length });
    const still = [];
    for (let k = 0; k < failed.length; k++) {
      const entry = failed[k];
      if (myBatch.cancelRequested) {
        cancelled = true;
        // Entries not retried yet in this round are still failures.
        still.push(...failed.slice(k));
        break;
      }
      myBatch.lastSubject = entry.item.subject || '';
      try {
        await applyAndCount(entry.item);
      } catch (error) {
        if (error === CANCELLED) {
          cancelled = true;
          still.push(...failed.slice(k)); // this entry and the rest were not completed
          break;
        }
        console.error(`Email Assistant: Apply attempt ${attempt} failed for message ID:`, entry.item.id, error);
        still.push({ item: entry.item, error });
      }
    }
    // Commit this round's outcome even when cancelled: entries that succeeded
    // earlier in this round must be removed from `failed`, or they would be
    // counted twice; entries not reached must stay, or ok+fail < total.
    failed = still;
    if (cancelled) break;
  }

  // Count remaining failures, including messages left in the retry queue
  // when the user cancelled. Empty rows were already counted above.
  for (const { item, error } of failed) {
    myBatch.fail += 1;
    if (moveIsUnconfirmed(item)) {
      myBatch.unconfirmedRows.push(item.idx);
      myBatch.failDetails.push({ n: item.idx, subject: item.subject || '', reason: t('moveUnconfirmed') });
      continue;
    }
    const reason = error ? String(error.message || error).slice(0, 120) : 'cancelled before processing';
    myBatch.failDetails.push({ n: item.idx, subject: item.subject || '',
      reason: cancelled && !/cancelled/i.test(reason) ? `${reason} (cancelled)` : reason });
    countMismatch(error);
    // Never overwrite unreadable tags or retry a failed tag write with a
    // different label.
    if (doTag && !item.tagApplied) continue;
    try {
      await sleep(IMAP_DELAY);
      checkCancel();
      const details = await withTimeout(messenger.messages.get(item.id), IMAP_TIMEOUT, "Fail-tag read");
      checkCancel();
      if (!Array.isArray(details.tags) || skipReason(messageAccount(details))) continue;
      const merged = new Set([...details.tags, failTag]);
      await withTimeout(messenger.messages.update(item.id, { tags: Array.from(merged) }), IMAP_TIMEOUT, "Tag write");
    } catch (error) {
      if (error !== CANCELLED) console.error("Email Assistant: Could not apply failure tag to message ID:", item.id, error);
    }
  }
  try {
    await recordTagFailures(myBatch, tagFailures);
  } catch {
    myBatch.skippedNotes.add(t('tagHistoryFailed'));
  }

  if (alreadyInTarget) myBatch.skippedNotes.add(t('alreadyInTarget', { count: alreadyInTarget }));
  myBatch.phase = myBatch.cancelRequested ? 'cancelled' : 'done';
  // Row numbers help match an open review. Persist only the new count.
  myBatch.unconfirmedRows.sort((a, b) => a - b);
  const { unconfirmedRows, ...lastBatch } = batchStatus();
  try {
    await messenger.storage.local.set({ lastBatch });
  } catch { /* diagnostic only */ }
  const fail = myBatch.fail - unconfirmedRows.length;
  console.log(`Email Assistant: Apply ${myBatch.phase} — ok: ${myBatch.ok}, fail: ${fail}, moved: ${myBatch.moved}, unconfirmed: ${unconfirmedRows.length}`);
  const notice = myBatch.phase === 'done'
    ? t('notifyApplied', { ok: myBatch.ok, fail, moved: myBatch.moved })
    : t('notifyCancelled', { ok: myBatch.ok, fail });
  notifyBasic([notice, batchCheckNote(lastBatch)].filter(Boolean).join(' '));
  return { ...lastBatch, unconfirmedRows };
}

async function startBatchWith(messages, notify, { batchAction, windowId, tabId = null, retryBatchId }) {
  if (tagsReady) await tagsReady;
  if (retryBatchId !== undefined) {
    if (batch.phase !== 'error' || batch.batchId !== retryBatchId ||
        batch.source?.windowId !== windowId || batch.source?.tabId !== tabId) return batchStatus();
    batchAction = batch.batchAction;
  } else if (batchAction === undefined) {
    ({ batchAction } = await messenger.storage.local.get({ batchAction: DEFAULTS.batchAction }));
  }
  if (!['tag', 'move', 'tag_move'].includes(batchAction)) batchAction = DEFAULTS.batchAction;
  if (['analyzing', 'reviewing', 'applying'].includes(batch.phase) || runningPromise) {
    return { alreadyRunning: true, ...batchStatus() };
  }
  if (!messages.length) {
    return { selectionEmpty: true, ...batchStatus() };
  }
  const promise = runAnalysis(messages, notify, batchAction, { windowId, tabId })
    .catch(err => {
      console.error("Email Assistant: Analysis crashed:", err);
      batch.phase = 'error';
      batch.lastError = String(err.message || err);
    })
    .finally(() => { runningPromise = null; });
  runningPromise = promise;
  return batchStatus();
}

// Two windows may show different edits to the same batch. An unversioned
// request is valid only while the original suggestions are still current.
function currentReview(msg) {
  return batch.phase === 'reviewing' && msg.batchId === batch.batchId &&
    (msg.reviewRevision ?? 0) === batch.reviewRevision;
}

function reviewConflict() {
  return Promise.resolve({ ...batchStatus(), reviewConflict: true });
}

function reviewedItems(msg) {
  if (!currentReview(msg) || runningPromise) return null;
  const rows = batch.reviewItems.map((item, i) => ({ ...item, n: i + 1 })).filter(item => !item.failed);
  if (!Array.isArray(msg.items) || !rows.length || msg.items.length !== rows.length) return null;
  const seen = new Set();
  for (const [i, row] of rows.entries()) {
    const item = msg.items[i];
    if (item?.id !== row.id || seen.has(row.id) || !Array.isArray(item.tags) ||
        new Set(item.tags).size !== item.tags.length ||
        item.tags.some(key => typeof key !== 'string' || !Object.hasOwn(batch.catalog, key) ||
          batch.catalog[key].reserved)) return null;
    seen.add(row.id);
    row.tags = [...item.tags];
  }
  return rows;
}

function guardApply(promise) {
  // Same top-level convergence for apply as for analysis: a pre-flight
  // exception must never leave the state machine stuck in 'applying'.
  runningPromise = promise
    .catch(err => {
      console.error("Email Assistant: Apply crashed:", err);
      batch.phase = 'error';
      batch.lastError = String(err.message || err);
      return batchStatus();
    })
    .finally(() => { runningPromise = null; });
  return runningPromise;
}

messenger.runtime.onMessage.addListener((msg) => {
  switch (msg && msg.type) {
    case 'ea.batch.start':
      return scanSelection(msg.windowId, msg.tabId).then(messages => startBatchWith(messages, false, msg));
    case 'ea.batch.startWith':
      return startBatchWith(msg.messages || [], false, msg);
    case 'ea.batch.apply': {
      const items = reviewedItems(msg);
      if (!items) return reviewConflict();
      return guardApply(applyReview(items));
    }
    case 'ea.batch.review': {
      const items = reviewedItems(msg);
      if (!items) return reviewConflict();
      // Keep failed analyses in their original positions, outside the edit.
      for (const item of items) batch.reviewItems[item.n - 1].tags = item.tags;
      batch.reviewRevision++;
      return Promise.resolve(batchStatus());
    }
    case 'ea.batch.status':
      return Promise.resolve(batchStatus());
    case 'ea.batch.cancel':
      if (msg.batchId !== batch.batchId) return Promise.resolve(batchStatus());
      if (['analyzing', 'applying'].includes(batch.phase)) {
        batch.cancelRequested = true;
        triggerAbort();
      } else if (batch.phase === 'reviewing') {
        if (!currentReview(msg)) return reviewConflict();
        batch = freshBatch();
      }
      return Promise.resolve(batchStatus());
    case 'ea.batch.reset':
      // A stopped worker may be reset, but a stale panel must never reset a newer review.
      if ((batch.phase === 'reviewing' || msg.reviewRevision !== undefined) && !currentReview(msg)) return reviewConflict();
      if (!runningPromise && msg.batchId === batch.batchId) batch = freshBatch();
      return Promise.resolve(batchStatus());
    case 'ea.tags.ensure':
      return (tagsReady || Promise.resolve()).then(() => ensureTagsExist());
    case 'ea.tags.resetDegrade':
      return resetTagHistory();
    default:
      return undefined;
  }
});

// --- Initialize ---
// No prompts at startup. All outbound paths require a specific grant even
// while this migration is pending or if Thunderbird cannot remove an origin.
retireLegacyHosts();

// Wait for migration before batches can start; tagKeys must be ready.
tagsReady = ensureTagsExist().catch(err => console.error('Email Assistant: tag init failed:', err));

// A manual review takes precedence over background rules for the same message.
messenger.messages.onNewMailReceived?.addListener(incomingHandler(tagsReady, id =>
  ['analyzing', 'reviewing', 'applying'].includes(batch.phase) && batch.reviewItems.some(item => item.id === id)));

// Show the welcome notes on first use and the release notes after upgrades.
initVersionTracking()
  .then(upgrade => {
    if (!upgrade) return;
    return messenger.windows.create({
      type: 'popup',
      url: messenger.runtime.getURL('changelog.html'),
      width: 460,
      height: 540
    });
  })
  .catch(err => console.error('Email Assistant: version tracking failed:', err));

const pendingMoves = new WeakMap();

export function pendingMoveDestination(item) {
  return pendingMoves.get(item)?.destId;
}

// Keep only the fields needed during this review. IMAP can temporarily reuse
// the original's cached subject for a different message with the same ID.
export function moveIdentity(headers) {
  const ids = headers?.['message-id'];
  if (!Array.isArray(ids) || ids.length !== 1 || typeof ids[0] !== 'string') return null;
  const id = ids[0].trim().replace(/^<|>$/g, '');
  if (!id) return null;
  const fields = ['subject', 'from', 'date', 'to', 'cc'].map(name => headers[name]);
  return { id, fields: JSON.stringify(fields) };
}

const headerId = message => message?.headerMessageId || moveIdentity(message?.headers)?.id;

// Only for an uncertain MOVE or a missing tag. Even getHeaders can fetch the
// message from IMAP. Older hosts expose the same decoded fields via getFull.
export async function matchesReviewedHeaders(messages, item, id, withTimeout) {
  if (!item.identity || item.identity.id !== item.hmid) return false;
  const headers = typeof messages.getHeaders === 'function'
    ? await withTimeout(messages.getHeaders(id), 10000, 'Relocate headers')
    : (await withTimeout(messages.getFull(id), 10000, 'Relocate headers')).headers;
  const candidate = moveIdentity(headers);
  return candidate?.id === item.hmid && candidate.fields === item.identity.fields;
}

// A different message with the same Message-ID can arrive between the two
// folder queries. Compare the fields available before MOVE, without reading
// either body. A missing field cannot corroborate a value we saw earlier.
function identifyingFields(message) {
  return {
    subject: message.subject,
    author: message.author,
    date: message.date?.valueOf(),
    size: message.size
  };
}

function matchesSource(candidate, original) {
  if (!original) return true;
  const fields = identifyingFields(candidate);
  return Object.entries(original).every(([key, value]) => value == null || fields[key] === value);
}

// An empty page only describes the current index. A cursor or multiple matches
// must never be treated as a single copy, even if a later lookup returns one.
async function copies(messages, folderId, hmid, withTimeout, what, timeout = 10000) {
  if (!hmid || !folderId) return null;
  const page = await withTimeout(messages.query({ folderId, headerMessageId: hmid }), timeout, what);
  if (!Array.isArray(page?.messages)) return null;
  // Two visible matches are enough to rule out uniqueness even on page one.
  return !page.id || page.messages.length > 1 ? page.messages : null;
}

function uniqueCopy(rows, destId, hmid, sourceFields) {
  if (rows?.length !== 1) return null;
  const [match] = rows;
  if (!Number.isInteger(match?.id) || match.id <= 0 || match.external) return null;
  if (match.folder?.id !== destId || headerId(match) !== hmid || !matchesSource(match, sourceFields)) return null;
  return match;
}

export async function inspectDestination(messages, destId, hmid, withTimeout, waitForIndex, sourceFields) {
  const deadline = Date.now() + 10000;
  let rows = await copies(messages, destId, hmid, withTimeout, 'Relocate query');
  // Thunderbird can resolve MOVE before it indexes the destination headers.
  // Only a complete empty page can be retried. Never narrow ambiguous results
  // to a single survivor, even when a later query might return just one row.
  if (waitForIndex) {
    for (const delay of [200, 400, 800]) {
      if (rows?.length !== 0 || Date.now() + delay >= deadline || !await waitForIndex(delay)) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      rows = await copies(messages, destId, hmid, withTimeout, 'Relocate query', remaining);
    }
  }
  // A successful move can include a client retry of UID COPY. Distinguish
  // newly visible duplicates from a destination that has not synced yet.
  return { match: uniqueCopy(rows, destId, hmid, sourceFields), multiple: rows?.length > 1 };
}

// Record the reviewed targets up front, then refine automatic destinations
// with the actual folder ID once the source account is known.
export function registerMove(owners, item, hmid, destId) {
  if (!hmid) return;
  if (!owners.has(hmid)) owners.set(hmid, new Map());
  owners.get(hmid).set(item, destId);
}

export async function prepareMove(messages, item, source, destId, owners, withTimeout) {
  const hmid = headerId(source);
  item.sourceFolderId = source.folder?.id;
  item.sourceFields = identifyingFields(source);
  item.hmid = null;
  // A local index cannot establish that a different IMAP account removed
  // the source. Do not use a destination lookup to infer this or repair tags.
  if (!hmid || item.transfer?.checkSource) return;
  registerMove(owners, item, hmid, destId);
  let ambiguous = false;
  for (const [other, target] of owners.get(hmid)) {
    if (other !== item && (target == null || target === destId)) {
      other.hmid = null;
      ambiguous = true;
    }
  }
  if (ambiguous || item.identity?.id !== hmid) return;
  const before = await copies(messages, destId, hmid, withTimeout, 'Pre-move query');
  if (before?.length === 0) item.hmid = hmid;
}

// The message may have moved again since the query. Check its current folder
// and header immediately before merging tags into it.
export function isMovedCopy(fresh, id, destId, hmid, sourceFields) {
  return fresh?.id === id && !fresh.external && fresh.folder?.id === destId &&
    headerId(fresh) === hmid && Array.isArray(fresh.tags) && matchesSource(fresh, sourceFields);
}

// A failed header read can take us through another confirmation attempt.
// Remember only reviewed keys observed on this candidate, never a stale
// set of manual tags to write back.
export function rememberDestinationTags(item, tags) {
  if (!item.tagApplied || !Array.isArray(tags)) return;
  item.seenDestinationTags ??= new Set();
  for (const key of item.tags) {
    if (tags.includes(key)) item.seenDestinationTags.add(key);
  }
}

const missingMessage = /^(?:message(?: \d+)? (?:not found|does not exist)|nonexistent message|unable to find (?:the )?message)\b/i;
const timeoutText = /\b(?:time(?:d\s+out|[- ]?out)|ETIMEDOUT|NS_ERROR_NET_TIMEOUT)\b/i;
const unconfirmed = () => new Error('Move could not be confirmed in destination');

export function moveIsUnconfirmed(item) {
  const pending = pendingMoves.get(item);
  return !!pending && !pending.verifiedRejection;
}

// An already submitted move that requires manual review. Preflight failures
// and pending operations that can still be confirmed take different paths.
export class MoveNeedsCheck extends Error {
  constructor(reasonKey) {
    super('Move could not be confirmed');
    this.reasonKey = reasonKey;
  }
}

// Return the confirmed copy, or null only when a rejected command is safe to
// retry. A missing message ID alone does not prove the source folder is empty.
async function checkMove(messages, item, pending, withTimeout, timeout, checkCancel) {
  const { destId } = pending;
  pending.verifiedRejection = false;
  if (!item.hmid || pending.ambiguous) throw unconfirmed();
  checkCancel();
  let source, missing = false;
  try {
    source = await withTimeout(messages.get(item.id), timeout, 'Source check');
  } catch (error) {
    if (!missingMessage.test(String(error.message || error))) throw error;
    missing = true;
    pending.mayRetry = false;
  }
  if (!missing && (source?.id !== item.id || source.external ||
      (item.sourceFolderId && source.folder?.id !== item.sourceFolderId) ||
      headerId(source) !== item.hmid || !matchesSource(source, item.sourceFields))) {
    pending.ambiguous = true;
    throw unconfirmed();
  }
  if (missing && item.sourceFolderId) {
    checkCancel();
    const remaining = await copies(messages, item.sourceFolderId, item.hmid, withTimeout, 'Source query');
    if (remaining?.length !== 0) {
      if (!remaining || remaining.some(row => row?.id !== item.id)) pending.ambiguous = true;
      throw unconfirmed();
    }
  }
  checkCancel();
  const rows = await copies(messages, destId, item.hmid, withTimeout, 'Relocate query');
  const match = uniqueCopy(rows, destId, item.hmid, item.sourceFields);
  if (rows?.length !== 0) {
    pending.mayRetry = false;
    if (!match || match.id === item.id || (pending.candidateId && pending.candidateId !== match.id)) {
      pending.ambiguous = true;
      if (rows?.length > 1 && !item.localMove) throw new MoveNeedsCheck('moveMultipleCopies');
      throw unconfirmed();
    }
    pending.candidateId = match.id;
    rememberDestinationTags(item, match.tags);
  }
  if (!missing) {
    if (!pending.mayRetry) throw pending.error;
    pending.verifiedRejection = true;
    return null;
  }
  if (!match) throw unconfirmed();
  checkCancel();
  if (!await matchesReviewedHeaders(messages, item, match.id, withTimeout)) {
    pending.ambiguous = true;
    throw unconfirmed();
  }
  pendingMoves.delete(item);
  return match;
}

// IMAP errors can follow an accepted COPY, even while the original is still
// visible and the destination index is empty. Only local stores may resend.
export async function moveWithConfirmation(messages, item, destId, withTimeout, timeout, checkCancel = () => {}, beforeSend) {
  const pending = pendingMoves.get(item);
  if (pending) {
    if (pending.destId !== destId) throw new Error('Move destination changed during retry');
    const confirmed = await checkMove(messages, item, pending, withTimeout, timeout, checkCancel);
    if (confirmed) return confirmed;
  }
  checkCancel();
  // Check rights for actual sends, including a safe retry. A timeout may
  // already have removed the source, so confirmation must come first.
  if (beforeSend) {
    await beforeSend(item.sourceFolderId);
    checkCancel();
    // The destination may have changed while the folder check was pending.
    if (pending) {
      const confirmed = await checkMove(messages, item, pending, withTimeout, timeout, checkCancel);
      if (confirmed) return confirmed;
      checkCancel();
    }
  }
  try {
    await withTimeout(messages.move([item.id], destId), timeout, 'Move');
    pendingMoves.delete(item);
  } catch (error) {
    // An upload can be accepted even if its reply is lost. An empty local
    // destination is insufficient evidence to repeat an APPEND.
    if (item.transfer) throw new MoveNeedsCheck('transferRequestFailed');
    const aborted = error?.name === 'AbortError';
    const timedOut = error?.name === 'TimeoutError' || timeoutText.test(String(error?.message || error));
    const failed = { destId, mayRetry: item.localMove && !aborted && !timedOut, error };
    pendingMoves.set(item, failed);
    if (aborted) throw error;
    const confirmed = await checkMove(messages, item, failed, withTimeout, timeout, checkCancel);
    if (!confirmed) throw error;
    return confirmed;
  }
  // Even a resolved move and an onMoved event can precede an IMAP source
  // reappearing at the next sync. Leave both copies alone in that case.
  if (item.transfer?.checkSource) throw new MoveNeedsCheck('transferSourceUnknown');
}

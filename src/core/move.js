// A Message-ID can occur more than once. Do not retag an arbitrary copy.
export async function findMovedMessage(messages, destId, hmid, withTimeout) {
  if (!hmid) return null;
  const page = await withTimeout(
    messages.query({ folderId: destId, headerMessageId: hmid }),
    10000, 'Relocate query');
  if (!page || page.id || page.messages?.length !== 1) return null;
  return page.messages[0];
}

const pendingMoves = new WeakMap();

export function pendingMoveDestination(item) {
  return pendingMoves.get(item)?.destId;
}

// A timeout stops waiting, not the IMAP operation. On ambiguous outcomes the
// retry loop may confirm the result but must not send a second MOVE.
export async function moveWithConfirmation(messages, item, destId, withTimeout, timeout) {
  let pending = pendingMoves.get(item);
  if (!pending) {
    try {
      await withTimeout(messages.move([item.id], destId), timeout, 'Move');
      return;
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      pending = { destId, mayRetry: error.name !== 'TimeoutError', error };
      pendingMoves.set(item, pending);
    }
  }
  if (pending.destId !== destId) throw new Error('Move destination changed during retry');
  try {
    await withTimeout(messages.get(item.id), timeout, 'Source check');
  } catch (error) {
    if (!/not found|nonexistent|does not exist|unable to find/i.test(String(error.message || error))) {
      throw error;
    }
    const match = await findMovedMessage(messages, destId, item.hmid, withTimeout);
    if (match) {
      pendingMoves.delete(item);
      return match;
    }
    throw new Error('Source missing; move could not be confirmed in destination');
  }
  if (pending.mayRetry) pendingMoves.delete(item);
  throw pending.error;
}

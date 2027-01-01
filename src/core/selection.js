// The panel itself is normally the active tab. Never fall back to another
// window's mail when the original tab has closed or is ambiguous.
export async function scanSelection(windowId, sourceTabId = null) {
  if (!Number.isInteger(windowId) || windowId <= 0) return [];
  const tabs = await messenger.mailTabs.query({ windowId });
  // Once the panel has a source, closing it must never switch the selection
  // to a different mail tab that happens to be the last one in this window.
  const tab = sourceTabId !== null
    ? tabs.find(t => t.id === sourceTabId)
    : tabs.length === 1 ? tabs[0] : tabs.find(t => t.active);
  if (!tab) return [];
  let list = await messenger.mailTabs.getSelectedMessages(tab.id);
  const messages = [];
  const seen = new Set();
  let stalled = false;
  while (list) {
    const before = seen.size;
    for (const m of list.messages || []) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      messages.push({ id: m.id, subject: m.subject || '', author: m.author || '' });
    }
    if (!list.id) break;
    // Never present a partial selection as complete.
    if (stalled && before === seen.size) throw new Error('Mail selection pagination stalled');
    stalled = before === seen.size;
    list = await messenger.messages.continueList(list.id);
  }
  return messages;
}

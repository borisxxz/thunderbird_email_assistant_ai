// The panel itself is normally the active tab. Never fall back to another
// window's mail when the original tab has closed or is ambiguous.
export async function scanSelection(windowId) {
  if (!Number.isInteger(windowId) || windowId <= 0) return [];
  const tabs = await messenger.mailTabs.query({ windowId });
  const tab = tabs.length === 1 ? tabs[0] : tabs.find(t => t.active);
  if (!tab) return [];
  let list = await messenger.mailTabs.getSelectedMessages(tab.id);
  const messages = [];
  while (list) {
    for (const m of list.messages || []) {
      messages.push({ id: m.id, subject: m.subject || '', author: m.author || '' });
    }
    if (!list.id) break;
    list = await messenger.messages.continueList(list.id);
  }
  return messages;
}

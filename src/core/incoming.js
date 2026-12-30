import { DEFAULTS, providerSettings } from './config.js';
import { allowsAuto, accessFor } from './automation.js';
import { findEmailParts } from './analysis.js';
import { tagsFromAnalysis } from './processor.js';
import { PROVIDER_ENGINES } from '../providers/index.js';

const read = () => messenger.storage.local.get({ ...DEFAULTS, autoTag: null, tagKeys: {}, noTagAccounts: [] });

// Never follow an in-flight change to another destination, account or rule set.
async function stillAllowed(initial, accountId) {
  const current = await read();
  const { apiKey } = providerSettings(initial.provider);
  return allowsAuto(current, accountId) && current[apiKey] === initial[apiKey] &&
    JSON.stringify(current.autoTag) === JSON.stringify(initial.autoTag) &&
    JSON.stringify(current.tagKeys) === JSON.stringify(initial.tagKeys) &&
    JSON.stringify(current.customTags) === JSON.stringify(initial.customTags) &&
    await messenger.permissions.contains(accessFor(initial.autoTag.url));
}

async function tagOne(message, accountId, initial, busy) {
  const belongs = item => item?.folder?.accountId === accountId && !item.external && !item.junk;
  if (busy(message.id) || !belongs(await messenger.messages.get(message.id))) return;
  // A message lookup can outlive consent. Recheck immediately before reading
  // the body and again after the final lookup, before applying any tags.
  if (!await stillAllowed(initial, accountId) || busy(message.id)) return;
  const full = await messenger.messages.getFull(message.id);
  const { body, attachments } = findEmailParts(full.parts || []);
  if (!belongs(await messenger.messages.get(message.id)) ||
      !await stillAllowed(initial, accountId) || busy(message.id)) return;
  const analysis = await PROVIDER_ENGINES[initial.provider].analyze({ ...initial, incoming: true },
    { headers: full.headers, body, attachments }, initial.customTags);
  if (!analysis || typeof analysis !== 'object' || Array.isArray(analysis)) return;
  const matched = tagsFromAnalysis(analysis, initial.customTags);
  if (!matched.size) return;
  // Fail closed on missing/stale mappings instead of writing a user's unrelated tag.
  const definitions = await messenger.messages.tags.list();
  const add = initial.customTags.filter(tag => matched.has(tag.key) &&
    definitions.some(def => def.key === initial.tagKeys[tag.key] && def.tag === tag.name))
    .map(tag => initial.tagKeys[tag.key]);
  if (!add.length || !await stillAllowed(initial, accountId)) return;
  const fresh = await messenger.messages.get(message.id);
  if (!belongs(fresh) || !Array.isArray(fresh.tags)) return;
  const tags = [...new Set([...fresh.tags, ...add])];
  if (tags.length <= fresh.tags.length || !await stillAllowed(initial, accountId) || busy(message.id)) return;
  await messenger.messages.update(message.id, { tags });
}

export function incomingHandler(ready, busy) {
  const active = new Set();
  return async (folder, page) => {
    const accountId = folder?.accountId;
    try {
      await ready;
      const initial = await read();
      if (!allowsAuto(initial, accountId) || !initial.customTags.length) return;
      const seen = new Set();
      let stalled = false;
      while (Array.isArray(page?.messages)) {
        const before = seen.size;
        for (const message of page.messages) {
          if (!Number.isInteger(message.id) || seen.has(message.id)) continue;
          seen.add(message.id);
          if (active.has(message.id)) continue;
          active.add(message.id);
          try {
            if (!await stillAllowed(initial, accountId)) return;
            await tagOne(message, accountId, initial, busy);
          } catch { console.warn('Email Assistant: incoming message skipped.'); }
          finally { active.delete(message.id); }
        }
        // The same cursor can yield overlapping pages. Allow one page with
        // no new IDs, but never spin indefinitely on a stuck list.
        if (!page.id || (stalled && before === seen.size)) break;
        // Empty and fully overlapping pages can skip every per-message check.
        if (!await stillAllowed(initial, accountId)) return;
        stalled = before === seen.size;
        page = await messenger.messages.continueList(page.id);
      }
    } catch { console.warn('Email Assistant: incoming mail unavailable.'); }
  };
}

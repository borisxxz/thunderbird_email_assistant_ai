import { DEFAULTS, providerSettings } from './config.js';
import { allowsAuto, accessFor } from './automation.js';
import { hasHostAccess } from './host-access.js';
import { findEmailParts } from './analysis.js';
import { tagsFromAnalysis } from './processor.js';
import { accountSkipReason } from './tags.js';
import { PROVIDER_ENGINES } from '../providers/index.js';

const read = () => messenger.storage.local.get({ ...DEFAULTS, autoTag: null, tagKeys: {}, noTagAccounts: [] });

function matchesRun({ initial, accountId }, current) {
  const { apiKey } = providerSettings(initial.provider);
  return allowsAuto(current, accountId) && current[apiKey] === initial[apiKey] &&
    JSON.stringify(current.autoTag) === JSON.stringify(initial.autoTag) &&
    JSON.stringify(current.tagKeys) === JSON.stringify(initial.tagKeys) &&
    JSON.stringify(current.customTags) === JSON.stringify(initial.customTags);
}

async function settingsStillMatch(run) {
  if (!run.stopped && !matchesRun(run, await read())) run.stopped = true;
  return !run.stopped;
}

async function stillAllowed(run) {
  if (!run.stopped && !await hasHostAccess(run.access)) run.stopped = true;
  return settingsStillMatch(run);
}

// A stop followed by an immediate re-enable can leave identical snapshots on
// either side of an await. Invalidate only the runs affected by the change.
function watchRevocations(runs) {
  messenger.storage.onChanged?.addListener((changes, area) => {
    if (area !== 'local' || !runs.size) return;
    const values = Object.fromEntries(Object.entries(changes).map(([key, change]) => [key, change.newValue]));
    for (const run of runs) {
      if (!matchesRun(run, { ...run.initial, ...values })) run.stopped = true;
    }
  });
  messenger.permissions?.onRemoved?.addListener(({ origins }) => {
    for (const run of runs) {
      if (origins?.includes(run.access.origins[0])) run.stopped = true;
    }
  });
}

async function tagOne(message, run, busy) {
  const { initial, accountId } = run;
  const belongs = item => item?.folder?.accountId === accountId && !item.external && !item.junk;
  if (busy(message.id) || !belongs(await messenger.messages.get(message.id))) return;
  // A message lookup can outlive consent. Recheck immediately before reading
  // the body and again after the final lookup, before applying any tags.
  if (!await stillAllowed(run) || busy(message.id)) return;
  const full = await messenger.messages.getFull(message.id);
  if (run.stopped || busy(message.id)) return;
  const { body, attachments } = findEmailParts(full.parts || []);
  if (!belongs(await messenger.messages.get(message.id)) ||
      !await stillAllowed(run) || busy(message.id)) return;
  const requestGuard = { canSend: async () => await settingsStillMatch(run) && !busy(message.id) };
  const analysis = await PROVIDER_ENGINES[initial.provider].analyze({ ...initial, requestGuard },
    { headers: full.headers, body, attachments }, initial.customTags);
  if (run.stopped || !analysis || typeof analysis !== 'object' || Array.isArray(analysis)) return;
  const matched = tagsFromAnalysis(analysis, initial.customTags);
  if (!matched.size) return;
  // Fail closed on missing/stale mappings instead of writing a user's unrelated tag.
  const definitions = await messenger.messages.tags.list();
  const add = initial.customTags.filter(tag => matched.has(tag.key) &&
    definitions.some(def => def.key === initial.tagKeys[tag.key] && def.tag === tag.name))
    .map(tag => initial.tagKeys[tag.key]);
  if (!add.length || !await stillAllowed(run)) return;
  const fresh = await messenger.messages.get(message.id);
  if (!belongs(fresh) || !Array.isArray(fresh.tags)) return;
  const tags = [...new Set([...fresh.tags, ...add])];
  if (tags.length <= fresh.tags.length || !await stillAllowed(run) || busy(message.id)) return;
  await messenger.messages.update(message.id, { tags });
}

export function incomingHandler(ready, busy) {
  const active = new Map();
  const runs = new Set();
  watchRevocations(runs);
  return async (folder, page) => {
    const accountId = folder?.accountId;
    let run;
    try {
      await ready;
      const initial = await read();
      if (!allowsAuto(initial, accountId) || !initial.customTags.length) return;
      run = { initial, accountId, access: accessFor(initial.autoTag.url), stopped: false };
      runs.add(run);
      // Apply the same built-in exclusions as a manual batch before reading
      // any mail. Watch revocations while the account lookup is pending.
      const account = await messenger.accounts.get(accountId, false);
      if (run.stopped || account?.id !== accountId || accountSkipReason(account)) return;
      const seen = new Set();
      let stalled = false;
      while (Array.isArray(page?.messages)) {
        const before = seen.size;
        for (const message of page.messages) {
          if (!Number.isInteger(message?.id) || seen.has(message.id)) continue;
          seen.add(message.id);
          if (!await stillAllowed(run)) return;
          const previous = active.get(message.id);
          // A new opt-in can take over an ID while an old response is still
          // pending. Only the current owner may release the reservation.
          if (previous && !previous.stopped) {
            if (matchesRun(previous, initial)) continue;
            previous.stopped = true;
          }
          active.set(message.id, run);
          try {
            await tagOne(message, run, busy);
          } catch {
            if (!run.stopped) console.warn('Email Assistant: incoming message skipped.');
          } finally {
            if (active.get(message.id) === run) active.delete(message.id);
          }
        }
        // The same cursor can yield overlapping pages. Allow one page with
        // no new IDs, but never spin indefinitely on a stuck list.
        if (!page.id || (stalled && before === seen.size)) break;
        // Empty and fully overlapping pages can skip every per-message check.
        if (!await stillAllowed(run)) return;
        stalled = before === seen.size;
        page = await messenger.messages.continueList(page.id);
      }
    } catch { console.warn('Email Assistant: incoming mail unavailable.'); }
    finally { runs.delete(run); }
  };
}

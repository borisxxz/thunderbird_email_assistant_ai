import { CLASSIC_TAGS } from './automation.js';
import { DEFAULTS } from './config.js';
import { findEmailParts } from './analysis.js';
import { moveIdentity } from './move.js';
import { PROVIDER_ENGINES } from '../providers/index.js';

async function analyzeEmail(structuredData) {
  const settings = await messenger.storage.local.get(DEFAULTS);
  const engine = PROVIDER_ENGINES[settings.provider];

  if (!engine) {
    console.error(`Email Assistant: No analysis engine found for provider: ${settings.provider}`);
    return null;
  }
  return engine.analyze(settings, structuredData, settings.customTags);
}

export function tagsFromAnalysis(analysis, customTags) {
  const tagKeys = new Set();
  for (const tag of customTags) {
    if (analysis[tag.key] === true) {
      tagKeys.add(tag.key);
    }
  }
  // Keep these relationships scoped to unchanged opt-in rules. A custom
  // rule using the same key retains its own semantics.
  const classic = key => customTags.some(tag => tag.key === key &&
    CLASSIC_TAGS.some(rule => rule.key === key && rule.prompt === tag.prompt));
  if (classic('is_scam') && ['spf_fail', 'dkim_fail'].some(k => classic(k) && tagKeys.has(k))) {
    tagKeys.add('is_scam');
  }
  if (classic('tagged') && customTags.some(tag => typeof analysis[tag.key] === 'boolean')) tagKeys.add('tagged');
  return tagKeys;
}

// Analyze a message without touching its tags. Reuse the decoded headers for
// duplicate detection and move verification without fetching the source twice.
// tagKeys are the real Thunderbird tag keys (same-name manual tags are reused).
export async function analyzeMessage(message) {
  const fullMessage = await messenger.messages.getFull(message.id);
  const { body, attachments } = findEmailParts(fullMessage.parts);

  const analysis = await analyzeEmail({
    headers: fullMessage.headers,
    body,
    attachments
  });

  if (!analysis) {
    console.log("Email Assistant: Skipping tagging due to analysis failure for ID:", message.id);
    return null;
  }

  const { customTags, tagKeys: keyMap } = await messenger.storage.local.get({
    customTags: DEFAULTS.customTags,
    tagKeys: {}
  });
  const tagKeys = [...tagsFromAnalysis(analysis, customTags)].map(key => keyMap[key] || key);
  return { analysis, tagKeys, identity: moveIdentity(fullMessage.headers) };
}

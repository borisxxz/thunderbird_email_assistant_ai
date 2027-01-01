import { DEFAULTS, FAILED_TAG, RETIRED_TAG_KEYS } from "./config.js";
import { getLanguage, t } from "./i18n.js";

export function builtInSkipReason(email) {
  const domain = email.trim().toLowerCase().split('@').at(-1);
  if (!email.includes('@')) return null;
  if (['qq.com', 'vip.qq.com', 'foxmail.com'].includes(domain)) return 'skipReasonQQ';
  if (['gmail.com', 'googlemail.com'].includes(domain)) return 'skipReasonGmail';
  return null;
}

export function accountSkipReason(account) {
  return builtInSkipReason(account.identities?.[0]?.email || account.name || '');
}

export function isFailureLabel(name) {
  return ["处理失败", "Processing Failed", FAILED_TAG.name].includes(name);
}

export function isUserTagKey(key) {
  return /^[a-z0-9_]+$/.test(key) && key !== FAILED_TAG.key && !Object.hasOwn(Object.prototype, key);
}

// Resolves each tag definition to a real Thunderbird tag key:
//  1. keep the known failure marker across languages, otherwise reuse an
//     existing tag with the exact same name (manual tags included),
//  2. otherwise a new tag is created with the definition's key,
//  3. if another tag owns the key, try "_ai", "_ai2" and so on.
// The defKey -> realKey mapping is persisted in storage as `tagKeys`.
//
// Other contexts request migration from the single background page. A storage
// flag can survive crashes, and separate reads and writes cannot serialize callers.
let migrationQueue = Promise.resolve();

export function ensureTagsExist() {
  const migration = migrationQueue.then(syncTagDefinitions);
  migrationQueue = migration.catch(() => {}); // A failed run cannot block a later one.
  return migration;
}

// A language change must not split the failure marker across different keys.
// Earlier releases stored a mapping without recording who created the tag.
function existingFailureTag(tags, name, previousKey, managedKey) {
  const byKey = key => tags.find(tag => tag.key === key && isFailureLabel(tag.tag));
  const previous = byKey(managedKey) || byKey(previousKey);
  const translated = tags.find(tag => tag.tag === name);
  const canonical = byKey(FAILED_TAG.key);
  const tag = previous || translated || canonical;
  if (!tag) return null;

  // Only infer legacy ownership for the default, uncustomized marker.
  // A generated-looking key alone is not evidence that we created a tag.
  const legacy = managedKey === null && tag === canonical && (previous || !translated) &&
    !tag.ordinal && (!tag.color || tag.color.toUpperCase() === FAILED_TAG.color);
  const managed = tag.key === managedKey || legacy;
  return { key: tag.key, managed, rename: managed && !translated };
}

async function syncTagDefinitions() {
  let allTags;
  try {
    allTags = await messenger.messages.tags.list();
  } catch (error) {
    console.error("Email Assistant: Error listing tags:", error);
    return;
  }

  await getLanguage();
  const { customTags, tagKeys: oldMap, managedFailureTagKey } = await messenger.storage.local.get({
    customTags: DEFAULTS.customTags,
    tagKeys: {},
    managedFailureTagKey: null
  });
  const failure = { ...FAILED_TAG, name: t('failedTagName') };
  let managedKey = managedFailureTagKey;
  const keyMap = {};

  for (const tagDef of [...customTags, failure]) {
    // One tag failing must not abort the migration of the others.
    try {
      if (tagDef === failure) {
        const marker = existingFailureTag(allTags, failure.name, oldMap[failure.key], managedKey);
        if (marker) {
          keyMap[failure.key] = marker.key;
          // Empty means reused. Only the absence of this field denotes a legacy profile.
          managedKey = marker.managed ? marker.key : '';
          if (marker.rename && messenger.messages.tags.update) {
            await messenger.messages.tags.update(marker.key, { tag: failure.name });
          }
          continue;
        }
      }
      // Reuse any existing tag with the exact same name — including our own
      // legacy "_ma_"-prefixed ones. Thunderbird rejects create() when the
      // name already exists, so excluding them would leave the tag unmapped
      // and its writes silently dropped.
      const sameName = allTags.find(existing => existing.tag === tagDef.name);
      if (sameName) {
        keyMap[tagDef.key] = sameName.key;
        continue;
      }
      let key = tagDef.key;
      if (allTags.some(existing => existing.key === key)) {
        key = `${tagDef.key}_ai`;
        let suffix = 2;
        while (allTags.some(existing => existing.key === key)) {
          key = `${tagDef.key}_ai${suffix++}`;
        }
      }
      await messenger.messages.tags.create(key, tagDef.name, tagDef.color);
      allTags.push({ key, tag: tagDef.name });
      keyMap[tagDef.key] = key;
      if (tagDef === failure) managedKey = key;
    } catch (error) {
      console.error(`Email Assistant: Error ensuring tag ${tagDef.name}:`, error);
    }
  }

  // Keep unresolved entries from the latest map. A rename can fail even
  // after we have resolved a valid key, so never restore a stale snapshot.
  const { tagKeys: latestMap = {} } = await messenger.storage.local.get({ tagKeys: {} });
  const changes = {};
  if (Object.entries(keyMap).some(([key, value]) => latestMap[key] !== value)) {
    changes.tagKeys = { ...latestMap, ...keyMap };
  }
  if (managedKey !== managedFailureTagKey) changes.managedFailureTagKey = managedKey;
  if (Object.keys(changes).length) await messenger.storage.local.set(changes);

  // NOTE: legacy and retired tag keys are deliberately NOT deleted. A key
  // like `_ma_tagged` may belong to a user or another extension, and
  // tags.delete() removes that tag from every message irreversibly. Leave
  // cleanup to the user if they no longer need those tags.
  void RETIRED_TAG_KEYS;
}

import { DEFAULT_CUSTOM_TAGS, PROVIDERS, providerSettings } from './config.js';

// The legacy presets are explicit additions, never a migration of existing rules.
export const CLASSIC_TAGS = [
  ...DEFAULT_CUSTOM_TAGS,
  ...[
    ['is_business_approach', 'Business Ad', '#2196F3', 'Unsolicited sales outreach, including follow-up pitches.'],
    ['is_personal', 'Personal', '#4CAF50', 'Personal correspondence unrelated to work or sales.'],
    ['is_service_not_important', 'Service Info', '#9E9E9E', 'Nonessential updates from a service the recipient already uses.'],
    ['is_bill', 'Bill', '#F4B136', 'A bill, invoice or request for payment.'],
    ['has_calendar_invite', 'Appointment', '#7F07F2', 'Invitation to a meeting or call with a calendar attachment.'],
    ['spf_fail', 'SPF Fail', '#E91E63', 'True only for an explicit spf=fail in Authentication-Results. Missing evidence or softfail is false.'],
    ['dkim_fail', 'DKIM Fail', '#E91E63', 'True only for an explicit dkim=fail in Authentication-Results. Missing evidence is false.'],
    ['is_scam', 'Scam Alert', '#FF5722', 'Possible fraud, sender impersonation or an explicit SPF or DKIM failure.'],
    ['tagged', 'Tagged', '#4F4F4F', 'Always true when classification completes.']
  ].map(([key, name, color, prompt]) => ({ key, name, color, prompt }))
].map(tag => ({ ...tag, folder: 'none' }));

export function missingPresets(tags) {
  return CLASSIC_TAGS.filter(rule => !tags.some(tag =>
    tag.key === rule.key || tag.name.trim().toLowerCase() === rule.name.toLowerCase()));
}

export function accessFor(baseUrl) {
  try {
    const url = new URL(baseUrl);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hostname.includes('*')) return null;
    // Match patterns use a hostname without a port. Consent for automatic
    // processing below additionally pins the complete URL and the model.
    return { origins: [`${url.protocol}//${url.hostname}/*`] };
  } catch { return null; }
}

export function isLoopbackHost(hostname) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
}

export function autoDestination(settings) {
  if (!Object.hasOwn(PROVIDERS, settings.provider)) return null;
  const { apiKey, baseUrl, model, meta } = providerSettings(settings.provider);
  const url = settings[baseUrl];
  if (!settings[model]?.trim() || !accessFor(url) || (meta.needsApiKey && !settings[apiKey])) return null;
  const parsed = new URL(url);
  if (parsed.search || parsed.hash) return null;
  if (parsed.protocol !== 'https:' && !isLoopbackHost(parsed.hostname)) return null;
  return { provider: settings.provider, url, model: settings[model] };
}

export function allowsAuto(settings, accountId) {
  const consent = settings.autoTag;
  if (settings.noTagAccounts?.includes(accountId) || !accountId || !Array.isArray(consent?.accounts) || !consent.accounts.includes(accountId)) return false;
  const dest = autoDestination(settings);
  return !!dest && consent.provider === dest.provider && consent.url === dest.url && consent.model === dest.model;
}

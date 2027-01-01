import { accessFor } from './automation.js';

// Thunderbird can retain the former required origins as optional grants,
// including when a development build replaces a package of the same version.
const legacyHosts = new Set(['http://*/*', 'https://*/*']);

async function grantedOrigins() {
  const { origins } = await messenger.permissions.getAll();
  if (!Array.isArray(origins)) throw new Error('Could not read host permissions.');
  return origins;
}

export async function retireLegacyHosts() {
  try {
    const origins = (await grantedOrigins()).filter(origin => legacyHosts.has(origin));
    if (!origins.length) return true;
    await messenger.permissions.remove({ origins });
    return !(await grantedOrigins()).some(origin => legacyHosts.has(origin));
  } catch {
    // Retry on the next startup or when settings are opened.
    return false;
  }
}

export async function hasHostAccess(access) {
  if (!access) return false;
  try {
    // contains() also succeeds for a host covered by an inherited wildcard.
    const origins = await grantedOrigins();
    return !origins.some(origin => legacyHosts.has(origin)) &&
      origins.includes(access.origins[0]) && await messenger.permissions.contains(access);
  } catch {
    return false;
  }
}

export async function requireHostAccess(url) {
  if (!await hasHostAccess(accessFor(url))) {
    throw new Error('Host access required. Open settings and save the provider again.');
  }
}

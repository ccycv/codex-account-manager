'use strict';
// Discovery is an explicit, read-only view. Neither source owns a second usage ledger.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

function sourcePaths({ home = os.homedir(), platform = process.platform, env = process.env } = {}) {
  const support = platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
    : platform === 'win32' ? env.APPDATA || path.join(home, 'AppData', 'Roaming')
    : env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return {
    t3: [path.join(home, '.t3', 'caches')],
    proxy: [...new Set([path.join(support, 'com.cpa.gui', 'oauth'), path.join(home, '.cli-proxy-api'),
      path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'cli-proxy-api'),
      env.CODEX_ACCOUNT_PROXY_DIR].filter(Boolean).map(p => path.resolve(p)))],
  };
}

function emailKey(value) {
  return typeof value === 'string' && value.length <= 254 &&
    /^[a-z0-9._+%'-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(value.trim()) ? value.trim().toLowerCase() : null;
}

function workspaceKey(value) {
  return typeof value === 'string' && /^[a-z0-9_-]{1,128}$/i.test(value) ? value : null;
}

function t3Profile(data) {
  if (data?.enabled === false || data?.auth?.status !== 'authenticated') return null;
  const provider = {codex: 'codex', claudeAgent: 'claude'}[data.driver];
  const email = emailKey(data.auth.email);
  if (!['codex', 'claude'].includes(provider) || !email) return null;
  const checkedAt = Date.parse(data.checkedAt);
  return {source: 't3', provider, email, workspace: workspaceKey(data.auth.workspaceId),
    checkedAt: Number.isFinite(checkedAt) ? checkedAt : null};
}

// Only parse known filename formats. No OAuth file is opened, including for verification.
// The optional 8-hex prefix is a proxy-specific hash, not a ChatGPT workspace ID.
function proxyProfile(filename) {
  const match = /^(codex|claude)-(?:[a-f0-9]{8}-)?(.+?)(?:-(free|plus|pro|team|business|enterprise|edu|go))?\.json$/i.exec(filename);
  if (!match) return null;
  const email = emailKey(match[2]);
  return email ? {source: 'proxy', provider: match[1].toLowerCase(), email, workspace: null} : null;
}

async function scan(source, directories) {
  const profiles = [];
  let found = false, unreadable = 0;
  for (const dir of directories) {
    try {
      if (!(await fs.lstat(dir)).isDirectory()) continue;
      const files = await fs.readdir(dir, {withFileTypes: true});
      found = true;
      for (const file of files) {
        if (!file.isFile()) continue;
        if (source === 'proxy') {
          const profile = proxyProfile(file.name);
          if (profile) profiles.push(profile);
        } else if (/^(codex|claudeAgent)(?:_[a-z0-9._-]+)?\.json$/i.test(file.name)) {
          try {
            const filePath = path.join(dir, file.name);
            const stat = await fs.lstat(filePath);
            if (!stat.isFile() || stat.size > 512 * 1024) { unreadable++; continue; }
            const data = JSON.parse(await fs.readFile(filePath, 'utf8'));
            const profile = t3Profile(data);
            // Only a matching embedded instance ID can link this cache to a T3 thread.
            if (profile) {
              if (data.instanceId === file.name.slice(0, -5)) profile.instance = data.instanceId;
              profiles.push(profile);
            }
          } catch { unreadable++; }
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') unreadable++;
    }
  }
  return {profiles, found, unreadable};
}

function reconcile(profiles, accounts) {
  const saved = accounts.map(a => ({id: a.id, email: emailKey(a.identity?.email),
    workspace: workspaceKey(a.usage?.accountId)}));
  // Consider all strong IDs before matching an email-only hint. This makes the
  // result independent of directory order and avoids guessing between workspaces.
  const spaces = new Map(), groups = new Map();
  for (const record of [...profiles, ...saved]) {
    const key = (record.provider || 'codex') + '/' + record.email;
    if (record.workspace) {
      if (!spaces.has(key)) spaces.set(key, new Set());
      spaces.get(key).add(record.workspace);
    }
  }
  for (const profile of profiles) {
    const {email, provider, source} = profile;
    const key = provider + '/' + email;
    const alternatives = spaces.get(key);
    const workspace = profile.workspace || (alternatives?.size === 1 ? [...alternatives][0] : null);
    // A team workspace may have multiple different users. Require the email as well.
    const candidates = provider === 'codex' ? saved.filter(a => a.email === email &&
      (!workspace || !a.workspace || a.workspace === workspace)) : [];
    const ambiguous = (!workspace && alternatives?.size > 1) || candidates.length > 1 ||
      (alternatives?.size > 1 && candidates.some(a => !a.workspace));
    const groupKey = key + '/' + (workspace || '');
    if (!groups.has(groupKey)) groups.set(groupKey, {provider, email, sources: {}, checkedAt: null,
      ambiguous, savedId: !ambiguous && candidates.length === 1 ? candidates[0].id : null});
    const group = groups.get(groupKey);
    group.sources[source] = (group.sources[source] || 0) + 1;
    if (profile.checkedAt > group.checkedAt) group.checkedAt = profile.checkedAt;
  }
  return [...groups.values()].sort((a, b) => b.provider.localeCompare(a.provider) || a.email.localeCompare(b.email));
}

async function discover(sources, accounts, paths = sourcePaths()) {
  if (!Array.isArray(sources) || !sources.length || sources.some(s => s !== 't3' && s !== 'proxy')) {
    throw new Error('Choose T3 or CLI Proxy to scan.');
  }
  const summaries = {}, profiles = [];
  for (const source of new Set(sources)) {
    const result = await scan(source, paths[source]);
    profiles.push(...result.profiles);
    summaries[source] = {found: result.found, unreadable: result.unreadable, profiles: result.profiles.length};
  }
  return {sources: summaries, accounts: reconcile(profiles, accounts), scannedAt: Date.now()};
}

module.exports = {sourcePaths, proxyProfile, t3Profile, reconcile, discover, scan, emailKey};

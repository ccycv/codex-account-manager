'use strict';
// Display-only attribution. The saved logins and both usage ledgers are read-only here.
const path = require('node:path');
const fs = require('node:fs');
const {execFile} = require('node:child_process');
const {sourcePaths, scan, emailKey} = require('./discovery.cjs');
const {localSources} = require('./usage-index.cjs');
const {atomic, readJson} = require('./manager.cjs');

// Keep opt-ins in this local manager store. The desktop, CLI and a reopened
// dashboard (which may have a new loopback port) share the same choices.
const prefsPath = manager => path.join(manager.root, 'session-matching.json');
function matchingSettings(manager) {
  const file = prefsPath(manager);
  try {
    const stat = fs.lstatSync(file);
    if (stat.isFile() && stat.size <= 1024) {
      const {t3, proxy} = readJson(file);
      if (typeof t3 === 'boolean' && typeof proxy === 'boolean') return {t3, proxy};
    }
  } catch {} // No usable settings means no permission to look up either source.
  return {t3:false, proxy:false};
}

function setMatching(manager, input) {
  if (!input || typeof input !== 'object' || !Object.keys(input).length ||
      Object.entries(input).some(([k,v]) => !['t3','proxy'].includes(k) || typeof v !== 'boolean')) {
    throw new Error('Choose T3 or CLI Proxy and enable or disable matching.');
  }
  const choices = {...matchingSettings(manager), ...input};
  atomic(prefsPath(manager), JSON.stringify(choices));
  return choices;
}

function matchingCommand(manager, args) {
  if (!args.length) return matchingSettings(manager);
  const [mode] = args;
  if (args.length !== 1 || !['off', 'both', 'proxy', 't3'].includes(mode)) {
    throw new Error('Usage: matching [off|t3|proxy|both]');
  }
  return setMatching(manager, {t3:mode === 'both' || mode === 't3', proxy:mode === 'both' || mode === 'proxy'});
}

const localId = a => a.usage?.accountId ? 'account:' + a.usage.accountId : 'profile:' + a.id;
const unique = rows => rows.length === 1 ? rows[0] : null;

function proxyProfile(provider, email, accounts) {
  const saved = provider === 'easycli' ? accounts.filter(a => emailKey(a.identity?.email) === email) : [];
  if (saved.length === 1) return {savedId:saved[0].id};
  return {externalEmail:email, ...(saved.length > 1 ? {reason:'workspace'} : {})};
}

function quotaMatches(accounts, reset, at) {
  const week = 7 * 86400;
  if (!Number.isSafeInteger(reset) || !Number.isFinite(at) || at < reset - week || at > reset) return [];
  return accounts.filter(a => {
    const checked = Date.parse(a.usage?.checkedAt) / 1000;
    if (!Number.isFinite(checked) || checked < reset-week-1 || checked > reset+1) return false;
    return a.usage.buckets?.some(b => b.id === 'codex' && [b.primary, b.secondary].some(w =>
      w?.windowDurationMins === 10080 && Number.isFinite(w.resetsAt) && Math.abs(w.resetsAt-reset) <= 1));
  });
}

function resolveSessionAccounts(snapshot, accounts, {routes = {}, status = {}, profiles = []} = {}) {
  const sessions = snapshot.sessions.map((record, index) => {
    const {creator, weeklyReset, request, requestAccount, lastObserved, fromT3, localLogin, ...row} = record;
    const link = routes[index] || {};
    const t3 = !!fromT3 || Object.hasOwn(link, 't3');
    const info = row.attribution = {source:'unknown', t3};
    if (link.t3) info.linked = true;
    if (creator) info.creatorId = unique(accounts.filter(a => a.usage?.accountId === creator))?.id;
    const cached = row.provider !== 'easycli' && link.t3 && profiles.find(p => p.instance === link.t3 && p.provider ===
      (row.provider === 'claude-code' ? 'claude' : 'codex'));
    // A provider can be reconnected between turns. Show the dated cache separately.
    if (cached?.checkedAt && emailKey(cached.email)) {
      const match = row.provider === 'codex' && unique(accounts.filter(a => emailKey(a.identity?.email) === cached.email &&
        (!cached.workspace || a.usage?.accountId === cached.workspace)));
      info.cached = {checkedAt:cached.checkedAt, ...(match ? {id:match.id} : {email:cached.email})};
    }

    if (row.provider === 'codex') {
      if (localLogin && !t3) info.history = true;
      // A shared workspace can belong to two saved users. Do not select the first.
      const observed = !t3 && (requestAccount || row.accountId || lastObserved?.[1]);
      const known = observed ? accounts.filter(a => localId(a) === observed) : [];
      const quota = quotaMatches(accounts, weeklyReset, row.requestAt);
      const candidate = unique(quota);
      row.accountId = t3 ? null : requestAccount || row.accountId || null;
      if (known.length > 1) {
        row.accountId = null;
        info.reason = 'ambiguous';
      } else if (observed) {
        info.source = requestAccount ? 'request' : row.accountId ? 'turn' : 'previous';
        if (info.source === 'previous') info.observedAt = lastObserved[0];
        info.savedId = known[0]?.id;
        if (candidate && localId(candidate) !== observed) {
          info.source = 'conflict';
          info.quotaId = candidate.id;
          info.observedAt = requestAccount ? row.requestAt : row.turnStartedAt;
          row.accountId = null;
        }
      } else if (candidate) {
        info.source = 'quota';
        info.savedId = candidate.id;
      } else if (quota.length > 1 || link.t3 === null) info.reason = 'ambiguous';
      else if (row.pendingBytes) info.reason = 'importing';
      else if (!row.requestAt && row.status === 'active') info.reason = 'pending';
      else info.reason = t3 ? 't3' : 'gap';
    } else if (row.provider === 'easycli' || row.provider === 'claude-code') {
      if (status.proxy === 'ready') info.history = true;
      const email = emailKey(link.proxy?.source);
      if (email) {
        Object.assign(info, {source:'proxy'}, proxyProfile(row.provider, email, accounts));
        if (info.savedId) row.accountId = localId(accounts.find(a => a.id === info.savedId));
      } else if (link.proxy?.ambiguous) info.reason = 'ambiguous';
      else if (row.pendingBytes) info.reason = 'importing';
      else if (!request && row.status === 'active') info.reason = 'pending';
      else if (row.provider === 'claude-code') info.reason = 'profile';
      else info.reason = !status.proxy ? 'disabled' : status.proxy !== 'ready' ? 'unavailable' : 'unmatched';
    } else info.reason = 'unsupported';
    return row;
  });
  return {...snapshot, sessions, matching:status};
}

function routePaths(paths = sourcePaths(), env = process.env, t3 = true) {
  const user = path.join(path.dirname(paths.t3[0]), 'userdata');
  const current = path.join(user, 'statev2.sqlite');
  const legacy = path.join(user, 'state.sqlite');
  return {
    t3: t3 && !fs.existsSync(current) && fs.existsSync(legacy) ? legacy : current,
    proxy: /\.(?:db|sqlite3?)$/i.test(env.CODEX_ACCOUNT_PROXY_USAGE_DB) && path.isAbsolute(env.CODEX_ACCOUNT_PROXY_USAGE_DB)
      ? env.CODEX_ACCOUNT_PROXY_USAGE_DB : path.join(path.dirname(paths.proxy[0]), 'usage-records', 'usage.db'),
  };
}

function query(data) {
  return new Promise((resolve, reject) => {
    const python = process.env.CODEX_ACCOUNT_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    const child = execFile(python, ['-B', path.join(__dirname, 'session_routes.py')],
      {windowsHide:true, timeout:data.history ? 12000 : 4500, maxBuffer:512*1024}, (error, stdout) => {
        if (error) return reject(new Error('Local route lookup unavailable.'));
        try {resolve(JSON.parse(stdout));} catch {reject(new Error('Invalid route response.'));}
      });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(data));
  });
}

async function lookup(snapshot, enabled) {
  const paths = sourcePaths();
  const files = routePaths(paths, process.env, enabled.t3);
  const sessions = snapshot.sessions.map(({provider, id, request}) => ({
    provider,
    nativeId: provider === 'claude-code' ? id.slice('claude-code:'.length) : id,
    request: enabled.proxy ? request : undefined,
  }));
  const opts = Object.fromEntries(Object.keys(enabled).filter(k => enabled[k]).map(k => [k, files[k]]));
  const result = await query({...opts, sessions}).catch(() => ({
    status:Object.fromEntries(Object.keys(opts).map(k => [k, 'unavailable'])),
  }));
  if (result.status.t3 === 'ready') result.profiles = (await scan('t3', paths.t3)).profiles;
  return result;
}

function sessionReader(manager, read = lookup) {
  // Desktop and browser can share a snapshot with different choices. Resolve again
  // against the current vault after any rename, removal or quota refresh.
  const cache = new WeakMap();
  return async (snapshot, enabled) => {
    let result;
    if (snapshot.sessions.length && (enabled.t3 || enabled.proxy)) {
      if (!cache.has(snapshot)) cache.set(snapshot, new Map());
      const key = Number(enabled.t3) + 2 * Number(enabled.proxy);
      const pending = cache.get(snapshot);
      if (!pending.has(key)) pending.set(key, read(snapshot, enabled));
      result = await pending.get(key);
    }
    return resolveSessionAccounts(snapshot, manager.db().accounts, result);
  };
}

async function sessionHistory(manager, snapshot, id) {
  const row = snapshot?.sessions.find(s => s.id === id);
  if (!row?.attribution?.history || !snapshot.scannedAt) throw new Error('Choose a recent session with available history.');
  if (row.provider === 'codex') {
    const data = await query({
      history:true, session:row.id, provider:row.provider, at:snapshot.scannedAt,
      homes:[manager.codexHome].filter(Boolean),
      live:path.join(manager.root,'live-sessions','sessions.sqlite'),
      ledger:path.join(manager.root,'local-tracking','local-usage.sqlite'),
    });
    const accounts = manager.db().accounts;
    const groups = new Map();
    for (const {accountId,requests,tokens,lastAt} of data.groups) {
      const saved = accountId && unique(accounts.filter(a => localId(a) === accountId));
      const key = saved?.id || null;
      if (!groups.has(key)) groups.set(key,{requests:0,tokens:0,lastAt,attribution:saved ? {savedId:key} : null});
      const group = groups.get(key);
      group.requests += requests;
      group.tokens += tokens;
      group.lastAt = Math.max(lastAt,group.lastAt);
    }
    return {groups:[...groups.values()]};
  }
  const data = await query({
    history:true, proxy:routePaths(sourcePaths(),process.env,false).proxy, index:path.join(manager.root,'usage-index','usage.sqlite'),
    homes:[manager.codexHome, ...localSources().extraHomes].filter(Boolean),
    session:row.provider === 'claude-code' ? row.id.slice('claude-code:'.length) : row.id,
    provider:row.provider, at:snapshot.scannedAt,
  });
  const accounts = manager.db().accounts;
  return {groups:data.groups.map(({source,requests,tokens,lastAt}) => {
    const email = emailKey(source);
    return {requests,tokens,lastAt,attribution:email ? proxyProfile(row.provider, email, accounts) : null};
  })};
}

module.exports = {resolveSessionAccounts, sessionReader, sessionHistory, routePaths, matchingSettings, setMatching, matchingCommand};

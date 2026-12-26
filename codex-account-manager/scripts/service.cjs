'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {setTimeout: wait} = require('node:timers/promises');
const {Manager, readJson} = require('./manager.cjs');

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {process.kill(pid, 0); return true;}
  catch (error) {return error.code === 'EPERM';}
}

async function running(root) {
  const d = readJson(path.join(root, 'dashboard.json'), null);
  if (!d || !alive(d.pid) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(d.origin) ||
      !/^[a-f0-9]{64}$/.test(d.token)) return null;
  // A slow account check or busy disk must not start a second recorder. Probe
  // the lightweight health endpoint before using the per-launch capability.
  try {
    const health = await fetch(d.origin + '/api/health', {redirect:'error', signal:AbortSignal.timeout(3000)});
    if (!health.ok || (await health.json()).app !== 'codex-account-manager') return null;
    const r = await fetch(d.origin + '/api/state', {redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: {Authorization: 'Bearer ' + d.token}});
    if (!r.ok) throw new Error();
    const state = await r.json();
    return {origin: d.origin, token: d.token, version: state.version || 1};
  } catch (error) {
    if (!alive(d.pid) || error.cause?.code === 'ECONNREFUSED') return null;
    throw new Error('The local recorder is still running but did not respond. Try again shortly.');
  }
}

// The desktop, CLI and MCP share one recorder per store, including across Codex restarts.
async function service(manager = new Manager()) {
  const lock = path.join(manager.root, 'service-start.lock');
  const current = await running(manager.root);
  if (current) return current;
  for (let i = 0; i < 120; i++) {
    try {
      fs.writeFileSync(lock, String(process.pid), {flag: 'wx', mode: 0o600});
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const owner = Number(fs.readFileSync(lock, 'utf8'));
        if ((owner > 0 && !alive(owner)) || (!owner && Date.now() - fs.statSync(lock).mtimeMs > 30000)) fs.unlinkSync(lock);
      } catch {}
      if (i === 119) throw new Error('Another instance is still starting. Try again shortly.');
      await wait(100);
      const ready = await running(manager.root);
      if (ready) return ready;
    }
  }
  try {
    const ready = await running(manager.root);
    if (ready) return ready;
    const env = {...process.env, CODEX_ACCOUNT_MANAGER_HOME: manager.root, CODEX_HOME: manager.codexHome};
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
    const child = spawn(process.execPath, [path.join(__dirname, 'server.cjs')], {
      env, detached: true, cwd: __dirname, windowsHide: true, stdio: 'ignore',
    });
    let failed = false;
    child.once('error', () => {failed = true;});
    child.unref();
    for (let i = 0; i < 100 && !failed && child.exitCode === null; i++) {
      await wait(100);
      const d = await running(manager.root);
      if (d) return d;
    }
    throw new Error('Could not start the local account service.');
  } finally {
    if (fs.readFileSync(lock,'utf8') === String(process.pid)) fs.unlinkSync(lock);
  }
}

module.exports = {running, service};

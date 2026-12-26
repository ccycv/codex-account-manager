'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');

function externalEnvironment() {
  const env = {...process.env};
  for (const key of ['ELECTRON_RUN_AS_NODE', 'CODEX_ACCOUNT_PYTHON', 'NODE_OPTIONS', 'PYTHONNOUSERSITE',
    'PYTHONDONTWRITEBYTECODE', 'PYTHONUTF8', 'OPENAI_API_KEY', 'CODEX_API_KEY']) delete env[key];
  return env;
}

function launch(command, args) {
  const env = externalEnvironment();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {env, stdio: 'ignore', windowsHide: true, detached: true});
    child.once('error', reject);
    child.once('spawn', () => {child.unref(); resolve();});
  });
}

// Never target the old shell launcher, which redirects back to this script.
function desktopPath({platform = process.platform, home = os.homedir(), env = process.env,
  exists = fs.existsSync} = {}) {
  const name = 'Codex Account Manager';
  const paths = platform === 'darwin'
    ? [path.join(home, 'Applications'), '/Applications'].map(p => path.join(p, name + '.app', 'Contents', 'MacOS', name))
    : platform === 'win32'
      ? [path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Programs', 'codex-account-manager', name + '.exe')]
      : [path.join(home, '.local/bin/codex-account-manager'), '/opt/Codex Account Manager/codex-account-manager'];
  return [env.CODEX_ACCOUNT_DESKTOP, ...paths].find(p => p && path.isAbsolute(p) && exists(p));
}

async function openDesktop(opts) {
  const app = desktopPath(opts);
  if (!app) return false;
  await launch(app, []);
  return true;
}

module.exports = {launch, desktopPath, openDesktop, externalEnvironment};

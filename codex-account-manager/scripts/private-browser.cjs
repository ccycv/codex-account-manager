'use strict';
// Opens a sign-in link in a browser window that does not share the user's normal
// session. Chromium-family browsers get a dedicated profile directory plus their
// private-mode flag; Firefox gets a private window.
const {launch: launchProcess, externalEnvironment} = require('./shell.cjs');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const run = promisify(execFile);
const execFileAsync = (command, args, options) => run(command, args, {...options, env: externalEnvironment(), windowsHide: true});

const CANDIDATES = [
  {name: 'Google Chrome', app: 'Google Chrome.app', flag: '--incognito'},
  {name: 'Chromium', app: 'Chromium.app', flag: '--incognito'},
  {name: 'Brave Browser', app: 'Brave Browser.app', flag: '--incognito'},
  {name: 'Microsoft Edge', app: 'Microsoft Edge.app', flag: '--inprivate'},
  {name: 'Vivaldi', app: 'Vivaldi.app', flag: '--incognito'},
  {name: 'Firefox', app: 'Firefox.app', privateFlag: '-private-window', firefox: true}
];

function appDirs(home = os.homedir()) {
  return ['/Applications', path.join(home, 'Applications')];
}
function defaultProfileDir(home = os.homedir()) {
  return path.join(home, '.codex-account-manager', 'browser-profile');
}
function configuredBrowser(env = process.env, exists = fs.existsSync, platform = process.platform) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  let value = String(env.CODEX_ACCOUNT_PRIVATE_BROWSER || '').trim();
  if (!value) return null;
  if (value === '~' || value.startsWith('~/')) value = path.join(os.homedir(), value.slice(1));
  const app = paths.resolve(value);
  try {if (!exists(app)) return null;} catch {return null;}
  const base = paths.basename(app);
  const firefox = /^firefox/i.test(base);
  return {name: base.replace(/\.app$/i, ''), app, firefox, flag: /edge/i.test(base) ? '--inprivate' : '--incognito'};
}
function findBrowser({platform = process.platform, exists = fs.existsSync, dirs = appDirs(), env = process.env} = {}) {
  const configured = configuredBrowser(env, exists, platform);
  if (configured) return configured;
  if (platform === 'win32' || platform === 'linux') {
    const win = platform === 'win32';
    const roots = win ? [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean) :
      ['/usr/bin', '/usr/local/bin', '/snap/bin'];
    const names = win ? ['Google/Chrome/Application/chrome.exe', 'Chromium/Application/chrome.exe',
      'BraveSoftware/Brave-Browser/Application/brave.exe', 'Microsoft/Edge/Application/msedge.exe',
      'Vivaldi/Application/vivaldi.exe', 'Mozilla Firefox/firefox.exe'] :
      ['google-chrome', 'chromium', 'brave-browser', 'microsoft-edge', 'vivaldi', 'firefox'];
    for (const [i, file] of names.entries()) {
      for (const dir of roots) {
        const app = (win ? path.win32 : path.posix).join(dir, file);
        if (exists(app)) return {...CANDIDATES[i], app};
      }
    }
    return null;
  }
  if (platform !== 'darwin') return null;
  for (const candidate of CANDIDATES) {
    for (const dir of dirs) {
      const app = path.posix.join(dir, candidate.app);
      try {if (exists(app)) return {...candidate, app};} catch {}
    }
  }
  return null;
}
function signInUrl(value) {
  const url = new URL(value);
  if (url.origin !== 'https://auth.openai.com' || url.username || url.password) {
    throw new Error('Sign-in requires an OpenAI HTTPS link.');
  }
}
function buildPrivateCommand(browser, url, profileDir, platform = 'darwin') {
  signInUrl(url);
  if (!browser.firefox && !profileDir) throw new Error('A private browser profile directory is required.');
  const args = browser.firefox ? ['-private-window', url] :
    ['--user-data-dir=' + profileDir, browser.flag || '--incognito', '--no-first-run', '--no-default-browser-check', url];
  return platform === 'darwin' ? {command: '/usr/bin/open', args: ['-na', browser.app, '--args', ...args]}
    : {command: browser.app, args};
}
async function openPrivate(url, {profileDir = defaultProfileDir(), browser, runner,
  platform = process.platform, exists = fs.existsSync, dirs = appDirs(), env = process.env} = {}) {
  runner ||= platform === 'darwin' ? execFileAsync : launchProcess;
  const selected = browser === undefined ? findBrowser({platform, exists, dirs, env}) : browser;
  if (!selected) return {opened: false, reason: 'No private-mode browser was found. Install Chrome, Chromium, Brave, Edge, Vivaldi, or Firefox.'};
  let launch;
  try {launch = buildPrivateCommand(selected, url, profileDir, platform);}
  catch {return {opened: false, browser: selected.name, reason: 'The sign-in link is not valid.'};}
  if (!selected.firefox) {
    try {fs.mkdirSync(profileDir, {recursive: true, mode: 0o700}); fs.chmodSync(profileDir, 0o700);}
    catch {return {opened: false, browser: selected.name, reason: 'The private browser profile could not be prepared.'};}
  }
  try {
    await runner(launch.command, launch.args, {timeout: 10000});
    return {opened: true, browser: selected.name};
  } catch {
    return {opened: false, browser: selected.name, reason: 'The private browser window could not be opened.'};
  }
}
module.exports = {findBrowser, buildPrivateCommand, openPrivate, defaultProfileDir, appDirs, configuredBrowser};

// Use the system default browser and its existing regular profile.
async function openRegular(url, {runner = execFileAsync, platform = process.platform} = {}) {
  try {signInUrl(url);}
  catch {return {opened:false, reason:'The sign-in link is not valid.'};}
  const command = platform === 'darwin' ? '/usr/bin/open' : platform === 'win32' ? 'rundll32.exe' : 'xdg-open';
  const args = platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  try {await runner(command, args, {timeout:10000}); return {opened:true, browser:'default browser'};}
  catch {return {opened:false, reason:'The regular browser could not be opened.'};}
}
module.exports.openRegular = openRegular;

'use strict';
const fs = require('node:fs');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {externalEnvironment} = require('./shell.cjs');
const runFile = promisify(execFile);
const exec = (command, args, options) => runFile(command, args, {...options, env:externalEnvironment()});
const sleep = ms => new Promise(r => setTimeout(r, ms));

function appPath() {
  const paths = ['/Applications/ChatGPT.app', '/Applications/Codex.app'];
  return paths.find(p => fs.existsSync(p));
}

async function isRunning(app) {
  const {stdout} = await exec('/usr/bin/osascript', ['-e', 'application "' + app + '" is running'], {timeout: 5000});
  return stdout.trim() === 'true';
}

// Windows and Linux installations can use a Store app or the standalone CLI.
// Never kill either. Confirm they are closed again after the account preflight.
function manualLifecycle(platform, run) {
  return {
    manual: true,
    async quitApp() {
      const windows = platform === 'win32';
      let result;
      try {
        result = await run(windows ? 'tasklist.exe' : 'ps', windows ? ['/FO', 'CSV', '/NH'] : ['-A', '-o', 'comm='],
          {timeout: 10000, windowsHide: true});
      } catch {
        throw new Error('Could not check running apps. Your login was not switched.');
      }
      const names = result.stdout.split(/\r?\n/).map(line => windows ? line.split('","')[0].slice(1) : line.trim().split('/').pop());
      if (!names.some(Boolean)) throw new Error('Could not check running apps. Your login was not switched.');
      if (names.some(name => /^(?:chatgpt|codex|codex-desktop)(?:\.exe)?$/i.test(name))) {
        throw new Error('Close ChatGPT and Codex, including running CLI sessions, before switching.');
      }
    },
    async reopenApp() {},
  };
}

function desktopLifecycle(platform = process.platform, run = exec) {
  const app = platform === 'darwin' && appPath();
  if (!app) return manualLifecycle(platform, run);
  return {
    async quitApp() {
      if (!await isRunning(app)) return;
      try {await exec('/usr/bin/osascript', ['-e', 'tell application "' + app + '" to quit'], {timeout: 20000});}
      catch {throw new Error('The app did not close normally. Finish active work and retry. Your login was not switched.');}
      for (let i = 0; i < 40; i++) {if (!await isRunning(app)) return; await sleep(250);}
      throw new Error('The app is still running. Finish active work and retry. Your login was not switched.');
    },
    async reopenApp() {await exec('/usr/bin/open', ['-a', app], {timeout: 10000});},
  };
}
module.exports = {desktopLifecycle, appPath};

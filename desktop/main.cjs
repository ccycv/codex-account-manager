'use strict';

const {app, BrowserWindow, Menu, dialog, protocol, session, screen, shell} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const {bridge} = require('./bridge.cjs');

const mac = process.platform === 'darwin';
const root = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..');
const scripts = path.join(root, 'codex-account-manager/scripts');
const {asset, headers} = require(path.join(scripts, 'assets.cjs'));
const {service} = require(path.join(scripts, 'service.cjs'));
const {atomic, readJson} = require(path.join(scripts, 'manager.cjs'));
const address = 'account://studio/';
let window, backend;
protocol.registerSchemesAsPrivileged([{scheme: 'account', privileges: {
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true,
}}]);

async function connect() {
  const descriptor = await service();
  if (descriptor.version < 2) throw new Error('An older dashboard is running. Close it and restart your computer to finish upgrading the recorder.');
  return descriptor;
}

function windowBounds() {
  let saved;
  try {saved = readJson(path.join(app.getPath('userData'), 'bounds.json'), null);} catch {}
  if (saved && ['x', 'y', 'width', 'height'].every(k => Number.isInteger(saved[k])) &&
    screen.getAllDisplays().some(({workArea: a}) => saved.x + saved.width > a.x + 120 &&
      saved.x < a.x + a.width - 120 && saved.y >= a.y && saved.y < a.y + a.height - 100)) {
    const {x, y, width, height} = saved;
    return {x, y, width, height};
  }
  const {width, height} = screen.getPrimaryDisplay().workAreaSize;
  return {width: Math.min(width, 1450), height: Math.min(height, 960)};
}

function openWindow() {
  if (window) {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    return;
  }
  const win = window = new BrowserWindow({
    ...windowBounds(), minWidth: 940, minHeight: 640, show: false, backgroundColor: '#0a0f13',
    title: 'Codex Account Manager', autoHideMenuBar: !mac,
    ...(mac ? {titleBarStyle: 'hiddenInset', trafficLightPosition: {x: 18, y: 17}} : {}),
    webPreferences: {
      contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false,
      devTools: !app.isPackaged, spellcheck: false, webSecurity: true,
    },
  });
  const contents = win.webContents;
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.setWindowOpenHandler(({url}) => {
    if (url === 'https://developers.openai.com/api/docs/pricing') shell.openExternal(url).catch(() => {});
    return {action: 'deny'};
  });
  contents.on('before-input-event', (event, key) => {
    if (key.type !== 'keyDown' || !(mac ? key.meta : key.control) || key.isAutoRepeat) return;
    if (key.key.toLowerCase() === 'r') {event.preventDefault(); win.reload();}
  });
  win.once('ready-to-show', () => win.show());
  win.on('close', () => {
    try {atomic(path.join(app.getPath('userData'), 'bounds.json'), JSON.stringify(win.getNormalBounds()));} catch {}
  });
  win.on('closed', () => {window = null;});
  win.loadURL(address).catch(error => {
    // A user reload or close during the initial navigation cancels just
    // that request. Never block its replacement with a modal error.
    if (win.isDestroyed() || error.code === 'ERR_ABORTED' || error.errno === -3) return;
    dialog.showErrorBox('Account Manager', 'Could not load the packaged dashboard.');
  });
}

async function start() {
  if (app.isPackaged) {
    const python = path.join(root, 'runtime', process.platform === 'win32' ? 'python.exe' : 'bin/python3.14');
    if (!fs.existsSync(python)) throw new Error('The local usage reader is missing. Reinstall the app.');
    process.env.CODEX_ACCOUNT_PYTHON = python;
    process.env.PYTHONDONTWRITEBYTECODE = '1';
    process.env.PYTHONNOUSERSITE = '1';
    process.env.PYTHONUTF8 = '1';
    delete process.env.PYTHONHOME;
    delete process.env.PYTHONPATH;
  }
  await app.whenReady();
  session.defaultSession.setPermissionRequestHandler((_, __, cb) => cb(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.on('will-download', event => event.preventDefault());
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{role: 'appMenu'}] : [{role: 'fileMenu'}]),
    {role: 'editMenu'},
    {label: 'View', submenu: [{role: 'resetZoom'}, {role: 'zoomIn'}, {role: 'zoomOut'},
      {type: 'separator'}, {role: 'togglefullscreen'}]},
    {role: 'windowMenu'},
  ]));
  backend = connect();
  await backend;
  // Share reconnection in a single promise. Never retry a write automatically.
  protocol.handle('account', bridge({service: () => backend ||= connect(), asset, headers,
    disconnected: () => {backend = null;}}));
  openWindow();
  app.on('activate', openWindow);
  app.on('second-instance', openWindow);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('window-all-closed', () => {if (!mac) app.quit();});
  start().catch(error => {
    const message = error.message.startsWith('An older dashboard') ? error.message :
      'Unable to start Account Manager. Check the installation and local data folder, then try again.';
    dialog.showErrorBox('Account Manager', message);
    app.quit();
  });
}

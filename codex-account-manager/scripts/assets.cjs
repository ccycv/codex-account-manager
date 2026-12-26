'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');

const names = new Set([
  'app.js', 'privacy.js', 'usage.js', 'analytics.js', 'usage-page.js', 'discovery.js',
  'live.js', 'scene.bundle.js', 'style.css', 'studio.css', 'assets/relay.glb', 'assets/relay.png',
]);
const mime = {'.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html',
  '.glb': 'model/gltf-binary', '.png': 'image/png'};
const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

async function asset(pathname) {
  const name = pathname === '/' ? 'index.html' : pathname.slice(1);
  if (pathname !== '/' && !names.has(name)) return null;
  try {
    const body = await fs.readFile(path.join(__dirname, '../web', name));
    return {body, type: mime[path.extname(name)]};
  } catch { return null; }
}

module.exports = {asset, headers};

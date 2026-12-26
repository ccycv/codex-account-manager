'use strict';
const {buildSync} = require('esbuild');
const fs = require('node:fs');
const path = require('node:path');
buildSync({
  entryPoints: [path.join(__dirname, 'scene.mjs')],
  outfile: path.join(__dirname, '../codex-account-manager/web/scene.bundle.js'),
  bundle: true, minify: true, format: 'iife', target: 'es2022',
  banner: {js: '/*!\n' + fs.readFileSync(path.join(__dirname, '../node_modules/three/LICENSE'), 'utf8') + '\n*/'},
});

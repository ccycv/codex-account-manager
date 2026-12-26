'use strict';

const path = require('node:path');
const fs = require('node:fs');
const {execFileSync} = require('node:child_process');
const dir = path.join(__dirname, '../codex-account-manager/test');
const files = fs.readdirSync(dir).sort();
const run = (binary, args) => execFileSync(binary, args, {stdio:'inherit'});
run(process.execPath, ['--test', path.join(__dirname, 'desktop.test.cjs'), ...files.filter(f => f.endsWith('.test.cjs')).map(f => path.join(dir,f))]);
const python = process.env.CODEX_ACCOUNT_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
for (const name of files.filter(f => f.endsWith('-test.py'))) run(python, ['-B', path.join(dir, name)]);

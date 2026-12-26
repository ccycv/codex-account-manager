'use strict';
// Astral's standalone Python distributions contain the standard library, SQLite
// and zstd. Installer runs only at build time. Nothing downloads at runtime.
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const {version, release, sums} = require('./runtime.json');

function python(platform, arch) {
  const os = {darwin: 'apple-darwin', win32: 'pc-windows-msvc', linux: 'unknown-linux-gnu'}[platform];
  const cpu = {arm64: 'aarch64', x64: 'x86_64'}[arch];
  const target = cpu + '-' + os;
  if (!sums[target]) throw new Error('Unsupported platform or architecture.');
  const dir = path.join(__dirname, '../dist/python', version + '-' + target);
  const archive = dir + '.tar.gz';
  const file = 'cpython-' + version + '%2B' + release + '-' + target + '-install_only_stripped.tar.gz';
  fs.mkdirSync(dir, {recursive: true});
  if (!fs.existsSync(archive)) {
    const url = 'https://github.com/astral-sh/python-build-standalone/releases/download/' + release + '/' + file;
    const temp = archive + '.download';
    execFileSync('curl', ['--disable', '--proto', '=https', '--proto-redir', '=https',
      '--retry', '3', '--fail', '--location', '--silent', '--show-error', '-o', temp, url]);
    fs.renameSync(temp, archive);
  }
  if (createHash('sha256').update(fs.readFileSync(archive)).digest('hex') !== sums[target]) {
    throw new Error('Unexpected checksum for ' + path.basename(archive));
  }
  execFileSync('tar', ['-xzf', archive, '-C', dir]);
  return path.join(dir, 'python');
}
if (require.main === module) console.log(python(process.argv[2] || process.platform, process.argv[3] || process.arch));
module.exports = {python};

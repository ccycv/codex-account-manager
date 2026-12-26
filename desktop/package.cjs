'use strict';

const path = require('node:path');
const {build, Platform, Arch} = require('electron-builder');
const {python} = require('./runtime.cjs');
const [platform = process.platform, arch = process.arch, output = 'zip'] = process.argv.slice(2);
const target = {darwin: Platform.MAC, win32: Platform.WINDOWS, linux: Platform.LINUX}[platform];
if (!target || !['x64', 'arm64'].includes(arch) || !['dir', 'zip', 'dmg', 'AppImage', 'nsis'].includes(output)) {
  throw new Error('Usage: npm run package -- [darwin|win32|linux] [arm64|x64] [dir|zip|dmg|AppImage|nsis]');
}
const runtime = python(platform, arch);
const icon = 'desktop/art/icon.png';
const filter = platform === 'win32' ?
  ['python.exe', '*.dll', 'DLLs/**', 'Lib/**', 'LICENSE.txt', '!Lib/site-packages/**', '!Lib/idlelib/**'] :
  ['bin/python3.14', 'lib/libpython3.14.*', 'lib/python3.14/**', '!lib/python3.14/site-packages/**', '!lib/python3.14/idlelib/**'];
build({
  targets: target.createTarget([output], Arch[arch]),
  config: {
    appId: 'local.codex.account-manager', productName: 'Codex Account Manager', asar: true,
    artifactName: 'Account-Manager-${version}-${os}-${arch}.${ext}',
    directories: {output: 'dist/app'},
    files: ['desktop/main.cjs', 'desktop/bridge.cjs'],
    extraResources: [
      {from: 'codex-account-manager', to: 'codex-account-manager',
        filter: ['web/**', 'scripts/*.{py,cjs,json}', '!**/__pycache__/**']},
      {from: path.relative(process.cwd(), runtime), to: 'runtime',
        filter: [...filter, '!**/{__pycache__,test,tests,ensurepip,tkinter}/**', '!**/*.pyc']},
    ],
    npmRebuild: false,
    mac: {category: 'public.app-category.developer-tools', icon, identity: '-', hardenedRuntime: false},
    win: {icon},
    linux: {category: 'Development', executableName: 'codex-account-manager', icon},
  },
  publish: 'never',
}).catch(error => {console.error(error.message); process.exitCode = 1;});

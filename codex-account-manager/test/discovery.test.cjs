'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {sourcePaths, proxyProfile, t3Profile, discover, reconcile} = require('../scripts/discovery.cjs');

const account = (id, email='me@example.test') => ({id, identity:{email}, usage:{accountId:id}});
const profile = (id, email='ME@EXAMPLE.TEST', driver='codex') => ({driver, enabled:true,
  auth:{email,workspaceId:id,status:'authenticated',opaque:'DO_NOT_COPY'}, privateValue:'DO_NOT_COPY'});

test('one identity across two T3 sources and a proxy filename, without credentials or mirrored usage', async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'relay-sources-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const paths=sourcePaths({home,platform:'darwin',env:{}});
  for (const dir of [paths.t3[0], paths.proxy[0]]) fs.mkdirSync(dir,{recursive:true});
  for(const name of ['codex.json','codex_2.json']) fs.writeFileSync(path.join(paths.t3[0],name),JSON.stringify(profile('w1')));
  fs.writeFileSync(path.join(paths.t3[0],'codex_broken.json'),'{');
  fs.writeFileSync(path.join(paths.t3[0],'other.json'),JSON.stringify(profile('hidden')));
  fs.writeFileSync(path.join(paths.t3[0],'claudeAgent.json'),JSON.stringify(profile('org','me@example.test','claudeAgent')));
  const filename=path.join(paths.proxy[0],'codex-1234ffff-me@example.test-pro.json');
  fs.writeFileSync(filename,'opaque, unparsable, DO_NOT_COPY');
  if (process.platform !== 'win32') fs.symlinkSync(filename,path.join(paths.proxy[0],'codex-other@example.test.json'));
  fs.writeFileSync(path.join(paths.proxy[0],'claude-ffffffff-me@example.test.json'),'DO_NOT_COPY');
  fs.writeFileSync(path.join(paths.proxy[0],'codex-new@example.test-plus.json'),'DO_NOT_COPY');
  const accounts=[account('w1')],before=JSON.stringify(accounts);
  const a=await discover(['t3','proxy','t3'], accounts, paths);
  assert.equal(a.accounts.length,3);
  assert.equal(a.sources.t3.unreadable,1);
  assert.equal(a.sources.proxy.profiles,3);
  assert.deepEqual(a.accounts.find(r=>r.savedId==='w1').sources,{t3:2,proxy:1});
  assert.equal(a.accounts.filter(r=>r.savedId).length,1);
  assert.equal(a.accounts.find(r=>r.provider==='claude').savedId,null);
  assert(!/DO_NOT_COPY|auth|usage|token|filename|w1@|workspace/.test(JSON.stringify(a)));
  assert.equal(JSON.stringify(accounts),before);
  assert.equal(fs.readFileSync(filename,'utf8'),'opaque, unparsable, DO_NOT_COPY');
  const proxyOnly=await discover(['proxy'],accounts,paths);
  assert.equal(proxyOnly.sources.t3,undefined);
  await assert.rejects(discover([],accounts,paths),/Choose/);
  await assert.rejects(discover(['..'],accounts,paths),/Choose/);
});

test('ambiguous proxy hints cannot merge workspaces or people on a team',()=>{
  const hints=[proxyProfile('codex-me@example.test-free.json'),t3Profile(profile('w2')),t3Profile(profile('w1'))];
  const saved=[account('w1'), account('w2')];
  for (const profiles of [hints,[...hints].reverse()]) {
    const rows=reconcile(profiles,saved);
    assert.equal(rows.length,3);
    const proxy=rows.find(r=>r.sources.proxy);
    assert.equal(proxy.ambiguous,true);
    assert.equal(proxy.savedId,null);
    assert.deepEqual(rows.filter(r=>r.savedId).map(r=>r.savedId).sort(),['w1','w2']);
  }
  assert.equal(reconcile([t3Profile(profile('w1','colleague@example.test'))],saved)[0].savedId,null);
  assert.equal(reconcile([t3Profile(profile('different'))],saved)[0].savedId,null);
  assert.equal(reconcile([hints[0]],[account('w1'),account('w1')])[0].ambiguous,true);
});

test('discovery ignores anonymous, disabled, malformed and unsupported entries',()=>{
  for (const f of ['codex.json','codex-xyz@example.test.lock','other-a@example.test.json',
    'codex-x+@invalid.json','../codex-email@example.com.json','codex-key.json'])assert.equal(proxyProfile(f),null);
  for(const o of [{...profile('x'),enabled:false},profile('x','invalid'),{driver:'codex',auth:{status:'logout',email:'a@example.org'}},null])assert.equal(t3Profile(o),null);
  assert.equal(proxyProfile('codex-813aab02-a+b@example.co.uk-business.json').email,'a+b@example.co.uk');
  assert.equal(proxyProfile('CLAUDE-user@example.test.json').provider,'claude');
  assert(sourcePaths({platform:'linux',home:'/test',env:{XDG_DATA_HOME:'/xdg'}}).proxy[0].includes('xdg'));
  assert(sourcePaths({platform:'win32',home:'/test',env:{APPDATA:'/roaming'}}).proxy[0].includes('roaming'));
});

'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {asset,headers} = require('../codex-account-manager/scripts/assets.cjs');
const {desktopLifecycle} = require('../codex-account-manager/scripts/desktop.cjs');
const {desktopPath} = require('../codex-account-manager/scripts/shell.cjs');
const {findBrowser,openRegular,buildPrivateCommand} = require('../codex-account-manager/scripts/private-browser.cjs');
const {liveSummary,signalSlots} = require('../codex-account-manager/web/live.js');
const {bridge} = require('./bridge.cjs');

test('packaged UI restricts methods, paths and origins and strips the sign-in capability', async t=>{
  const previous = global.fetch;
  t.after(()=>{global.fetch=previous;});
  let calls = 0;
  global.fetch = async (url,options)=>{
    calls++;
    assert.equal(options.headers.Authorization,'Bearer test-key');
    assert.equal(options.redirect,'error');
    assert(url.startsWith('http://127.0.0.1:8123/api/'));
    return Response.json({authUrl:'sensitive',login:{status:'waiting',authUrl:'sensitive'}});
  };
  const handle = bridge({asset,headers,service:()=>({origin:'http://127.0.0.1:8123',token:'test-key'})});
  const get = path=>handle(new Request('account://studio'+path));
  assert.equal((await get('/')).status,200);
  assert.equal((await get('/assets/relay.glb')).headers.get('Content-Type'),'model/gltf-binary');
  assert.equal((await get('/../scripts/manager.cjs')).status,404);
  assert.equal((await get('/api/connect')).status,405);
  assert.equal((await get('/api/login/open')).status,405);
  assert.equal((await handle(new Request('account://other/api/state'))).status,403);
  assert.equal((await handle(new Request('account://studio/api/save',{method:'POST',body:'{}'}))).status,405);
  const r = await get('/api/state');
  assert.equal(r.status,200);
  assert.deepEqual(await r.json(),{login:{status:'waiting'}});
  assert.equal(calls,1);
});

test('desktop path never picks the legacy launcher',()=>{
  const opts={home:'/home/fixture',platform:'darwin',env:{}};
  assert.equal(desktopPath({...opts,exists:p=>p.endsWith('/MacOS/AccountManager')}),undefined);
  assert(desktopPath({...opts,exists:p=>p.endsWith('MacOS'+require('node:path').sep+'Codex Account Manager')}));
});

test('manual switching requires Codex and ChatGPT to be closed and refuses unknown process state', async()=>{
  for(const [platform,stdout] of [['win32','"Codex.exe","123","Console"'],['linux','/bin/codex\nother']]){
    const running=desktopLifecycle(platform, async()=>({stdout}));
    assert(running.manual);
    await assert.rejects(running.quitApp(),/Close ChatGPT/);
    await assert.rejects(desktopLifecycle(platform,async()=>{throw Error();}).quitApp(),/Could not check/);
    await desktopLifecycle(platform,async()=>({stdout:'other'})).quitApp();
  }
});

test('Linux and Windows use native commands with a single trusted sign-in URL', async()=>{
  const url='https://auth.openai.com/authorize?code_challenge=fixture&state=abc';
  const env={ProgramFiles:'C:\\Apps'};
  const edge=findBrowser({platform:'win32',env,exists:p=>p.endsWith('msedge.exe')});
  assert.equal(edge.name,'Microsoft Edge');
  const command=buildPrivateCommand(edge,url,'private profile','win32');
  assert.equal(command.command,edge.app);
  assert.equal(command.args[1],'--inprivate');
  assert.equal(command.args.at(-1),url);
  const firefox=findBrowser({platform:'linux',env:{},exists:p=>p.endsWith('firefox')});
  assert.deepEqual(buildPrivateCommand(firefox,url,null,'linux').args,['-private-window',url]);
  const calls=[];
  for(const platform of ['win32','linux']) {
    const options={platform,runner:async(...a)=>calls.push(a)};
    assert.equal((await openRegular(url,options)).opened,true);
    assert.equal((await openRegular('https://auth.openai.com.evil.example/',options)).opened,false);
    assert.equal((await openRegular('https://user@auth.openai.com/',options)).opened,false);
  }
  assert.deepEqual(calls.map(c=>c[0]),['rundll32.exe','xdg-open']);
  assert(calls.every(c=>c[1].at(-1)===url));
});

function session(id, status, tokens, cost, provider='codex') {
  return {id,status,provider,updatedAt:995,activity:[tokens],usage:{tokens:{total_tokens:tokens,cached_input_tokens:20},
    cost,requests:1,unpricedRequests:cost==null?1:0}};
}
test('active lights retain identity across reordering and make room for a focused session',()=>{
  const first=signalSlots([],['a','b','c'],null);
  assert.deepEqual(first.slice(0,3),['a','b','c']);
  const next=signalSlots(first,['c','a'],null);
  assert.deepEqual(next.slice(0,3),['a',null,'c']);
  const crowded=signalSlots(next,['c','d','a','e','f','g','h','i','j','k'],'j');
  assert.deepEqual(crowded,['a','d','c','e','f','g','h','j']);
  assert.deepEqual(signalSlots(crowded,[],null),Array(8).fill(null));
});
test('session scope, ordering and recent activity reflect live counters, with stale snapshots suppressed',()=>{
  const sessions=[session('s1','active',110,.12),session('s2','finished',1000,null),session('s3','recent',100,.2,'opencode')];
  const snapshot={sessions,scannedAt:1000};
  const all=liveSummary(snapshot,{now:1010});
  assert.deepEqual(all.rows.map(r=>r.id),['s1','s2','s3']);
  assert.equal(all.globalActive,1);
  assert.equal(all.recent,1210);
  assert.equal(all.total,1210);
  assert.equal(all.cached,60);
  assert.equal(all.cost,.32);
  assert.equal(all.unpriced,1);
  assert.equal(liveSummary(snapshot,{now:1010,sort:'tokens'}).rows[0].id,'s2');
  assert.equal(liveSummary(snapshot,{now:1010,onlyActive:true}).recent,110);
  assert.equal(liveSummary(snapshot,{now:1010,tool:'opencode'}).active.length,0);
  assert.equal(liveSummary(snapshot,{now:1040}).recent,0);
  assert.equal(liveSummary(snapshot,{now:1040}).globalActive,0);
  assert.equal(liveSummary({...snapshot,error:'offline'},{now:1010}).globalActive,0);
  assert.equal(liveSummary({...snapshot,scannedAt:1200},{now:1200}).globalActive,0);
});

test('a busy recorder cannot become a duplicate, and an unrecognized service gets no capability',async t=>{
  const {running}=require('../codex-account-manager/scripts/service.cjs');
  const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'relay-lookup-'));
  const previous=global.fetch;
  t.after(()=>{global.fetch=previous;fs.rmSync(root,{recursive:true,force:true});});
  fs.writeFileSync(path.join(root,'dashboard.json'),JSON.stringify({
    origin:'http://127.0.0.1:8123',pid:process.pid,token:'a'.repeat(64),
  }));
  let calls=0;
  global.fetch=async (url,options)=>{
    calls++;
    assert(url.endsWith('/api/health'));
    assert.equal(options.headers,undefined);
    return Response.json({app:'other'});
  };
  assert.equal(await running(root),null);
  assert.equal(calls,1);
  global.fetch=async ()=>{throw Error('timeout');};
  await assert.rejects(running(root),/still running/);
  global.fetch=async url=>url.endsWith('health')?Response.json({app:'codex-account-manager'}):Response.json({version:2});
  assert.equal((await running(root)).version,2);
});

test('the installed app uses a fresh runtime environment for external applications',t=>{
  const {externalEnvironment}=require('../codex-account-manager/scripts/shell.cjs');
  const old=process.env.ELECTRON_RUN_AS_NODE;
  t.after(()=>{if(old===undefined)delete process.env.ELECTRON_RUN_AS_NODE;else process.env.ELECTRON_RUN_AS_NODE=old;});
  process.env.ELECTRON_RUN_AS_NODE='1';
  const env=externalEnvironment();
  assert.equal(env.ELECTRON_RUN_AS_NODE,undefined);
  assert.equal(env.CODEX_ACCOUNT_PYTHON,undefined);
  assert.equal(process.env.ELECTRON_RUN_AS_NODE,'1');
});

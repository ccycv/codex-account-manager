'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const {serve} = require('../scripts/server.cjs');
const {Manager} = require('../scripts/manager.cjs');
const {sourcePaths} = require('../scripts/discovery.cjs');
const {resolveSessionAccounts, sessionReader, routePaths, matchingCommand} = require('../scripts/session-accounts.cjs');

const at = 1800000000;
const saved = (id, reset, email=id+'@example.test', space=id) => ({
  id, identity:{email}, usage:{accountId:space, checkedAt:new Date(at*1000).toISOString(),
    buckets:[{id:'codex',secondary:{windowDurationMins:10080, resetsAt:reset}}]},
});
const accounts = [saved('a',at+300), saved('b',at+450)];
const session = {id:'test', provider:'codex', creator:'a', accountId:null, turnStartedAt:at-120,
  requestAt:at, usage:{requests:3, tokens:{total_tokens:1450}, cost:.018}};
const one = (data={}, match={}, saved=accounts) =>
  resolveSessionAccounts({sessions:[{...session,...data}]},saved,match).sessions[0];

test('only explicit local opt-ins enable matching, shared between the CLI and authenticated dashboard', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'matching-test-'));
  const manager = new Manager({root, codexHome:path.join(root,'codex'), trackLocal:false});
  const app = await serve({manager, trackLocal:false});
  t.after(() => {
    app.server.closeAllConnections();
    app.server.close();
    fs.rmSync(root,{recursive:true,force:true});
  });
  const headers = {Authorization:'Bearer '+app.token, 'Content-Type':'application/json'};
  const post = (body, extra={}) => fetch(app.origin+'/api/matching',
    {method:'POST',headers:{...headers,...extra},body:JSON.stringify(body)});
  const get = async () => (await fetch(app.origin+'/api/sessions?matching=1', {headers})).json();
  const file = path.join(root,'session-matching.json');
  const off = {t3:false,proxy:false};
  assert.deepEqual((await get()).preferences,off);
  assert.equal((await post({proxy:true},{Authorization:''})).status,401);
  assert.equal((await post({proxy:true},{Origin:'https://example.test'})).status,403);
  for (const bad of [null, {}, [], {proxy:'yes'}, {t3:true,path:'/other'}]) {
    assert.equal((await post(bad)).status,400);
  }
  assert(!fs.existsSync(file));
  assert.throws(()=>matchingCommand(manager,['on']),/Usage/);
  assert.deepEqual(matchingCommand(manager,['both']),{t3:true,proxy:true});
  assert.deepEqual((await get()).preferences,{t3:true,proxy:true});
  assert.deepEqual(await (await post({t3:false})).json(),{t3:false,proxy:true});
  assert.deepEqual(matchingCommand(manager,[]),{t3:false,proxy:true});
  if(process.platform!=='win32')assert.equal(fs.statSync(file).mode&0o777,0o600);
  fs.writeFileSync(file,'incomplete');
  assert.deepEqual((await get()).preferences,off);
  assert.deepEqual(matchingCommand(manager,['t3']),{t3:true,proxy:false});
  assert.deepEqual(matchingCommand(manager,['off']),off);
  assert.deepEqual((await get()).preferences,off);
  assert(!fs.existsSync(manager.dbPath));
});

test('the creator and the selected login alone never identify a request', () => {
  const unknown=one({status:'active'});
  assert.equal(unknown.attribution.source,'unknown');
  assert.equal(unknown.attribution.creatorId,'a');
  assert.equal(unknown.accountId,null);
  assert.equal(one({requestAt:null,status:'active'}).attribution.reason,'pending');
  assert.equal(one({pendingBytes:12}).attribution.reason,'importing');
  assert.equal(one({provider:'opencode'}).attribution.reason,'unsupported');
  const observed=one({accountId:'account:a', requestAccount:'account:b'});
  assert.equal(observed.attribution.savedId,'b');
  assert.equal(observed.attribution.creatorId,'a');
  assert.equal(observed.accountId,'account:b');
  assert.equal(observed.attribution.source,'request');
  assert.equal(one({accountId:'account:b'}).attribution.source,'turn');
  const prior=one({lastObserved:[at-30,'account:a']});
  assert.equal(prior.attribution.source,'previous');
  assert.equal(prior.attribution.observedAt,at-30);
  assert.equal(prior.accountId,null);
  assert(!Object.hasOwn(prior,'lastObserved'));
  const old=one({accountId:'account:removed'});
  assert.equal(old.accountId,'account:removed');
  assert.equal(old.attribution.savedId,undefined);
});

test('one weekly Codex reset can be a hint only within its window', () => {
  const weeklyReset=at+451;
  const guess=one({weeklyReset});
  assert.equal(guess.attribution.source,'quota');
  assert.equal(guess.attribution.savedId,'b');
  assert.equal(guess.accountId,null);
  assert(!Object.hasOwn(guess,'weeklyReset'));
  assert.equal(one({weeklyReset:at+452}).attribution.source,'unknown');
  for(const requestAt of [null,weeklyReset+1,weeklyReset-604801]){
    assert.equal(one({weeklyReset,requestAt}).attribution.source,'unknown');
  }
  for(const change of [{checkedAt:'invalid'}, {checkedAt:'2020-01-02T03:04:05Z'},
      {buckets:[{id:'premium',primary:{windowDurationMins:10080,resetsAt:weeklyReset}}]},
      {buckets:[{id:'codex',primary:{windowDurationMins:300,resetsAt:weeklyReset}}]}]){
    const a=saved('b',weeklyReset); Object.assign(a.usage,change);
    assert.equal(one({weeklyReset},{},[a]).attribution.source,'unknown');
  }
  const both=one({weeklyReset},{},[saved('a',weeklyReset),...accounts.slice(1)]);
  assert.equal(both.attribution.reason,'ambiguous');
  assert.equal(both.attribution.savedId,undefined);
  const conflict=one({weeklyReset,accountId:'account:a'});
  assert.equal(conflict.attribution.source,'conflict');
  assert.equal(conflict.accountId,null);
  assert.equal(conflict.attribution.quotaId,'b');
  const shared=one({accountId:'account:a'}, {}, [saved('a',at+300),saved('c',at+340,'c@example.test','a')]);
  assert.equal(shared.attribution.reason,'ambiguous');
  assert.equal(shared.attribution.creatorId,undefined);
  assert.equal(shared.accountId,null);
});

test('a T3 route suppresses the desktop login and keeps a reconnected profile separate', () => {
  const profiles=[{provider:'codex',instance:'codex_2',workspace:'b',email:'b@example.test',checkedAt:at*1000}];
  const match={routes:{0:{t3:'codex_2'}},profiles,status:{t3:'ready'}};
  const data={accountId:'account:b', requestAccount:'account:b', localLogin:true};
  const row=one(data,match);
  assert.equal(row.attribution.source,'unknown');
  assert.equal(row.accountId,null);
  assert.equal(row.attribution.cached.id,'b');
  assert(!row.attribution.history);
  assert(one(data).attribution.history);
  assert.equal(one({...data,fromT3:true}).accountId,null);
  assert.equal(one(data,{routes:{0:{t3:null}}}).attribution.reason,'ambiguous');
  const guessed=one({...data,weeklyReset:at+300},match);
  assert.equal(guessed.attribution.savedId,'a');
  assert.equal(guessed.attribution.source,'quota');
  assert(!/example\.test|codex_2|requestAccount|"creator"/.test(JSON.stringify(guessed)));
});

test('proxy results choose only a unique saved identity and keep raw request data private', () => {
  const proxy = {provider:'easycli',request:[at,'model',900,10,5,0,3,910]};
  const match = source => ({status:{proxy:'ready'},routes:{0:{t3:'codex_easycli',proxy:{source}}}});
  const found=one(proxy,match('B@Example.test'));
  assert.equal(found.accountId,'account:b');
  assert.equal(found.attribution.source,'proxy');
  assert.equal(found.attribution.savedId,'b');
  assert.equal(found.attribution.t3,true);
  assert.equal(found.attribution.history,true);
  assert(!one(proxy).attribution.history);
  assert(!/example\.test|codex_easycli|"request"|\"creator\"/.test(JSON.stringify(found)));
  const other=one(proxy,match('new@example.test'));
  assert.equal(other.attribution.externalEmail,'new@example.test');
  assert.equal(other.accountId,null);
  const duplicate=one(proxy,match('a@example.test'),[...accounts,saved('c',at+80,'a@example.test')]);
  assert.equal(duplicate.attribution.reason,'workspace');
  assert.equal(duplicate.attribution.savedId,undefined);
  const claude=one({...proxy,provider:'claude-code',accountId:'claude:Work'},match('a@example.test'));
  assert.equal(claude.attribution.savedId,undefined);
  assert.equal(claude.attribution.externalEmail,'a@example.test');
  assert.equal(claude.accountId,'claude:Work');
  assert.equal(one(proxy,match('DO_NOT_DISCLOSE')).attribution.reason,'unmatched');
  assert.equal(one(proxy).attribution.reason,'disabled');
  assert.equal(one(proxy,{routes:{0:{proxy:{ambiguous:true}}}}).attribution.reason,'ambiguous');
  assert.equal(one(proxy,{status:{proxy:'missing'}}).attribution.reason,'unavailable');
});

test('separate source choices and account changes never mutate the original or its counters',async () => {
  const snapshot={scannedAt:at,sessions:[{...session,provider:'easycli',request:[at,'model',10,1,1,0,0,11]}]};
  const before=JSON.stringify(snapshot);
  const db={activeId:'a',accounts};
  let calls=0;
  const read=sessionReader({db:()=>db},async (s,flags)=>{
    calls++;
    return {routes:{0:{...(flags.t3?{t3:'codex'}:{}), ...(flags.proxy?{proxy:{source:'b@example.test'}}:{})}}};
  });
  const off={t3:false,proxy:false}, both={t3:true,proxy:true};
  const baseline=await read(snapshot,off);
  assert.equal(calls,0);
  const [first,second]=await Promise.all([read(snapshot,both),read(snapshot,both)]);
  assert.equal(calls,1);
  assert.deepEqual(first,second);
  assert.equal(first.sessions[0].attribution.savedId,'b');
  assert.deepEqual(first.sessions[0].usage,baseline.sessions[0].usage);
  assert.equal((await read(snapshot,{...off,t3:true})).sessions[0].accountId,null);
  assert.deepEqual(await read(snapshot,off),baseline);
  db.accounts=[];
  assert.equal((await read(snapshot,both)).sessions[0].attribution.savedId,undefined);
  assert.equal(calls,2);
  await read({...snapshot},both);
  assert.equal(calls,3);
  assert.equal(JSON.stringify(snapshot),before);
});

test('matching uses the platform data folder or an explicit absolute usage DB, never the OAuth path', () => {
  for (const [platform,base] of [['darwin','Library/Application Support'],['win32','AppData/Roaming'],['linux','.local/share']]){
    const home=path.resolve('fixture-home');
    const paths=sourcePaths({home,platform,env:{}});
    assert.equal(routePaths(paths,{}).proxy,path.join(home,base,'com.cpa.gui','usage-records','usage.db'));
    assert.equal(routePaths(paths,{CODEX_ACCOUNT_PROXY_USAGE_DB:'relative.db'}).proxy,routePaths(paths,{}).proxy);
    assert.equal(routePaths(paths,{CODEX_ACCOUNT_PROXY_USAGE_DB:path.resolve('custom.db')}).proxy,path.resolve('custom.db'));
  }
});

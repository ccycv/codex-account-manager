'use strict';
// Run with node so Playwright can attach to Electron's main process and native window.
const {_electron} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const {setTimeout: wait} = require('node:timers/promises');
const {normalizeUsage} = require('../codex-account-manager/scripts/manager.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-smoke-'));
const root = path.join(tmp, 'vault');
const home = path.join(tmp, '.codex');
const proxy = path.join(tmp, 'oauth');
const usageDB = path.join(tmp,'proxy-usage.db');
const output = process.env.SMOKE_OUTPUT;
const executablePath = process.env.SMOKE_APP;
const now = Date.now();
const iso = offset => new Date(now + offset * 1000).toISOString();
function write(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive:true});
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}
function fixture() {
  const accounts = ['Personal', 'Studio', 'Research', 'Backup'].map((label, index) => {
    const id = randomUUID();
    write(path.join(root, 'accounts', id, 'auth.json'), 'simulated-' + index);
    if (index === 1) write(path.join(home, 'auth.json'), 'simulated-' + index);
    return {id, label, status:'ready', identity:{type:'chatgpt', email:label.toLowerCase()+'@example.test', planType:'pro'},
      usage:normalizeUsage({accountId:'user-' + index, rateLimits:{planType:index === 3 ? 'plus' : 'pro',
        primary:{usedPercent:[58,22,88,100][index],windowDurationMins:10080,resetsAt:now/1000+86400*(index+1)}},
        rateLimitResetCredits:{availableCount:[1,0,2,0][index]}})};
  });
  write(path.join(root, 'accounts.json'), {accounts,activeId:accounts[1].id});
  for (const suffix of ['', '_2']) {
    write(path.join(tmp,'.t3/caches/codex'+suffix+'.json'), {driver:'codex',instanceId:'codex'+suffix,enabled:true,checkedAt:iso(-20),
      auth:{status:'authenticated',workspaceId:'user-1',email:'studio@example.test'}});
  }
  write(path.join(proxy,'codex-1234abcd-studio@example.test-pro.json'), 'never read');
  write(path.join(proxy,'codex-1234abcd-new@example.test-pro.json'), 'never read');
  write(path.join(proxy,'claude-1234abcd-studio@example.test.json'), 'never read');
  fs.mkdirSync(path.join(tmp,'.t3/userdata'),{recursive:true});
  const t3 = new DatabaseSync(path.join(tmp,'.t3/userdata/statev2.sqlite'));
  t3.exec('CREATE TABLE orchestration_v2_projection_provider_threads(driver,provider_instance_id,payload_json)');
  for (const [id,instance] of [['demo-1','codex_easycli'],['demo-2','codex_2']]) {
    t3.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES('codex',?,?)")
      .run(instance,JSON.stringify({nativeThreadRef:{nativeId:id,driver:'codex',strength:'strong'}}));
  }
  t3.close();
  const records = new DatabaseSync(usageDB);
  records.exec(`CREATE TABLE usage_events(id INTEGER PRIMARY KEY,provider,auth_type,failed,canceled,
    timestamp_ms,latency_ms,source,model,input_tokens,output_tokens,cache_read_tokens,
    cache_creation_tokens,reasoning_tokens,total_tokens)`);
  for (let i=0;i<8;i++) {
    const provider = [1,3].includes(i) ? 'easycli' : 'openai';
    const model = ['gpt-6.3-astra','gpt-5.6-sol','gpt-6-astra'][i%3];
    const title = ['Sync deployment notes','Audit account indexing','Build navigation shell','Prepare release checklist',
      'Fix date offsets','Tune query performance','Compile desktop bundle','Import archived records'][i];
    const events = [];
    const start = i<3 ? -310 : -450-i*100;
    const turn = 'turn-'+i;
    const add = (t,type,payload) => events.push(JSON.stringify({type,timestamp:iso(t),payload}));
    add(start,'session_meta',{id:'demo-'+i,model_provider:provider,cwd:'/test/'+title,
      creator_account_id:provider==='openai'?'user-3':null});
    add(start+1,'event_msg',{type:'task_started',turn_id:turn});
    add(start+2,'turn_context',{turn_id:turn,model,effort:['high','medium','xhigh'][i%3]});
    let total = 0;
    for (let n=0;n<28;n++) {
      if ((n+i)%5 === 1) continue;
      const input = (3+i)*(n*8737%30162+4000);
      const u = {input_tokens:input,cached_input_tokens:Math.floor(input*.7),output_tokens:n*238+420,
        reasoning_output_tokens:130,total_tokens:input+n*238+420};
      total += u.total_tokens;
      const completed=start+22+n*10;
      if (provider==='easycli') {
        add(completed-5,'token_usage_record',{thread_id:'demo-'+i,turn_id:turn,usage:u,model,
          thread_token_usage:{total_tokens:total}});
        records.prepare("INSERT INTO usage_events VALUES (NULL,'codex','oauth',0,0,?,1000,?,?,?,?,?,0,?,?)")
          .run(now+(completed-6)*1000, i===1?(n<10?'personal@example.test':'studio@example.test'):'external@example.test',model,
            input,u.output_tokens,u.cached_input_tokens,u.reasoning_output_tokens,u.total_tokens);
      }
      const rate_limits=provider==='openai' && i!==7 ? {limit_id:'codex',
        primary:{window_minutes:10080,resets_at:Math.floor(now/1000)+86400*((i%3)+1)}} : null;
      add(completed,'event_msg',{type:'token_count',rate_limits,info:{total_token_usage:{total_tokens:total},last_token_usage:u}});
    }
    if (i>=3) add(start+300,'event_msg',{type:'task_complete',turn_id:turn});
    const folder = provider==='easycli' ? path.join(tmp,'.codex-easycli') : home;
    write(path.join(folder, 'sessions', 'rollout-'+i+'.jsonl'), events.join('\n')+'\n');
  }
  records.close();
}

async function start() {
  const env = {...process.env, HOME:tmp, USERPROFILE:tmp, CODEX_ACCOUNT_MANAGER_HOME:root, CODEX_HOME:home,
    CODEX_ACCOUNT_PROXY_DIR:proxy, CODEX_ACCOUNT_PROXY_USAGE_DB:usageDB, CODEX_ACCOUNT_CLAUDE_HOME:path.join(tmp,'.claude'),
    CODEX_ACCOUNT_BINARY:path.join(tmp,'no-codex'), APPDATA:path.join(tmp,'appdata'),
    XDG_CONFIG_HOME:path.join(tmp, 'config'), XDG_DATA_HOME:path.join(tmp,'share')};
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const args = ['--user-data-dir='+path.join(tmp,'desktop')];
  if (!executablePath) args.push(path.resolve(__dirname, '..'));
  const app = await _electron.launch({executablePath, args, env, timeout:25000});
  return app;
}

async function smoke() {
  fixture();
  let app;
  const failures = [];
  try {
    app = await start();
    const page = await app.firstWindow({timeout:18000});
    page.setDefaultTimeout(10000);
    page.on('pageerror', e => {failures.push(e.message);console.error('UI error', e.message.slice(0,200));});
    page.on('console', m => {if (['warning','error'].includes(m.type())) console.log(m.type(), m.text().slice(0,190));});
    await page.waitForURL('account://studio/', {waitUntil:'load'});
    assert.equal(new URL(page.url()).protocol, 'account:');
    assert.equal(new URL(page.url()).hash, '');
    if (process.env.SMOKE_FALLBACK) {
      // Electron can ignore Chromium GPU flags or use a software renderer.
      // Simulate a device that cannot create a WebGL context, in this window only.
      await page.addInitScript(() => {
        const get = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function(type, ...args) {
          return type.includes('webgl') ? null : get.call(this, type, ...args);
        };
      });
      await page.reload({waitUntil:'domcontentloaded'});
    }
    const window = await app.browserWindow(page);
    const resize = (width,height) => window.evaluate((w, size) => w.setContentSize(...size), [width,height]);
    const capture = async name => {
      if (!output) return;
      fs.mkdirSync(output, {recursive:true});
      await page.screenshot({path:path.join(output, name+'.png'),scale:'css'});
    };
    await resize(1440,920);
    await page.waitForSelector('#session-rows tr.active');
    await page.waitForSelector('#scene.ready, #scene[data-fallback]');
    await wait(450);
    const read = selector => page.locator(selector).textContent();
    assert.equal(await read('#active-now'), '3');
    assert.equal(await page.locator('.live-table tbody tr').count(),8);
    const before = await read('#session-metrics');
    assert.match(await read('#session-rows'),/Unassigned · EasyCLI/);
    await page.click('#account-matching');
    assert.equal(await page.locator('#match-t3').isChecked(),false);
    assert.equal(await page.locator('#match-proxy').isChecked(),false);
    await page.check('#match-t3');
    await page.waitForSelector('#match-status-t3:has-text("2 threads linked")');
    assert.match(await read('#session-rows'),/Unassigned · T3 → EasyCLI/);
    await page.check('#match-proxy');
    await page.waitForSelector('#match-status-proxy:has-text("2 requests linked")');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,'session-matching.json'))),{t3:true,proxy:true});
    assert.equal(await read('#session-metrics'),before);
    await capture('matching');
    await page.click('#matching-done');
    assert.match(await read('#session-rows'),/Account 2 · T3 → EasyCLI/);
    assert.match(await read('#session-rows'),/Likely Account 3 · T3 → Codex/);
    assert.match(await read('#session-rows'),/Proxy profile 1 · EasyCLI/);
    assert(!/example\.test/.test(await page.locator('#sessions-view').innerHTML()));
    await page.click('tr:has-text("Likely Account 3"):has-text("T3") .session-detail');
    assert.match(await read('.account-evidence'),/weekly reset/);
    assert.match(await read('.account-evidence'),/Thread created by Account 4/);
    assert.match(await read('.account-evidence'),/T3 profile at last check · Account 2/);
    assert(!/example\.test/.test(await read('#info-content')));
    await capture('evidence');
    await page.click('#info-close');
    await page.click('tr:has-text("Account 2 · T3 → EasyCLI") .session-detail');
    assert.match(await read('.account-evidence'),/CLI Proxy match/);
    await page.click('.proxy-history button');
    await page.waitForSelector('.proxy-history dl');
    const history=await read('.proxy-history');
    assert.match(history,/Account 1/);
    assert.match(history,/Account 2/);
    assert.match(history,/22 of 22 calls matched/);
    assert(!/example\.test/.test(history));
    await capture('proxy-history');
    await page.click('#info-close');
    await page.click('tr:has-text("Likely Account 1 · Codex") .session-detail');
    await page.click('.proxy-history button');
    await page.waitForSelector('.proxy-history dl');
    assert.match(await read('.proxy-history'),/0 of 22 calls matched/);
    assert.match(await read('.proxy-history'),/Unmatched/);
    await page.click('#info-close');
    await page.click('#account-matching');
    await page.uncheck('#match-proxy');
    await page.waitForSelector('#match-status-t3:has-text("2 threads linked")');
    assert(!/Proxy profile|Account 2 · T3 → EasyCLI/.test(await read('#session-rows')));
    assert.equal(await page.evaluate(async () => (await fetch('/api/sessions?history=demo-1')).status), 400);
    assert.equal(await page.evaluate(async () => (await fetch('/api/sessions?matching=1&proxy=1&history=demo-1')).status), 400);
    await page.check('#match-proxy');
    await page.waitForSelector('#match-status-proxy:has-text("2 requests linked")');
    await page.click('#matching-done');
    await capture('live');
    console.log('T3 and CLI Proxy opt-in, independent matches, screenshot privacy and unchanged totals passed.');
    if (process.env.SMOKE_FALLBACK) {
      assert.equal(await page.locator('#scene[data-fallback] img').isVisible(), true);
      assert.equal(await page.locator('#live-pause').isVisible(), false);
      await page.click('#next-signal');
      await page.click('.focus-name');
      assert.match(await read('#info-content'), /Latest turn/);
      await page.click('#info-close');
      console.log('WebGL-disabled desktop fallback passed.');
      return;
    }
    assert.equal(await page.locator('#scene.ready canvas').count(),1);
    const art = page.locator('#scene canvas');
    const frame = async () => {
      const area = await art.boundingBox();
      return page.screenshot({clip:{x:Math.floor(area.x+area.width*.4), y:Math.floor(area.y+area.height*.1),
        width:Math.floor(area.width*.2), height:Math.floor(area.height*.8)},scale:'css'});
    };
    const early = await frame();
    await wait(340);
    assert(!early.equals(await frame()), 'Station should animate');
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.waitForFunction(()=>document.querySelector('#live-pause').disabled);
    // Let the compositor present the last GPU frame queued before the media
    // query switched. The following two captures must then match exactly.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const still = await frame();
    await wait(240);
    assert(still.equals(await frame()), 'Reduced motion must hold the scene still');
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.waitForFunction(()=>!document.querySelector('#live-pause').disabled);
    assert.equal(await page.evaluate(() => typeof require),'undefined');
    assert.equal(await page.evaluate(() => typeof process),'undefined');
    assert.equal(await page.evaluate(() => sessionStorage.getItem('account-manager-token')), null);
    console.log('Testing expected 404 and 405 responses for blocked requests');
    assert.equal(await page.evaluate(async () => (await fetch('/scripts/manager.cjs')).status), 404);
    assert.equal(await page.evaluate(async () => (await fetch('/api/unsupported')).status), 405);
    assert(!/example\.test/.test(await page.locator('body').innerText()));
    const prior = await read('.focus-name');
    await page.click('#next-signal');
    assert.notEqual(await read('.focus-name'), prior);
    await page.click('.focus-name');
    assert.match(await read('#info-content'), /Reasoning output/);
    await page.click('#info-close');
    await page.click('#sessions-active');
    assert.equal(await page.locator('#session-rows tr').count(),3);
    await page.selectOption('#tool-filter','easycli');
    assert.equal(await read('#active-now'),'1');
    await page.selectOption('#tool-filter','all');
    await page.click('#sessions-recent');
    await page.click('#live-expand');
    await wait(250);
    await capture('expanded');
    await page.keyboard.press('Escape');
    await resize(992,680);
    await wait(350);
    await capture('compact');
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert(await page.locator('.session-caption span:first-child').evaluateAll(nodes =>
      nodes.every(el => el.scrollWidth <= el.clientWidth)));
    await resize(1360,890);
    await page.click('#live-pause');
    await page.click('#sort-tokens');
    const first = await page.locator('#session-rows tr').first().getAttribute('class');
    assert(!first.includes('active'));
    await page.click('#discover-nav');
    assert.equal(await page.locator('#scan-t3').isChecked(),false);
    await page.check('#scan-t3');
    await page.waitForSelector('.match');
    assert.equal(await page.locator('.match').count(),1);
    await page.check('#scan-proxy');
    await page.waitForFunction(() => document.querySelectorAll('.match').length === 3);
    assert.equal(await read('#discovered-count'),'3 identities · 1 saved');
    assert(!/example\.test/.test(await page.locator('body').innerText()));
    await capture('discover');
    await page.click('#privacy');
    assert.match(await read('#matches'),/studio@example\.test/);
    await page.click('.match button:has-text("View")');
    assert.equal(await read('#selected-name'),'Studio');
    await capture('accounts');
    await page.click('#connect');
    assert.equal(await page.locator('#browser-mode').inputValue(), 'private');
    await page.click('#form-cancel');
    await page.click('#usage-nav');
    await page.waitForFunction(() => /[0-9]/.test(document.querySelector('#u-total').textContent));
    await capture('usage');
    await page.click('#live-nav');
    await page.waitForSelector('tr:has-text("Studio · T3 → EasyCLI")');
    assert.match(await read('#session-rows'),/external@example\.test/);
    await page.click('#sort-active');
    await page.click('#live-pause');
    await wait(400);
    await capture('unmasked');
    const record = JSON.parse(fs.readFileSync(path.join(root,'live-sessions.json'))).sessions.find(s => s.id === 'demo-2');
    const initialCalls = Number((await read('#session-metrics div:nth-child(3) strong')).replace(/\D/g,''));
    const log = path.join(home,'sessions','rollout-2.jsonl');
    const last = {input_tokens:239100,cached_input_tokens:229100,output_tokens:1900,total_tokens:241000};
    const payload={type:'token_count',info:{total_token_usage:{total_tokens:record.usage.tokens.total_tokens+last.total_tokens},last_token_usage:last}};
    const event = data=>JSON.stringify({type:'event_msg',timestamp:new Date().toISOString(),payload:data})+'\n';
    const fresh = event(payload);
    fs.appendFileSync(log, fresh+fresh);
    await page.waitForFunction(expected => Number(document.querySelector('#session-metrics div:nth-child(3) strong')
      .textContent.replace(/\D/g,''))===expected, initialCalls+1, {timeout:18000});
    fs.appendFileSync(log, event({type:'task_complete',turn_id:'turn-2'}));
    await page.waitForFunction(()=>document.querySelector('#active-now').textContent==='2',null,{timeout:18000});
    assert.equal(Number((await read('#session-metrics div:nth-child(3) strong')).replace(/\D/g,'')),initialCalls+1);
    console.log('New request + replay counted once, then completed turn dropped active count to 2.');
    await page.click('#privacy');
    await page.click('#sort-tokens');
    await page.click('#live-pause');
    const d = JSON.parse(fs.readFileSync(path.join(root,'dashboard.json')));
    await app.close();
    app = await start();
    const next = await app.firstWindow({timeout:18000});
    await next.waitForSelector('#session-rows tr.active');
    assert.equal(await next.locator('#sort-tokens').getAttribute('aria-pressed'),'true');
    assert.equal(await next.locator('#live-pause').getAttribute('aria-pressed'),'true');
    assert.equal(await next.locator('#privacy').getAttribute('aria-pressed'),'true');
    await next.waitForSelector('tr:has-text("Account 2 · T3 → EasyCLI")');
    assert.equal(await next.locator('#match-proxy').isChecked(),true);
    assert.equal(await next.locator('#match-t3').isChecked(),true);
    assert(!/example\.test/.test(await next.locator('#sessions-view').innerHTML()));
    assert.equal(JSON.parse(fs.readFileSync(path.join(root,'dashboard.json'))).pid, d.pid);
    assert.deepEqual(failures, []);
    console.log('Desktop checks passed. Single recorder, 3 active, 8 total, 5 profile references grouped into 3 identities.');
  } finally {
    if (app) await app.close().catch(()=>{});
    const descriptor = path.join(root,'dashboard.json');
    if (fs.existsSync(descriptor)) {
      const d = JSON.parse(fs.readFileSync(descriptor));
      const r = await fetch(d.origin+'/api/state', {headers:{Authorization:'Bearer '+d.token}}).catch(()=>null);
      if (r?.ok && (await r.json()).accounts?.[0]?.identity?.email === 'personal@example.test') {
        process.kill(d.pid,'SIGTERM');
        await wait(550);
      }
    }
    if (fs.realpathSync(tmp).startsWith(path.join(fs.realpathSync(os.tmpdir()),'relay-smoke-'))) {
      fs.rmSync(tmp, {recursive:true,force:true,maxRetries:4});
    }
  }
}

smoke().catch(e=>{console.error(e.message.slice(0,700),e.stack?.split('\n').filter(l=>l.includes('smoke.cjs')).slice(-2)); process.exitCode=1;});

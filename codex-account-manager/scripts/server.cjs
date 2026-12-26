'use strict';
const {asset,headers}=require('./assets.cjs');
const {discover}=require('./discovery.cjs');
const path=require('node:path');
const http=require('node:http');
const {randomBytes,timingSafeEqual}=require('node:crypto');
const {Manager,atomic}=require('./manager.cjs');
const {desktopLifecycle,appPath}=require('./desktop.cjs');
const {startTracker}=require('./local-tracker.cjs');
const {startSessions}=require('./live-sessions.cjs');
const {sessionReader,sessionHistory,matchingSettings,setMatching}=require('./session-accounts.cjs');
const {startUsageIndex}=require('./usage-index.cjs');
const {openPrivate,openRegular}=require('./private-browser.cjs');

async function serve({manager=new Manager(),port=0,lifecycle=desktopLifecycle,trackLocal=true,openPrivateWindow=openPrivate,openRegularWindow=openRegular,usageIndex=null}={}) {
  const token=randomBytes(32).toString('hex'); let origin;
  let operation=null;
  let sessions=null,usage=usageIndex;
  const readSessions=sessionReader(manager);
  // Keep the chosen browser mode for this login, including retries.
  async function openSignIn() {
    const login=manager.login;
    if(!login?.authUrl || !['starting','waiting'].includes(login.status)) return {opened:false,reason:'No sign-in link is available.'};
    let opened;
    try {opened=login.browserMode==='regular' ? await openRegularWindow(login.authUrl) : await openPrivateWindow(login.authUrl,{profileDir:path.join(manager.root,'browser-profile')});}
    catch {opened={opened:false,reason:'The sign-in browser could not be opened.'};}
    if(manager.login===login) login.privateWindow=opened;
    return opened;
  }
  function json(res,status,data) {res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(data));}
  async function body(req) {
    let bytes=0,chunks=[];
    for await (const chunk of req) {bytes+=chunk.length;if(bytes>8192) throw new Error('Request is too large.');chunks.push(chunk);}
    try{return JSON.parse(Buffer.concat(chunks).toString()||'{}');}catch{throw new Error('Invalid request.');}
  }
  function auth(req) {
    const candidate=Buffer.from((req.headers.authorization||'').replace(/^Bearer /,''));const expected=Buffer.from(token);
    return candidate.length===expected.length && timingSafeEqual(candidate,expected);
  }
  const server=http.createServer(async(req,res)=>{
    for(const [key,value] of Object.entries(headers)) res.setHeader(key,value);
    if(req.headers.host!==new URL(origin).host) return json(res,403,{error:'Invalid host.'});
    let url;
    try {url=new URL(req.url,origin);} catch {return json(res,400,{error:'Invalid URL.'});}
    if(url.pathname==='/api/health' && req.method==='GET') return json(res,200,{ok:true,app:'codex-account-manager',version:2});
    if(url.pathname.startsWith('/api/')) {
      if(!auth(req)) return json(res,401,{error:'Open this dashboard from the Account Manager plugin.'});
      if(req.headers.origin && req.headers.origin!==origin) return json(res,403,{error:'Invalid origin.'});
      try {
        if(req.method==='GET' && url.pathname==='/api/sessions') {
          const preferences=matchingSettings(manager);
          const enabled=url.searchParams.get('matching')==='1' ? preferences : {t3:false,proxy:false};
          const snapshot=await readSessions(sessions?.state()||{sessions:[],loading:true},enabled);
          if(url.searchParams.has('history')) return json(res,200,await sessionHistory(manager,snapshot,url.searchParams.get('history')));
          return json(res,200,{...snapshot,preferences});
        }
        if(req.method==='GET' && url.pathname==='/api/usage') {
          if(!usage) return json(res,200,{loading:true});
          return json(res,200,await usage.query(Object.fromEntries(url.searchParams)));
        }
        if(req.method==='GET' && url.pathname==='/api/state') return json(res,200,{...manager.publicState(),operation,platform:process.platform,manualSwitch:process.platform!=='darwin'||!appPath(),version:2});
        if(req.method!=='POST') return json(res,405,{error:'Method not allowed.'});
        if(!String(req.headers['content-type']||'').startsWith('application/json')) return json(res,415,{error:'JSON required.'});
        const input=await body(req);let result;
        if(url.pathname==='/api/discover') return json(res,200,await discover(input.sources,manager.db().accounts));
        if(url.pathname==='/api/matching') return json(res,200,setMatching(manager,input));
        if(manager.login && ['starting','waiting','saving'].includes(manager.login.status) && !['/api/login/cancel','/api/login/open'].includes(url.pathname))
          throw new Error('Finish or cancel the account connection before starting another operation.');
        if(operation?.status==='running' && url.pathname!=='/api/login/cancel') throw new Error('An account operation is already running.');
        if(url.pathname==='/api/refresh') {
          operation={type:'refresh',status:'running'};
          manager.refresh(input.id).then(()=>operation={type:'refresh',status:'complete'})
            .catch(e=>operation={type:'refresh',status:'error',message:e.message});
          return json(res,202,{ok:true});
        }
        if(url.pathname==='/api/save') result=await manager.saveCurrent(input.label);
        else if(url.pathname==='/api/rename') result=await manager.renameAccount(input.id,input.label);
        else if(url.pathname==='/api/remove') result=await manager.removeAccount(input.id);
        else if(url.pathname==='/api/connect') {
          const browserMode=input.browserMode??'private';
          if(!['private','regular'].includes(browserMode)) throw new Error('Choose private or regular browser mode.');
          result=await manager.connect(input.label,input.id);
          if(manager.login) manager.login.browserMode=browserMode;
          result.privateWindow=await openSignIn();
        }
        else if(url.pathname==='/api/login/cancel') result=await manager.cancelLogin();
        else if(url.pathname==='/api/login/open') result=await openSignIn();
        else if(url.pathname==='/api/switch') {
          if(input.reopen!==true) throw new Error('Switching requires reopening the app.');
          const hooks=lifecycle(); operation={type:'switch',status:'running'};
          manager.switchAccount(input.id,hooks).then(r=>operation={type:'switch',status:'complete',message:r.message})
            .catch(e=>operation={type:'switch',status:'error',message:e.message});
          return json(res,202,{ok:true,message:'Checking the account before reopening the app.'});
        } else return json(res,404,{error:'Not found.'});
        return json(res,200,result);
      }catch(e){return json(res,400,{error:e.message});}
    }
    const file=req.method==='GET' && await asset(url.pathname);
    if(!file) return json(res,404,{error:'Not found.'});
    res.setHeader('Content-Type',file.type);
    res.end(file.body);
  });
  server.requestTimeout=30000;server.headersTimeout=10000;
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
  origin=`http://127.0.0.1:${server.address().port}`;
  const url=origin+'/#'+token;
  atomic(path.join(manager.root,'dashboard.json'),JSON.stringify({pid:process.pid,url,origin,token,version:2}));
  if(trackLocal){const stop=startTracker(manager);server.once('close',stop);sessions=startSessions(manager);server.once('close',sessions.stop);usage=startUsageIndex(manager);server.once('close',usage.stop);}
  return {server,url,token,origin,manager};
}
if(require.main===module) serve({port:Number(process.env.CODEX_ACCOUNT_MANAGER_PORT)||0}).then(()=>{}).catch(()=>{process.stderr.write('Account dashboard could not start.\n');process.exitCode=1;});
module.exports={serve};

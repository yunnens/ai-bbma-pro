'use strict';
// AI BBMA PRO Telegram monitor 3.15 — confirmed entries only.
// Deploy beside the unmodified V2.6.1 index.html. Existing monitor.yml works.
// Default matches the dashboard's factory settings and the previous BTC monitor.
// To deliberately change these settings, edit CONFIG to match your dashboard.
// Browser localStorage is NOT shared with GitHub Actions.
const CONFIG = Object.freeze({
  symbol: 'BTC/USD', // optional: 'XAU/USD' (Biquote)
  clock: 'hfm',
  routeMode: 'minimum', // matches selected dashboard mode; experimental, backtest before use
  policy: {adaptive:true, balanced:true, maxDistance:2, session:'ny'},
  broker: {references:{}, policies:{}, policyVersion:201},
  goldClosures: '' // only independently verified dated UTC closure intervals
});
const fs=require('node:fs'), path=require('node:path'), vm=require('node:vm');
const crypto=require('node:crypto'), {spawnSync}=require('node:child_process');
const JOURNAL='bbma-v250-observations';
const STORAGE_KEYS=Object.freeze(['bbma-h260','bbma-v197-sunday-confirmations','bbma-v205-route-memory','bbma-v208-gold-native-archive',JOURNAL]);
const VERSION='3.15', ENGINE='2.6.1', BAR=300000, STATE='signal-state.json';
const ENGINE_SHA='7bb4b9116811dc0d2dea5758e0ae77f8d3da0065cc80fa9c5e8629e6ef6a276f';
const digest=x=>crypto.createHash('sha256').update(x).digest('hex');
const clone=x=>JSON.parse(JSON.stringify(x));
// Preserve matching V3.13 storage and alert reservations.
const key=c=>digest(JSON.stringify({engine:'2.5.0',config:c}));
const isObj=x=>!!x&&typeof x==='object'&&!Array.isArray(x);
function fail(code,detail,temporary=false){return Object.assign(new Error(detail),{code,temporary});}
function safe(e){return e&&typeof e.code==='string'&&typeof e.temporary==='boolean'?e:fail('INTERNAL','Unexpected monitor error. Review Actions logs; no new verified alert.');}
function summary(status,detail){
  const line='['+status+'] '+detail;
  console.log(line);
  if(process.env.GITHUB_STEP_SUMMARY)try{fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,'## AI BBMA monitor '+VERSION+'\n\n**'+status+'** — '+detail+'\n\n');}catch{}
}
function validateConfig(c){
  const p=c.policy,b=c.broker;
  if(!['BTC/USD','XAU/USD'].includes(c.symbol)||!['hfm','plus2','plus3','utc'].includes(c.clock)||!['multi','original','cisd','minimum'].includes(c.routeMode)||
     !isObj(p)||typeof p.adaptive!=='boolean'||typeof p.balanced!=='boolean'||(p.balanced&&!p.adaptive)||![1.5,2,3].includes(p.maxDistance)||!['ny','extended','btc247'].includes(p.session)||
     !isObj(b)||b.policyVersion!==201||!isObj(b.references)||!isObj(b.policies)||typeof c.goldClosures!=='string')
    throw fail('CONFIG','Invalid monitor settings.');
  for(const v of Object.values(b.policies))if(!['auto','require'].includes(v))throw fail('CONFIG','Invalid broker verification setting.');
  for(const v of Object.values(b.references))if(!isObj(v)||![v.t,v.o,v.h,v.l,v.c].every(Number.isFinite)||v.l<=0||v.h<Math.max(v.o,v.c)||v.l>Math.min(v.o,v.c))throw fail('CONFIG','Invalid HFM reference.');
}
function aligned(t){return Number.isSafeInteger(t)&&t>0&&t%BAR===0;}
function validPlan(p,c,confirmed=false){
  return isObj(p)&&p.symbol===c.symbol&&p.mode==='live'&&['A','B','C','E'].includes(p.routeId)&&[1,-1].includes(p.bias)&&
  aligned(p.armedAt)&&aligned(p.lastSeenAt)&&p.lastSeenAt>=p.armedAt&&
  [p.entry,p.sl,p.r,p.zl,p.zh,p.center,p.invalid].every(Number.isFinite)&&p.entry>0&&p.r>0&&p.zl>0&&p.zh>=p.zl&&
  p.bias*(p.entry-p.invalid)>0&&typeof p.route==='string'&&p.route.length<200&&
  isObj(p.policy)&&typeof p.policy.adaptive==='boolean'&&(!p.policy.adaptive||(Number.isFinite(p.atr)&&p.atr>0&&[1.5,2,3].includes(p.policy.maxDistance)))&&
  (p.routeId!=='E'||(['cisd','minimum'].includes(c.routeMode)&&isObj(p.cisd)&&p.cisd.level===p.entry&&aligned(p.cisd.legStart)&&aligned(p.cisd.legEnd)&&p.cisd.legStart<p.cisd.legEnd&&p.cisd.legEnd<=p.armedAt&&p.cisd.executionAt===p.confirmedAt&&p.armedAt===p.confirmedAt-BAR))&&
  (p.routeId==='A'||typeof p.episode==='string')&&(!confirmed||(aligned(p.confirmedAt)&&p.confirmedAt===p.lastSeenAt&&p.confirmedAt>p.armedAt&&Number.isFinite(p.confirmPrice)&&p.bias*(p.confirmPrice-p.entry)>0&&isObj(p.direction)&&p.direction.bias===p.bias&&isObj(p.direction.d)&&Number.isFinite(p.direction.d.price)&&p.bias*(p.confirmPrice-p.direction.d.price)>0));
}
function emptyEngine(){return {pendingSetup:null,currentConfirmation:null,rearmBlocked:false,lastCancelledAt:null,storage:{},cache:null};}
function readState(file,c) {
  if(!fs.existsSync(file))return {schema:3,config:key(c),engine:emptyEngine(),lastReserved:null};
  let x;
  try{x=JSON.parse(fs.readFileSync(file,'utf8'));}catch{throw fail('STATE_INVALID','Signal memory is unreadable; restore it instead of resetting.');}
  if(!isObj(x))throw fail('STATE_INVALID','Invalid signal memory.');
  if(x.schema!==3){
    if(x.schema!==undefined||!['WAIT','BUY WATCH','SELL WATCH','EARLY BUY READINESS','EARLY SELL READINESS'].includes(x.signal))throw fail('STATE_INVALID','Unknown previous signal memory format.');
    return {schema:3,config:key(c),engine:emptyEngine(),lastReserved:null}; // Never promote an old WATCH.
  }
  if(typeof x.config!=='string'||!isObj(x.engine)||!(x.lastReserved===null||isObj(x.lastReserved)&&aligned(x.lastReserved.at)&&typeof x.lastReserved.symbol==='string'&&['reserved','delivered','uncertain','rejected','expired'].includes(x.lastReserved.status)))throw fail('STATE_INVALID','Invalid confirmed monitor memory.');
  if(x.config!==key(c)){
    // Settings changed: discard pending setups and cached series, retain alert reservation watermark.
    return {schema:3,config:key(c),engine:emptyEngine(),lastReserved:x.lastReserved};
  }
  const e=x.engine;
  if(!isObj(e.storage)||typeof e.rearmBlocked!=='boolean'||!(e.lastCancelledAt===null||aligned(e.lastCancelledAt))||
     !(e.pendingSetup===null||validPlan(e.pendingSetup,c))||!(e.currentConfirmation===null||validPlan(e.currentConfirmation,c,true))||
     !(e.cache===null||isObj(e.cache)&&e.cache.symbol===c.symbol&&e.cache.clockMode===c.clock&&Number.isFinite(e.cache.at)&&['h','d','w','nativeH4','nativeD1','nativeErrors'].every(k=>Array.isArray(e.cache[k]))))
    throw fail('STATE_INVALID','Invalid engine memory. No order or alert issued.');
  for(const [k,v] of Object.entries(e.storage)){
    if(!STORAGE_KEYS.includes(k)||typeof v!=='string')throw fail('STATE_INVALID','Invalid engine storage.');
    let parsed;
    try{parsed=JSON.parse(v)}catch{throw fail('STATE_INVALID','Unreadable engine storage.')}
    if(k==='bbma-h260'){
      if(!Array.isArray(parsed)||parsed.length>120||!parsed.every(v=>isObj(v)&&aligned(v.at)&&typeof v.scope==='string'&&[1,-1].includes(v.side)&&Number.isFinite(v.price)&&isObj(v.moves)))throw fail('STATE_INVALID','Invalid recovery journal.');
    }else if(k===JOURNAL){
      if(!Array.isArray(parsed)||parsed.length>200||!parsed.every(item=>isObj(item)&&typeof item.scope==='string'&&Number.isFinite(item.at)&&typeof item.status==='string'&&typeof item.detail==='string'))
        throw fail('STATE_INVALID','Invalid research journal.');
    }else if(!isObj(parsed))throw fail('STATE_INVALID','Unreadable engine storage.');
  }
  return x;
}
function saveState(file,s){
  const bytes=JSON.stringify(s)+'\n';
  if(fs.existsSync(file)&&fs.readFileSync(file,'utf8')===bytes)return;
  fs.writeFileSync(file+'.tmp',bytes,{mode:0o600});
  fs.renameSync(file+'.tmp',file);
}
function loadEngine(file){
  let html;try{html=fs.readFileSync(file,'utf8').replace(/\r\n/g,'\n');}catch{throw fail('ENGINE_MISSING','Upload the original V2.6.1 dashboard index.html beside this monitor.');}
  const match=html.match(/<script>([\s\S]*?)<\/script>/);
  if(!match)throw fail('ENGINE_MISSING','Dashboard engine not found.');
  let src=match[1];
  // Pin the signal script rather than unrelated dashboard HTML/CSS.
  if(digest(src)!==ENGINE_SHA||!src.includes("const SIGNAL_ENGINE_VERSION='"+ENGINE+"';"))throw fail('ENGINE_MISMATCH','Dashboard signal engine does not match verified V2.6.1. Update both files together; no signal generated.');
  // Only suppress browser bootstrap, advisory background M1 and repeat timer.
  // All market loading, checks, setup selection, state transitions and confirmation code remain intact.
  for(const [a,b] of [
    ['initBroker();updateMarket();resetAnalysis();startLive();',''],
    [' mtfLoadM1(g,end);',' /* headless: optional M1 advisory omitted */'],
    ['timer=setTimeout(()=>refresh(g),60000)','timer=null']
  ]){
    if(src.split(a).length!==2)throw fail('ENGINE_MISMATCH','Unexpected dashboard startup code.');
    src=src.replace(a,b);
  }
  return src;
}
function runtime(source,c,engine,fetchFn,now){
  const storage={...engine.storage,
    'bbma-symbol':c.symbol,'bbma-v193-clock':c.clock,'bbma-v19-settings':JSON.stringify(c.policy),
    'bbma-v205-route-mode':c.routeMode,'bbma-v196-broker':JSON.stringify(c.broker),'bbma-v208-gold-verified-closures':c.goldClosures};
  const nodes=new Map();
  function node(id){
    if(!nodes.has(id)){
      const classes=new Set(['hidden']);
      nodes.set(id,{id,value:id==='symbol'?c.symbol:'',textContent:'',innerHTML:'',className:'',dataset:{},style:{},firstChild:{nodeValue:''},
        classList:{add(x){classes.add(x)},remove(x){classes.delete(x)},contains(x){return classes.has(x)},toggle(x,v){if(v===undefined)v=!classes.has(x);v?classes.add(x):classes.delete(x)}},
        setAttribute(){},addEventListener(){},querySelector(){return node('__query')},getBoundingClientRect(){return {width:0,height:0}},focus(){},scrollIntoView(){},scrollTop:0});
    }
    return nodes.get(id);
  }
  const fetchMarket=(url,options)=>{
    const u=new URL(url);
    if(u.protocol!=='https:'||!(['api.exchange.coinbase.com','api.biquote.io'].includes(u.hostname)||(u.hostname==='api.coinbase.com'&&u.pathname==='/api/v3/brokerage/market/products/BTC-USD/candles'&&(!options?.method||options.method==='GET')))||u.username||u.password)throw fail('MARKET_URL','Unexpected provider endpoint.');
    return fetchFn(url,{...options,redirect:'error'});
  };
  class Clock extends Date {constructor(...args){super(...(args.length?args:[now()]));}static now(){return now();}}
  const ctx=vm.createContext({console:{log(){},warn(){},error(){}},document:{getElementById:node,addEventListener(){},activeElement:null},window:{addEventListener(){}},
    localStorage:{getItem(k){return storage[k]??null;},setItem(k,v){storage[k]=String(v);}},
    Date:Clock,AbortController,setTimeout,clearTimeout,fetch:fetchMarket});
  // The script is local, trusted and SHA-256 pinned; VM is for compatibility, not an untrusted-code sandbox.
  vm.runInContext(source,ctx,{timeout:10000});
  ctx.__memory=clone(engine);
  vm.runInContext(`
    pendingSetup=__memory.pendingSetup;currentConfirmation=__memory.currentConfirmation;
    lastCancelledAt=__memory.lastCancelledAt;rearmBlocked=__memory.rearmBlocked;cache=__memory.cache;
    liveMode=true;running=true;generation=1;
    if(goldClosureText!==${JSON.stringify(c.goldClosures)})throw Error('Gold closure settings not applied');
  `,ctx,{timeout:10000});
  function snapshot(){
    const e=vm.runInContext(`({pendingSetup,currentConfirmation,lastCancelledAt,rearmBlocked,cache})`,ctx,{timeout:10000});
    e.storage=Object.fromEntries(STORAGE_KEYS.filter(k=>storage[k]!==undefined).map(k=>[k,storage[k]]));
    return clone(e);
  }
  return {ctx,node,snapshot};
}
async function scan(source,c,engine,fetchFn,now){
  const rt=runtime(source,c,engine,fetchFn,now);
  const before=vm.runInContext('lastRecord($("symbol").value)?.confirmedAt??0',rt.ctx);
  await vm.runInContext('refresh(generation)',rt.ctx,{timeout:10000});
  const next=rt.snapshot(),state=rt.node('decision').textContent;
  if(state==='DATA UNAVAILABLE — WAIT')return {engine:next,decision:state,error:fail('MARKET_DATA','Dashboard engine could not refresh provider candles.',true)};
  const end=vm.runInContext('data.at(-1)?.t+5*MIN',rt.ctx),p=next.currentConfirmation;
  const record=vm.runInContext('lastRecord($("symbol").value)',rt.ctx);
  // Never use a previous stored record, WATCH, pending trigger, or advisory route as a new signal.
  const confirmed=validPlan(p,c,true)&&p.confirmedAt===end&&p.confirmedAt>before&&record?.confirmedAt===end&&
    record?.bias===p.bias&&record?.confirmPrice===p.confirmPrice&&rt.node('confirmStep').dataset.stage==='confirmed'&&
    state===(p.bias>0?'CONFIRMED BUY':'CONFIRMED SELL')?p:null;
  // Optional minute check cannot delay an original confirmation.
  if(!confirmed&&c.symbol==='BTC/USD'&&vm.runInContext('!!hNow?.side&&!hNow.hit',rt.ctx)){
    try{await Promise.race([vm.runInContext('mtfLoadM1(generation,data.at(-1).t+300000)',rt.ctx),new Promise(resolve=>setTimeout(resolve,3500).unref())]);}catch{}
    vm.runInContext('mtfM1Controller?.abort()',rt.ctx);
  }
  const recovery=vm.runInContext('hNow',rt.ctx),minute=vm.runInContext('hMinute',rt.ctx);
  const overview=['vMain','vRoute','vCheck','vRange','vConflict'].map(id=>rt.node(id).textContent).filter(Boolean).join(' · ');
  const quoteWait=rt.node('vCheck').textContent==='QUOTE WAIT';
  return {overview,quoteWait,recovery,minute,engine:next,decision:state,end,confirmed,verification:rt.node('brokerVerdict').textContent,
    research:rt.node('researchStatus').textContent+' · F '+rt.node('researchF').textContent+' · G '+rt.node('researchG').textContent+' · '+rt.node('researchConflict').textContent, tailLifecycle:vm.runInContext('tailLifecycleLog()',rt.ctx),routeMode:c.routeMode,routeGate:rt.node('routeGlobal').textContent,historyRepair:rt.node('routeHistoryRepair').textContent,historyGaps:rt.node('routeHistoryGaps').textContent,historyAlternate:rt.node('routeHistoryAlternate').textContent,historyCoverage:rt.node('routeHistoryCoverage').textContent,routeStates:['A','B','C','E'].map(id=>id+': '+rt.node('route'+id+'State').textContent+' ('+rt.node('route'+id+'Why').textContent+')').join(' | '),pullback:rt.node('pbState').textContent,cisd:rt.node('routeEState').textContent+' · '+rt.node('routeELevel').textContent+' · '+rt.node('routeEWhy').textContent,direction:rt.node('dwMomentum').textContent,openD:rt.node('dwOpenD').textContent,openW:rt.node('dwOpenW').textContent,openRecovery:rt.node('dwRecovery').textContent,cross:rt.node('dwCross').textContent,session:vm.runInContext('sessionLabel(settings,$("symbol").value)',rt.ctx)};
}
function eligible(result,state,c,now){
  const p=result.confirmed;
  return validPlan(p,c,true)&&p.confirmedAt===result.end&&Math.floor(now/BAR)*BAR===p.confirmedAt&&
    (!state.lastReserved||state.lastReserved.symbol!==c.symbol||p.confirmedAt>state.lastReserved.at);
}
function formatMessage(p,c){
  const price=x=>x.toFixed(2);
  const time=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kuala_Lumpur',day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(p.confirmedAt));
  return (p.bias>0?'🟢 CONFIRMED BUY':'🔴 CONFIRMED SELL')+'\nAI BBMA PRO · '+c.symbol+'\n\nStrategy: '+p.route+'\nConfirmation: M5 closed\nConfirmed price: '+price(p.confirmPrice)+'\nD1 open: '+price(p.direction.d.price)+' · '+p.direction.labelD+'\nW1 open: '+(p.direction.w?price(p.direction.w.price):'unavailable')+' · '+p.direction.labelW+'\nMomentum context: '+p.direction.momentum+(p.direction.cross?' · fresh '+(p.direction.cross>0?'UP':'DOWN')+' cross':'')+'\n'+(p.routeId==='E'?'CISD level: ':'Locked trigger: ')+price(p.entry)+(p.routeId==='E'?'\nHTF key: '+p.cisd.key+' '+price(p.cisd.keyPrice)+'\nNext M5 open: '+time+' MYT (price not verified; not a fill)':'')+'\nReference zone: '+price(p.zl)+' – '+price(p.zh)+'\nStructure invalidation: '+price(p.invalid)+'\nTime: '+time+' MYT\n\nSL: manual / your control\nSource: '+(c.symbol==='BTC/USD'?'Coinbase':'Biquote')+' (not HFM quotes)\nRule-based confirmation; not an executed order.';
}
async function telegram(token,chat,method,fetchFn,body){
  let response,j;
  try{response=await fetchFn('https://api.telegram.org/bot'+token+'/'+method,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});j=await response.json();}
  catch{throw fail(method==='sendMessage'?'TELEGRAM_UNCERTAIN':'TELEGRAM_CHECK','Telegram '+method+' response unavailable; no automatic repeat of a reserved alert.',method!=='sendMessage');}
  if(response.ok&&j?.ok===true&&j.result&&(method!=='sendMessage'||Number.isInteger(j.result.message_id)))return;
  if(j?.ok===false&&Number.isInteger(j.error_code)&&j.error_code<500)throw fail('TELEGRAM_REJECTED','Telegram rejected '+method+' (API '+j.error_code+').',j.error_code===429);
  throw fail('TELEGRAM_UNCERTAIN','Telegram delivery or access could not be verified.',method!=='sendMessage');
}
function reserveRemote(file){
  if(process.env.GITHUB_ACTIONS!=='true')return;
  if(path.resolve(file)!==path.resolve(STATE)||process.env.GITHUB_REF!=='refs/heads/main')throw fail('STATE_REMOTE','Refusing alert outside the configured main-branch workflow.');
  const git=(args)=>{const p=spawnSync('git',args,{stdio:'ignore',timeout:25000});if(p.status!==0)throw fail('STATE_REMOTE','Could not persist delivery reservation to GitHub; no Telegram alert sent.');};
  git(['config','user.name','github-actions[bot]']);
  git(['config','user.email','41898282+github-actions[bot]@users.noreply.github.com']);
  git(['add','--',STATE]);
  git(['commit','-m','Reserve confirmed BBMA alert','--',STATE]);
  // Push before sending; rejected non-fast-forward is fail-closed. No force push.
  git(['push','origin','HEAD:main']);
}
async function run({config=CONFIG,statePath=STATE,enginePath='index.html',fetchFn=fetch,now=()=>Date.now(),reserve=reserveRemote,diagnostic=process.env.DIAGNOSTIC_ONLY==='true',token=process.env.TELEGRAM_BOT_TOKEN,chat=process.env.TELEGRAM_CHAT_ID,scanner=scan}={}){
  let state;
  try{
    validateConfig(config);
    if(!token?.trim()||!chat?.trim())throw fail('TELEGRAM_SECRETS','Missing existing Telegram bot token or chat ID.');
    const source=loadEngine(enginePath);state=readState(statePath,config);
    const result=await scanner(source,config,state.engine,fetchFn,now);
    summary('SCAN',config.symbol+' · '+result.decision+' · '+(result.session||'session check')+' · dashboard engine '+ENGINE);
    summary('HEARTBEAT',new Date(now()).toISOString()+' · monitor '+VERSION+' · pinned engine '+ENGINE);
    summary('PAPER RESEARCH',result.research||'Unavailable');
    summary('A-H SUMMARY',result.overview||'Unavailable');
    summary('H PAPER',result.recovery?result.recovery.state+' · '+result.recovery.why+' · '+(result.minute?.text||'M1 unavailable'):'No current scan');
    summary('ROUTE MODE',result.routeMode+' · '+(result.routeGate||'Unavailable'));
    summary('ROUTES',result.routeStates||'Unavailable');
    summary('HISTORY REPAIR',result.historyRepair||'Unavailable');
    for(const line of String(result.historyGaps||'Unavailable').split('\n'))summary('HISTORY GAP',line);
    for(const line of String(result.historyAlternate||'Unavailable').split('\n'))summary('ALTERNATE H1',line);
    summary('HISTORY COVERAGE',result.historyCoverage||'Unavailable');
    for(const line of result.tailLifecycle||[])summary('TAIL BODY',line);
    summary('PULLBACK',result.pullback||'Unavailable');
    summary('CISD',result.cisd||'Unavailable');
    summary('D1/W1',(result.direction||'Unavailable')+' · '+(result.cross||'no weekly-open cross'));
    summary('D1 OPEN',result.openD||'Unavailable'); summary('W1 OPEN',result.openW||'Unavailable'); summary('OPEN RECOVERY',result.openRecovery||'Unavailable');
    if(diagnostic){
      if(result.error)throw result.error;
      await telegram(token,chat,'getMe',fetchFn,{});
      await telegram(token,chat,'getChat',fetchFn,{chat_id:chat});
      summary('DIAGNOSTIC PASS','Dashboard engine ran; Telegram bot and chat accessible. No alert sent; memory unchanged.');
      return 0;
    }
    state.engine=result.engine;
    if(result.error)throw result.error;
    delete state.health;
    if(!eligible(result,state,config,now())){
      const h=result.recovery,u=result.minute;
      const fresh=h&&!h.blocked&&h.end===result.end&&Math.floor(now()/BAR)*BAR===h.end;
      const event=fresh&&h.hit?.match&&h.hit.at===h.end?{...h.hit,label:'M5 PAPER CONFIRMATION',ttl:BAR}:fresh&&u?.watch&&u.at===Math.floor(now()/60000)*60000?{...u,label:'M1 EARLY WATCH',ttl:60000}:null;
      if(process.env.BBMA_H_ALERTS==='true'&&event&&[1,-1].includes(event.side)&&Number.isFinite(event.price)){
        const id=[config.symbol,h.swept,event.side,event.label].join('|');
        const seen=Array.isArray(state.hAlerts)?state.hAlerts:[];
        if(!seen.includes(id)){
          state.hAlerts=[id,...seen].slice(0,40);saveState(statePath,state);reserve(statePath);
          if(now()>=event.at&&now()<event.at+event.ttl&&now()<h.end+BAR){
            await telegram(token,chat,'sendMessage',fetchFn,{chat_id:chat,text:'RESEARCH ONLY · '+event.label+' · '+config.symbol+' · '+(event.side>0?'BUY':'SELL')+' · '+event.price.toFixed(2)+' · D1 open '+h.open.toFixed(2)+' · '+new Date(event.at).toISOString()+' · No live entry or order.'});
            summary('RESEARCH DELIVERED',event.label);return 0;
          }
        }
      }
      saveState(statePath,state);
      summary('SILENT','No new current confirmed entry. WATCH / WAIT / pending / duplicates / stale confirmations never notify.');
      return 0;
    }
    const p=result.confirmed;
    state.lastReserved={symbol:config.symbol,at:p.confirmedAt,status:'reserved'};
    saveState(statePath,state);
    reserve(statePath); // durable dedup before the network POST
    if(Math.floor(now()/BAR)*BAR!==p.confirmedAt){
      state.lastReserved.status='expired';saveState(statePath,state);summary('SILENT','M5 advanced while saving; expired confirmation not sent.');return 0;
    }
    try{await telegram(token,chat,'sendMessage',fetchFn,{chat_id:chat,text:formatMessage(p,config)+(result.overview?'\n\nEntry review at scan: '+result.overview+(result.quoteWait?'\nRetest unverified. Check the live dashboard and broker quote.':'\nCheck the current broker quote.'):'')});}
    catch(e){state.lastReserved.status=e.code==='TELEGRAM_REJECTED'?'rejected':'uncertain';throw e;}
    state.lastReserved.status='delivered';saveState(statePath,state);
    summary('DELIVERED',config.symbol+' · '+(p.bias>0?'CONFIRMED BUY':'CONFIRMED SELL')+' · '+new Date(p.confirmedAt).toISOString());
    return 0;
  }catch(err){
    const e=safe(err);
    if(!diagnostic&&state){
      // Operational failures appear in Actions, never as trading alerts.
      state.health={code:e.code,count:Math.min(3,(state.health?.count||0)+1)};
      try{saveState(statePath,state);}catch{summary('ERROR','Signal memory write failed. No repeat attempted.');return 1;}
      const halt=!e.temporary||state.health.count>=3;
      summary(halt?'ERROR':'DEGRADED',e.code+': '+e.message);return halt?1:0;
    }
    summary('ERROR',e.code+': '+e.message);return 1;
  }
}
if(require.main===module)run().then(n=>{process.exitCode=n}).catch(()=>{console.error('Monitor startup error; no verified alert.');process.exitCode=1;});
module.exports={CONFIG,loadEngine,runtime,scan,run,readState,saveState,emptyEngine,validPlan,eligible,formatMessage};

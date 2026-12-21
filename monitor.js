'use strict';
// AI BBMA Telegram Monitor 2.1 — BTC/USD, original Stochastic (3,3,3), 90/6.
// Independent of the browser dashboard. No orders, only watch notifications.
const fs = require('node:fs');
const VERSION = '2.1';
const FRAMES = Object.freeze({M5:300,M15:900,M30:1800,H1:3600,H4:14400,D1:86400});
const GROUPS = [[300,['M5']],[900,['M15','M30']],[3600,['H1','H4']],[86400,['D1']]];
const SIGNALS = new Set(['WAIT','BUY WATCH','SELL WATCH','EARLY BUY READINESS','EARLY SELL READINESS']);
const ATTEMPTS = 3;
const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));
const file = 'signal-state.json';
class MonitorError extends Error {
  constructor(code,message,{temporary=false,uncertain=false}={}) {
    super(message); this.name='MonitorError'; this.code=code; this.temporary=temporary; this.uncertain=uncertain;
  }
}
const problem=(code,msg,temporary=false)=>new MonitorError(code,msg,{temporary});
function safeError(e) {
  // Only allow our own controlled messages. Never output raw fetch URLs, bodies or secrets.
  return e instanceof MonitorError ? e : problem('UNEXPECTED','Unexpected internal error; inspect code and configuration.');
}
function readState(p) {
  if(!fs.existsSync(p)) return {signal:'WAIT'};
  let s;
  try {s=JSON.parse(fs.readFileSync(p,'utf8'));}
  catch {throw problem('STATE_INVALID','signal-state.json cannot be read as JSON; restore a valid backup. No alert sent.');}
  if(!s||typeof s!=='object'||Array.isArray(s)||!SIGNALS.has(s.signal))
    throw problem('STATE_INVALID','signal-state.json has an invalid signal; restore a valid backup. No alert sent.');
  if(s.pendingSignal!==undefined&&(!SIGNALS.has(s.pendingSignal)||s.pendingSignal==='WAIT'))
    throw problem('STATE_INVALID','signal-state.json has an invalid pending signal; restore a valid backup.');
  const h=s.monitorHealth;
  if(h!==undefined&&(!h||typeof h!=='object'||!Number.isInteger(h.count)||h.count<1||h.count>3||typeof h.reported!=='boolean'||typeof h.code!=='string'))
    throw problem('STATE_INVALID','signal-state.json has invalid monitor health data; restore a valid backup.');
  // Copy only known, non-secret state fields; support existing {"signal":"WAIT"}.
  return {signal:s.signal,...(typeof s.timestamp==='string'?{timestamp:s.timestamp}:{}),
    ...(s.pendingSignal?{pendingSignal:s.pendingSignal}:{}),
    ...(h?{monitorHealth:{count:h.count,reported:h.reported,code:h.code}}:{})};
}
function saveState(p,s) {
  // Don't create redundant commits on normal WAIT/duplicate scans.
  const next=JSON.stringify(s,null,2)+'\n';
  try {
    if(fs.existsSync(p)&&fs.readFileSync(p,'utf8')===next)return;
    const tmp=p+'.tmp';
    fs.writeFileSync(tmp,next,{mode:0o600});
    fs.renameSync(tmp,p);
  } catch {throw problem('STATE_WRITE','Cannot save signal memory; monitor stopped.');}
}
function summary(status,detail) {
  const line='['+status+'] '+detail;
  console.log(line);
  if(process.env.GITHUB_ACTIONS==='true'&&status.startsWith('DEGRADED'))
    console.warn('::warning title=AI BBMA monitor paused::'+detail.replace(/%/g,'%25').replace(/\r/g,'%0D').replace(/\n/g,'%0A'));
  if(process.env.GITHUB_STEP_SUMMARY) {
    try {fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,'## AI BBMA Monitor '+VERSION+'\n\n**'+status+'** — '+detail+'\n\n');}
    catch {console.warn('Could not write an Actions summary.');}
  }
}
function reportFailure(s,e) {
  e=safeError(e);
  const old=s.monitorHealth;
  const count=Math.min(3,(old?.count||0)+1);
  // Immediate escalation for credentials/configuration/ambiguous delivery; on
  // transient feed issues escalate on the third failed scan. One email per
  // continuous incident, while each subsequent scan remains visibly degraded.
  const escalate=!old?.reported&&(!e.temporary||count>=3);
  s.monitorHealth={count,reported:!!old?.reported||escalate,code:e.code};
  return {escalate,detail:e.code+': '+e.message+' | '+(count>=3?'3+':count)+' consecutive failed scan(s). No new verified alert. '+(escalate?'Incident escalated.':s.monitorHealth.reported?'Incident already reported; see Actions summary.':'Will retry at next scheduled run.')};
}
function recover(s) { delete s.monitorHealth; }
const timestamp = sec=>new Date(sec*1000).toISOString();
function validateBars(raw,sec,base,asOf,name) {
  if(!Array.isArray(raw))throw problem('MARKET_RESPONSE',name+' Coinbase response is not a candle array.',true);
  const end=Math.floor(asOf/sec)*sec;
  const groups=new Map(), seen=new Map();
  for(const c of raw) {
    if(!Array.isArray(c)||c.length<6||!c.slice(0,6).every(Number.isFinite))
      throw problem('MARKET_VALUES',name+' has non-numeric candle data.',true);
    const [t,l,h,o,close]=c;
    if(!Number.isInteger(t)||t%base!==0||l<=0||h<l||o<l||o>h||close<l||close>h||c[5]<0)
      throw problem('MARKET_VALUES',name+' has invalid OHLC or alignment.',true);
    if(t+base>end)continue; // Never include a developing or future candle.
    const old=seen.get(t);
    if(old) {
      if(old.slice(0,6).some((v,i)=>v!==c[i]))throw problem('MARKET_DUPLICATE',name+' has conflicting duplicate candles.',true);
      continue; // exact duplicate is harmless
    }
    seen.set(t,c);
    const start=Math.floor(t/sec)*sec;
    const arr=groups.get(start)||[]; arr.push(c);groups.set(start,arr);
  }
  const bars=[];
  for(const [t,g] of groups) {
    g.sort((a,b)=>a[0]-b[0]);
    if(g.length!==sec/base||!g.every((c,i)=>c[0]===t+i*base))continue;
    bars.push({t,high:Math.max(...g.map(c=>c[2])),low:Math.min(...g.map(c=>c[1])),close:g.at(-1)[4]});
  }
  bars.sort((a,b)=>a.t-b.t);
  if(bars.length<10)throw problem('MARKET_HISTORY',name+' has fewer than 10 complete candles.',true);
  const last=bars.at(-1);
  if(last.t!==end-sec)
    throw problem('MARKET_STALE',name+' latest completed candle unavailable; expected '+timestamp(end-sec)+'.',true);
  for(let i=bars.length-9;i<bars.length;i++)if(bars[i].t-bars[i-1].t!==sec)
    throw problem('MARKET_GAP',name+' has a missing candle in the last 10 completed bars.',true);
  return bars;
}
async function requestCandles(base,asOf,fetchFn) {
  const end=Math.floor(asOf/base)*base;
  // Coinbase's supported granularities, bounded to at most 280 base intervals.
  const q=new URLSearchParams({granularity:String(base),start:timestamp(end-280*base),end:timestamp(end)});
  let r;
  try {r=await fetchFn('https://api.exchange.coinbase.com/products/BTC-USD/candles?'+q,{signal:AbortSignal.timeout(10000),headers:{Accept:'application/json'}});}
  catch {throw problem('MARKET_NETWORK','Coinbase request failed or timed out (base '+base+'s).',true);}
  if(!r.ok) {
    const status=Number(r.status)||0;
    throw problem('MARKET_HTTP_'+status,'Coinbase HTTP '+status+' (base '+base+'s).',status===408||status===429||status>=500||!status);
  }
  try {return await r.json();}
  catch {throw problem('MARKET_JSON','Coinbase returned unreadable JSON (base '+base+'s).',true);}
}
async function scanGroup(base,names,asOf,fetchFn,wait=sleep) {
  for(let n=1;n<=ATTEMPTS;n++) {
    try {
      const raw=await requestCandles(base,asOf,fetchFn), out={};
      for(const name of names)out[name]=stochastic(validateBars(raw,FRAMES[name],base,asOf,name));
      return out;
    } catch(err) {
      const e=safeError(err);
      console.warn(names.join('/')+' attempt '+n+'/'+ATTEMPTS+' | '+e.code+': '+e.message);
      if(!e.temporary||n===ATTEMPTS)throw e;
      await wait(n*2000);
    }
  }
}
function sma(a,n){return a.slice(n-1).map((_,i)=>a.slice(i,i+n).reduce((s,v)=>s+v,0)/n);}
function stochastic(bars) {
  const raw=[];
  for(let i=2;i<bars.length;i++) {
    const w=bars.slice(i-2,i+1),h=Math.max(...w.map(c=>c.high)),l=Math.min(...w.map(c=>c.low));
    raw.push(h===l?50:100*(bars[i].close-l)/(h-l));
  }
  const ks=sma(raw,3),ds=sma(ks,3),k=ks.at(-1),d=ds.at(-1),pk=ks.at(-2),pd=ds.at(-2);
  const up=pk<=pd&&k>d,down=pk>=pd&&k<d;
  let status='WEAKENING MOMENTUM';
  if(up)status='FRESH BUY CROSS';
  else if(down)status='FRESH SELL CROSS';
  else if(k<=6)status='OVERSOLD';
  else if(k>=90)status='OVERBOUGHT';
  else if(k>d&&k>pk)status='BULLISH CONTINUATION';
  else if(k<d&&k<pk)status='BEARISH CONTINUATION';
  return {k,d,pk,up,down,status};
}
function decide(results) {
  const a=Object.values(results),bulls=a.filter(x=>x.k>x.d).length,bears=a.filter(x=>x.k<x.d).length;
  const m5=results.M5,m15=results.M15;
  let signal='WAIT';
  // Exactly the existing monitor.js watch-signal rules.
  if(bulls>=4&&(m5.up||m15.up))signal='BUY WATCH';
  else if(bears>=4&&(m5.down||m15.down))signal='SELL WATCH';
  else if(m5.up&&m5.pk<=6)signal='EARLY BUY READINESS';
  else if(m5.down&&m5.pk>=90)signal='EARLY SELL READINESS';
  return {signal,bulls,bears};
}
function message(results,{signal,bulls,bears}) {
  let msg='AI BBMA PRO\nBTC/USD\nStochastic (3,3,3)\nLevels: 90 / 6\n\n';
  for(const name of Object.keys(FRAMES)) {
    const x=results[name];msg+=name+': K '+x.k.toFixed(1)+' / D '+x.d.toFixed(1)+'\n'+x.status+'\n\n';
  }
  return msg+'Bullish alignment: '+bulls+'/6\nBearish alignment: '+bears+'/6\nSignal: '+signal+'\nClosed candles only';
}
async function sendTelegram(token,chat,text,fetchFn) {
  let r;
  try {r=await fetchFn('https://api.telegram.org/bot'+token+'/sendMessage',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chat_id:chat,text}),
    signal:AbortSignal.timeout(15000)
  });} catch {
    // POST might already have succeeded. Never blindly resend an uncertain notification.
    throw new MonitorError('TELEGRAM_UNCERTAIN','Telegram request timed out or disconnected; delivery unknown. Same signal will not be automatically resent.',{uncertain:true});
  }
  let response;
  try {response=await r.json();} catch {
    if([400,401,403,404,429].includes(r.status))throw problem('TELEGRAM_HTTP_'+r.status,'Telegram rejected request (HTTP '+r.status+').',r.status===429);
    throw new MonitorError('TELEGRAM_UNCERTAIN','Telegram response could not be verified; same signal will not be automatically resent.',{uncertain:true});
  }
  if(r.ok&&response?.ok===true&&Number.isInteger(response.result?.message_id))return;
  if(response?.ok===false&&Number.isInteger(response.error_code)&&response.error_code<500) {
    const code=response.error_code;
    const advice=code===401||code===404?'Check the bot token in GitHub Secrets.':code===400||code===403?'Check the chat ID and whether the bot can message that chat.':code===429?'Rate limit; will retry on a later scan.':'Telegram rejected the request.';
    throw problem('TELEGRAM_HTTP_'+code,'Telegram API '+code+'. '+advice,code===429);
  }
  throw new MonitorError('TELEGRAM_UNCERTAIN','Telegram delivery was not confirmed (HTTP '+(Number(r.status)||0)+'). Same signal will not be automatically resent.',{uncertain:true});
}
async function scanAll(fetchFn,now,wait) {
    const asOf=Math.floor(now()/1000);
    // One shared snapshot for all six timeframes, only four base requests.
    const scans=await Promise.allSettled(GROUPS.map(([base,names])=>scanGroup(base,names,asOf,fetchFn,wait)));
    const rejected=scans.find(x=>x.status==='rejected'&&!safeError(x.reason).temporary)||scans.find(x=>x.status==='rejected');
    if(rejected)throw rejected.reason;
    const results=Object.assign({},...scans.map(x=>x.value));
    if(Object.keys(results).length!==6)throw problem('MARKET_INCOMPLETE','Not all six timeframes were available.',true);
    // If the M5 boundary moved during retries, the old snapshot cannot trigger an alert.
    if(Math.floor(now()/1000/300)!==Math.floor(asOf/300))
      throw problem('MARKET_ROLLOVER','A new M5 candle closed during the scan; wait for a fresh snapshot.',true);
    for(const name of Object.keys(FRAMES)){const x=results[name];console.log(name+': '+x.status+' K='+x.k.toFixed(1)+' D='+x.d.toFixed(1));}
    return results;
}
async function telegramDiagnostic(token,chat,fetchFn) {
  for(const [method,params] of [['getMe',{}],['getChat',{chat_id:chat}]]) {
    let r,body;
    try {r=await fetchFn('https://api.telegram.org/bot'+token+'/'+method,{
       method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(params),
       signal:AbortSignal.timeout(10000)
     }); body=await r.json();}
    catch {throw problem('TELEGRAM_CHECK_NETWORK',method+' request failed or returned unreadable JSON.',true);}
    if(!r.ok||body?.ok!==true||!body?.result){
      const code=Number(body?.error_code)||Number(r.status)||0;
      throw problem('TELEGRAM_CHECK_'+code,method+' failed (HTTP/API '+code+'). '+(method==='getMe'?'Check bot token.':'Check chat ID and bot access.'),code===429||code>=500);
    }
    console.log(method+' PASS (no token or chat details printed)');
  }
}
async function runDiagnostics({statePath=file,token=process.env.TELEGRAM_BOT_TOKEN,chat=process.env.TELEGRAM_CHAT_ID,fetchFn=fetch,now=()=>Date.now(),wait=sleep}={}) {
  const failures=[];
  try {readState(statePath);console.log('Signal memory PASS');}catch(e){failures.push(safeError(e));}
  const [market,telegram]=await Promise.allSettled([
    scanAll(fetchFn,now,wait),
    !token?.trim()||!chat?.trim()?Promise.reject(problem('TELEGRAM_SECRETS','Missing Telegram token or chat ID.')):telegramDiagnostic(token,chat,fetchFn)
  ]);
  for(const x of [market,telegram])if(x.status==='rejected')failures.push(safeError(x.reason));
  if(failures.length){
    summary('DIAGNOSTIC FAILED',failures.map(e=>e.code+': '+e.message).join(' | '));return 1;
  }
  summary('DIAGNOSTIC PASS','Six candle timeframes valid; Telegram bot authentication and chat lookup passed; state valid. No message sent, no signal state changed. Send permission is only verified during actual delivery.');
  return 0;
}
async function runMonitor({statePath=file,token=process.env.TELEGRAM_BOT_TOKEN,chat=process.env.TELEGRAM_CHAT_ID,fetchFn=fetch,now=()=>Date.now(),wait=sleep}={}) {
  // Invalid state is never overwritten (otherwise duplicates become possible).
  let state;
  try {state=readState(statePath);} catch(err) {
    const e=safeError(err);summary('ERROR',e.code+': '+e.message);return 1;
  }
  try {
    if(!token?.trim()||!chat?.trim())throw problem('TELEGRAM_SECRETS','Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID in GitHub Actions secrets.');
    const results=await scanAll(fetchFn,now,wait);
    const d=decide(results),signal=d.signal;
    if(state.pendingSignal&&state.pendingSignal!==signal)delete state.pendingSignal;
    if(signal==='WAIT') {
      if(state.signal!=='WAIT'){state.signal='WAIT';state.timestamp=new Date(now()).toISOString();}
      recover(state);saveState(statePath,state);summary('HEALTHY','All six closed-candle timeframes validated. WAIT — no alert.');return 0;
    }
    if(signal===state.signal) {
      delete state.pendingSignal;recover(state);saveState(statePath,state);summary('HEALTHY','Duplicate '+signal+' blocked. All data valid.');return 0;
    }
    if(state.pendingSignal===signal)
      throw new MonitorError('TELEGRAM_UNCERTAIN','A previous delivery may have succeeded; duplicate blocked until the signal changes or WAIT.',{uncertain:true});
    // Validate state-write access before dispatch. Do not change the confirmed signal yet.
    state.pendingSignal=signal;saveState(statePath,state);
    try {await sendTelegram(token,chat,message(results,d),fetchFn);}
    catch(err) {
      if(!safeError(err).uncertain)delete state.pendingSignal; // explicit rejection may be retried next scan
      throw err;
    }
    // Commit this only after the API explicitly confirms successful delivery.
    state.signal=signal;state.timestamp=new Date(now()).toISOString();delete state.pendingSignal;
    recover(state);saveState(statePath,state);summary('HEALTHY','Telegram delivery verified: '+signal+'. Signal memory saved.');return 0;
  } catch(err) {
    const e=safeError(err),{escalate,detail}=reportFailure(state,e);
    try {saveState(statePath,state);}
    catch {summary('ERROR','STATE_WRITE: Cannot persist monitor health or delivery state. No retry attempted.');return 1;}
    summary(escalate?'ERROR — ALERTS PAUSED':'DEGRADED — ALERTS PAUSED',detail);
    return escalate?1:0;
  }
}
if(require.main===module)(process.env.DIAGNOSTIC_ONLY==='true'?runDiagnostics():runMonitor()).then(code=>{process.exitCode=code;}).catch(()=>{
  console.error('ERROR — Unexpected startup failure. No verified alert.');process.exitCode=1;
});
module.exports={FRAMES,validateBars,stochastic,decide,readState,saveState,reportFailure,sendTelegram,scanGroup,scanAll,runMonitor,runDiagnostics,MonitorError};

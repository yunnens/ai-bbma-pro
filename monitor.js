const fs = require("node:fs");
const token = process.env.TELEGRAM_BOT_TOKEN;
const chat = process.env.TELEGRAM_CHAT_ID;

const frames = {
  M5: 300,
  M15: 900,
  M30: 1800,
  H1: 3600,
  H4: 14400,
  D1: 86400
};

async function candles(sec) {
  const base = sec === 1800 ? 900 :
               sec === 14400 ? 3600 : sec;

  const url =
    "https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=" + base;

  const r = await fetch(url, {
    signal: AbortSignal.timeout(20000)
  });

  if (!r.ok) throw Error("Market API error");

  const data = await r.json();
  const now = Math.floor(Date.now() / 1000);
  const groups = new Map();

  for (const c of data.sort((a,b) => a[0]-b[0])) {
    if (c[0] + base > now) continue;
    const t = Math.floor(c[0]/sec)*sec;
    if (t + sec > now) continue;

    const g = groups.get(t) || [];
    g.push(c);
    groups.set(t,g);
  }

  const bars = [...groups.entries()]
    .filter(([t,g]) =>
      g.length === sec/base &&
      g.every((c,i) => c[0] === t+i*base))
    .map(([t,g]) => ({
      t,
      high: Math.max(...g.map(c=>c[2])),
      low: Math.min(...g.map(c=>c[1])),
      close: g[g.length-1][4]
    }));

  if (bars.length < 10)
    throw Error("Insufficient candles");

  const last = bars[bars.length-1];

  if (now-last.t-sec > sec+60)
    throw Error("Stale market data");

  for (let i=bars.length-9;i<bars.length;i++) {
    if (bars[i].t-bars[i-1].t !== sec)
      throw Error("Missing candles");
  }

  return bars;
}

function sma(a,n) {
  return a.slice(n-1).map((_,i) =>
    a.slice(i,i+n).reduce((s,v)=>s+v,0)/n);
}

function stochastic(bars) {
  const raw = [];

  for(let i=2;i<bars.length;i++){
    const w=bars.slice(i-2,i+1);
    const h=Math.max(...w.map(c=>c.high));
    const l=Math.min(...w.map(c=>c.low));

    raw.push(h===l ? 50 :
      100*(bars[i].close-l)/(h-l));
  }

  const ks=sma(raw,3);
  const ds=sma(ks,3);

  const k=ks.at(-1);
  const d=ds.at(-1);
  const pk=ks.at(-2);
  const pd=ds.at(-2);

  const up=pk<=pd && k>d;
  const down=pk>=pd && k<d;

  let status="NEUTRAL";

  if(up) status="FRESH BUY CROSS";
  else if(down) status="FRESH SELL CROSS";
  else if(k<=6) status="OVERSOLD";
  else if(k>=90) status="OVERBOUGHT";
  else if(k>d && k>pk)
    status="BULLISH CONTINUATION";
  else if(k<d && k<pk)
    status="BEARISH CONTINUATION";
  else status="WEAKENING MOMENTUM";

  return {k,d,pk,up,down,status};
}

async function main(){
  if(!token || !chat)
    throw Error("Missing Telegram secrets");

  const results={};

  for(const [name,sec] of Object.entries(frames)){
    results[name]=stochastic(await candles(sec));
  }

  const a=Object.values(results);
  const bulls=a.filter(x=>x.k>x.d).length;
  const bears=a.filter(x=>x.k<x.d).length;

  const m5=results.M5;
  const m15=results.M15;

  let signal="WAIT";

  if(bulls>=4 && (m5.up || m15.up))
    signal="BUY WATCH";
  else if(bears>=4 && (m5.down || m15.down))
    signal="SELL WATCH";
  else if(m5.up && m5.pk<=6)
    signal="EARLY BUY READINESS";
  else if(m5.down && m5.pk>=90)
    signal="EARLY SELL READINESS";
  const stateFile = "signal-state.json";

  let previous = "WAIT";

  if (fs.existsSync(stateFile)) {
    previous = JSON.parse(
      fs.readFileSync(stateFile, "utf8")
    ).signal;
  }

  if (signal === "WAIT") {
    fs.writeFileSync(
      stateFile,
      JSON.stringify({signal})
    );
    console.log("WAIT - No alert");
    return;
  }

  if (signal === previous) {
    console.log("Duplicate alert blocked");
    return;
  }
  let msg="AI BBMA PRO\nBTC/USD\n";
  msg+="Stochastic (3,3,3)\n";
  msg+="Levels: 90 / 6\n\n";

  for(const [name,x] of Object.entries(results)){
    msg+=`${name}: K ${x.k.toFixed(1)} / D ${x.d.toFixed(1)}\n${x.status}\n\n`;
  }

  msg+=`Bullish alignment: ${bulls}/6\n`;
  msg+=`Bearish alignment: ${bears}/6\n`;
  msg+=`Signal: ${signal}\n`;
  msg+="Closed candles only";

  const r=await fetch(
    `https://api.telegram.org/bot${token}/sendMessage`,
    {
      method:"POST",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({
        chat_id:chat,
        text:msg
      })
    }
  );

  if(!r.ok) throw Error("Telegram delivery failed");
console.log("Monitoring report sent");
  console.log("Monitoring report sent");
}

main().catch(()=>{
  console.error("Monitor failed. Check market data and configuration.");
  process.exitCode=1;
});

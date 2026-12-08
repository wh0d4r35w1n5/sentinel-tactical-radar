// Auto-replanter — closes the farm loop (operator order: farming+harvesting
// x1000). The harvester banks fruit; this service plants the next crop
// WITHOUT human hands. 60s cycle:
//   1. free margin check — deployed book stays funded, dust seats skipped
//   2. universe momentum scan (all linear USDT perps, batched klines)
//   3. confluenceVerdict gate (mandated doctrine — no confluence, no seat)
//   4. momentum-quality rank: steady acceleration beats one spike candle
//   5. deploy top picks via open-seats.mjs (maker-first order path)
//   6. cooldown + cluster caps — don't re-plant what just died, don't
//      fill the book with one beta
// env: FREE_MIN=120 TARGET_SEATS=8 MARGIN_EACH=55 LEV=30 CDOWN_MIN=15
// exits 42 on a hung cycle — systemd Restart=always.
import { execFile } from "child_process";
const FREE_MIN = +(process.env.FREE_MIN || 120);
const TARGET = +(process.env.TARGET_SEATS || 8);
const NO_CONFL = process.env.CONFL_OFF==='1'; // operator: emergency aggressive mode
const MARGIN = +(process.env.MARGIN_EACH || 55);
const LEV = +(process.env.LEV || 30);
const CDOWN = +(process.env.CDOWN_MIN || 15) * 60e3;
const MAX_PER_CLASS = 2;
const MOM5 = +(process.env.MOM5_MIN || 0.10);
const MOM15_LO = +(process.env.MOM15_MIN || 0.25);
const MOM15_HI = +(process.env.MOM15_MAX || 1.5);
process.env.SENTINEL_EXEC='demo'; process.env.SENTINEL_EXCHANGE='bybit';
const {makeExchange}=await import('/opt/sentinel/scripts/exchange/index.mjs');
const {confluenceVerdict}=await import('/opt/sentinel/scripts/confluence-gate.mjs');
const fs=await import('fs');
const X=makeExchange(process.env);
const STATE='/opt/sentinel/state/replant-state.json';
const log=(...a)=>console.log(new Date().toISOString(),...a);
const load=()=>{try{return JSON.parse(fs.readFileSync(STATE,'utf8'))}catch{return{cool:{}}}};
const save=(d)=>{try{fs.writeFileSync(STATE,JSON.stringify(d))}catch{}};

// coarse beta classes — cluster cap keeps one sector from eating the book
const CLASS={BTCUSDT:'L1',ETHUSDT:'L1',SOLUSDT:'L1',ADAUSDT:'L1',AVAXUSDT:'L1',DOTUSDT:'L1',NEARUSDT:'L1',ATOMUSDT:'L1',INJUSDT:'L1',SUIUSDT:'L1',APTUSDT:'L1',SEIUSDT:'L1',
  DOGEUSDT:'MEME',SHIBUSDT:'MEME',PEPEUSDT:'MEME',WIFUSDT:'MEME',BONKUSDT:'MEME',FLOKIUSDT:'MEME',
  BNBUSDT:'EXCH',XRPUSDT:'PAY',XLMUSDT:'PAY',TRXUSDT:'PAY',LTCUSDT:'PAY',BCHUSDT:'PAY',
  LINKUSDT:'INFRA',FILUSDT:'INFRA',ARUSDT:'INFRA',UNIUSDT:'DEFI',AAVEUSDT:'DEFI',MKRUSDT:'DEFI',CRVUSDT:'DEFI',
  XAUTUSDT:'CMDTY',PAXGUSDT:'CMDTY'};
const clsOf=s=>CLASS[s]||'ALT';

const ledgerEq=()=>{try{return +JSON.parse(fs.readFileSync('/opt/sentinel/api/live-ledger.demo-bybit.json','utf8')).equityUsd}catch{return 0}};
const edgeBoard=()=>{try{return JSON.parse(fs.readFileSync("/opt/sentinel/api/libedge.json","utf8")).symbols||{}}catch{return{}}};
// REGIME GATE (operator order 2026-12-02 — PERMANENT UNTIL REMOVED): no
// births on flat tape — churn pays fees, nothing else. Fail-closed.
const REGIME_R1H=+(process.env.SENTINEL_REGIME_R1H_PCT||0.8), REGIME_R4H=+(process.env.SENTINEL_REGIME_R4H_PCT||1.2);
const regimeFlat=()=>{try{
  const d=JSON.parse(fs.readFileSync('/opt/sentinel/state/klines-1h.json','utf8'));
  const cl=(x)=>d?.[x]?.payload?.closes||[];
  const mag=(c,n)=>c.length>n?Math.abs((c[c.length-1]/c[c.length-1-n]-1)*100):0;
  const bat=+d?.BTCUSDT?.at||0;
  if(!bat||Date.now()-bat>10*60e3)return true;
  return !(mag(cl('BTCUSDT'),1)>=REGIME_R1H||mag(cl('BTCUSDT'),4)>=REGIME_R4H
    ||mag(cl('ETHUSDT'),1)>=REGIME_R1H*1.25||mag(cl('ETHUSDT'),4)>=REGIME_R4H*1.25);
}catch(e){return true}};
const EDGE=edgeBoard();
const EDGE_ONLY=process.env.EDGE_ONLY!=="0";
const edgeInfo=sym=>EDGE[sym.replace(/USDT$/,"")]||null;

const mom=async(sym)=>{
  try{
    const r=await fetch(`https://api-demo.bybit.com/v5/market/kline?category=linear&symbol=${sym}&interval=5&limit=5`);
    const kl=((await r.json()).result||{}).list||[];
    const c=kl.map(k=>+k[4]);
    if(c.length<4)return null;
    const r1=(c[0]-c[1])/c[1]*100, r15=(c[0]-c[3])/c[3]*100;
    // quality: steady candles beat one spike — count rising/falling closes
    const ups=(c[0]>c[1])+(c[1]>c[2])+(c[2]>c[3]);
    const dns=(c[0]<c[1])+(c[1]<c[2])+(c[2]<c[3]);
    const vol=(+kl[0][5]||0)*c[0]; // last-candle turnover USD — thin tape whipsaws
    return{r1,r15,ups,dns,vol};
  }catch{return null}
};
const deploy=(syms,dir='LONG')=>new Promise(res=>execFile('/usr/bin/node',
  ['/opt/sentinel/scripts/open-seats.mjs'],
  {timeout:300e3,env:{...process.env,OPEN_SEATS:syms.join(','),MARGIN_EACH:String(MARGIN),LEV:String(LEV),MOM5_MIN:'-99',MOM15_MIN:'-99',MOM15_MAX:'999',SIDE:dir==='SHORT'?'sell':'buy'}},
  (e,so)=>res((so||'').trim())));

while(true){
  const t0=Date.now();
  try{
    const st=load();
    const pos=await X.getPos().catch(()=>[]);
    const open=new Set(pos.map(p=>p.symbol));
    // cool-down bookkeeping: names that vanished since last sweep enter cooldown
    for(const s of (st.lastOpen||[])) if(!open.has(s)&&!(st.cool[s]>Date.now())) st.cool[s]=Date.now()+CDOWN;
    const eq=ledgerEq();
    const free=eq - pos.reduce((a,p)=>a+(+p.margin||0),0);
    const slots=Math.min(TARGET-pos.length, Math.floor((free-FREE_MIN)/MARGIN));
    if(slots<=0){log('skip: seats',pos.length,'free ~$'+free.toFixed(0));st.lastOpen=[...open];save(st);await new Promise(r=>setTimeout(r,30000));continue}
    // universe scan
    const cm=await X.contractMap();
    const syms=Object.keys(cm).filter(s=>s.endsWith('USDT')&&!open.has(s)&&(st.cool[s]||0)<Date.now());
    const cand=[];
    const B=25;
    for(let i=0;i<syms.length;i+=B){
      await Promise.all(syms.slice(i,i+B).map(async s=>{
        const m=await mom(s);
        if(!m)return;
        if(m.vol<200000)return;      // thin tape refuses (whipsaw tax)
        // direction-aware: LONG needs up-momentum, SHORT needs down-momentum
        // continuation gate (learned): the LAST candle must still carry
        // >=50% of the move's per-candle pace — trailing momentum without
        // continuation is buying the exhaustion (PUMPFUN lesson 2026-12-01:
        // planted on -0.54%/15m with a dead -0.03% last candle, instantly red).
        const cont=(d)=>Math.abs(d==='SHORT'?-m.r1:m.r1)>=Math.abs(m.r15)/3*0.5;
        const longOk = m.r1>=MOM5 && m.r15>=MOM15_LO && m.r15<=MOM15_HI && m.ups>=2 && cont('LONG');
        const shortOk = m.r1<=-MOM5 && m.r15<=-MOM15_LO && m.r15>=-MOM15_HI && m.dns>=2 && cont('SHORT');
        const ei=edgeInfo(s);
        const dom=(ei&&ei.domArch)||"";
        const dipBuy = (dom==="meanrev"||dom==="vwap") && m.r15<=-0.40 && m.r1>=0.05;
        if(dipBuy){cand.push({s,...m,dir:'LONG',arch:'dipbuy',dens:ei.density||0});return}
        if(!longOk&&!shortOk)return;
        if(EDGE_ONLY&&!ei)return;
        cand.push({s,...m,dir:longOk?'LONG':'SHORT',arch:'mom',dens:(ei&&ei.density)||0});
      }));
    }
    cand.sort((a,b)=>((b.dens||0)/50+Math.abs(b.r15)*Math.min(b.dir==='LONG'?b.ups:b.dns,3))-((a.dens||0)/50+Math.abs(a.r15)*Math.min(a.dir==='LONG'?a.ups:a.dns,3)));
    // chronic-bleeder deny — cmd-deny.json is the venue-neutral deny file
    // the other lanes already honor; the replanter was never taught it,
    // so denied names (EVAA: -$46 across two sessions) kept re-seating.
    if(regimeFlat()){log('regime-flat — no plants');st.lastOpen=[...open];save(st);await new Promise(r=>setTimeout(r,30000));continue}
    const DENY=new Set((()=>{try{
      const d=JSON.parse(fs.readFileSync('/opt/sentinel/state/cmd-deny.json','utf8'));
      return (d.symbols||[]).map(x=>String(x).toUpperCase());}catch(e){return[]}})());
    const picks=[];const clsCount={};
    for(const p of pos)clsCount[clsOf(p.symbol)]=(clsCount[clsOf(p.symbol)]||0)+1;
    for(const c of cand){
      if(picks.length>=slots)break;
      if(DENY.has(c.s)){log('deny',c.s);continue}
      const k=clsOf(c.s);if((clsCount[k]||0)>=MAX_PER_CLASS)continue;
      const v=NO_CONFL?{ok:true,reason:'aggressive-mode (operator)'}:confluenceVerdict(c.s,c.dir);
      if(!v.ok){log('no-confl',c.s,c.dir,v.reason.slice(0,60));continue}
      clsCount[k]=(clsCount[k]||0)+1;picks.push(c);
    }
    if(!picks.length){log('scan:',cand.length,'mom-pass, 0 confl+slots');st.lastOpen=[...open];save(st);await new Promise(r=>setTimeout(r,30000));continue}
    const longs=picks.filter(p=>p.dir==='LONG'),shorts=picks.filter(p=>p.dir==='SHORT');
    log('PLANT',picks.map(p=>p.s+(p.dir==='LONG'?'+':'')+p.r15.toFixed(2)+'%'+p.dir[0]).join(' '));
    let out='';
    if(longs.length)out+=await deploy(longs.map(p=>p.s),'LONG');
    if(shorts.length)out+=' | '+await deploy(shorts.map(p=>p.s),'SHORT');
    log(out.split('\n').filter(l=>/OPEN|FAIL|SKIP/.test(l)).join(' | ').slice(0,400));
    st.lastOpen=[...open,...picks.map(p=>p.s)];save(st);
  }catch(e){log('cycle-err',String(e.message||e).slice(0,80))}
  const el=Date.now()-t0;
  if(el>240e3){log('cycle hung',el);process.exit(42)}
  await new Promise(r=>setTimeout(r,30000));
}

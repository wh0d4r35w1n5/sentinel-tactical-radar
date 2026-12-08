// Auto-harvest v3 — dynamic ripeness (operator order: wait until ripe,
// goes with the sun and moon, improve x1000). Banks when growth DIES —
// four ripeness detectors, first hit wins:
//   BIG   : upl >= BIG_WIN — lock a >9% ROE fruit instantly, no debate
//   FADE  : growth decelerating — current 5m momentum < 40% of its own
//           ride-median while upl >= FLOOR (sell into strength, not after)
//   SUNSET: latest 5m candle closed down while upl >= FLOOR (sun sets)
//   ROT   : upl gave back >= GIVEBACK of a >= PEAK_MIN session peak
// Manual-book seats: ZERO writes. 30s loop, exits 42 on a hung cycle.
import { execFile } from "child_process";
const FLOOR = +(process.env.HARVEST_FLOOR || 1.0);
const MIN_NET = +(process.env.HARVEST_MIN_NET || 0.8);   // real profit after RT fees
const RT_RATE = +(process.env.HARVEST_RT_RATE || 0.0012); // ~taker RT on notional; maker-filled lands cheaper
const GIVEBACK = +(process.env.HARVEST_GIVEBACK || 0.30);
const PEAK_MIN = +(process.env.HARVEST_PEAK_MIN || 1.5);
const BIG_WIN = +(process.env.HARVEST_BIG_USD || 5.0);
const DECEL = +(process.env.HARVEST_DECEL || 0.40);
// fee-aware ripeness: a seat is only fruit when upl covers its own costs —
// harvesting below the fee floor banks a net LOSS and calls it a win.
const floorOf=(p)=>Math.max(FLOOR,(+p.total||0)*(+(p.avgPrice||p.averageOpenPrice||p.openPriceAvg||p.entryPrice)||0)*RT_RATE+MIN_NET);
process.env.SENTINEL_EXEC='demo'; process.env.SENTINEL_EXCHANGE='bybit';
const {makeExchange}=await import('/opt/sentinel/scripts/exchange/index.mjs');
const fs=await import('fs');
const X=makeExchange(process.env);
const log=(...a)=>console.log(new Date().toISOString(),...a);
const close=(sym)=>new Promise(res=>execFile('/usr/bin/node',
  ['/opt/sentinel/scripts/close-seat-venue.mjs',sym],
  {timeout:60e3},(e,so)=>res((so||'').trim())));
const peaks=new Map(), hist=new Map();
const {handsOff}=await import('/opt/sentinel/scripts/hands-off.mjs');
const mom=async(sym)=>{
  try{
    const r=await fetch(`https://api-demo.bybit.com/v5/market/kline?category=linear&symbol=${sym}&interval=5&limit=3`);
    const c=(((await r.json()).result||{}).list||[]).map(k=>+k[4]);
    return c.length>=2?(c[0]-c[1])/c[1]*100:0;
  }catch{return 0}
};
const med=a=>{const s=[...a].sort((x,y)=>x-y);return s[Math.floor(s.length/2)]||0};
while(true){
  const t0=Date.now();
  try{
    const pos=await X.getPos().catch(()=>[]);
    const live=new Set();
    for(const p of pos||[]){
      const sym=p.symbol, upl=+p.unrealizedPL||0, key=sym+':'+(p.holdSide||p.side);
      live.add(key);
      if(handsOff(p)) continue;
      const pk=Math.max(peaks.get(key)||0,upl); peaks.set(key,pk);
      const r1=await mom(sym);
      const h=(hist.get(key)||[]).concat(r1).slice(-6); hist.set(key,h);
      const floor=floorOf(p);
      // ROT is salvage, not ripeness — a seat that peaked then rots banks
      // whatever remains; holding to the -$2 cull is strictly worse.
      let why=null;
      // the fee floor is law for every bank reason: a ROT at +$0.01 is a
      // net loss once the round-trip fee is paid, so nothing exits under it
      if(upl<floor) { /* unripe — fees not covered, stays on the tree */ }
      else if(pk>=PEAK_MIN && upl<=pk*(1-GIVEBACK)) why='ROT';
      else if(upl>=BIG_WIN) why='BIG';
      else if(r1<=0) why='SUNSET';
      else if(h.length>=4 && r1<med(h.slice(0,-1))*DECEL && r1>0) why='FADE';
      if(why){
        const r=await close(sym);
        log('HARVEST',sym,upl.toFixed(2),'peak',pk.toFixed(2),why,'r1='+r1.toFixed(2),'med='+med(h.slice(0,-1)).toFixed(2),r);
        peaks.delete(key);hist.delete(key);
      } else if(upl>=floor) log('RIDE',sym,upl.toFixed(2),'r1='+r1.toFixed(2),'(still growing)');
    }
    for(const k of peaks.keys()) if(!live.has(k)){peaks.delete(k);hist.delete(k)}
  }catch(e){log('cycle-err',String(e.message||e).slice(0,80))}
  const el=Date.now()-t0;
  if(el>240e3){log('cycle hung',el);process.exit(42)}
  await new Promise(r=>setTimeout(r,30000));
}

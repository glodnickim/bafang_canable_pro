const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const mod = require('module');
const root = path.join(__dirname, '..', 'ui', 'js', 'evistdrive');
const logs = []; const listeners = {};
global.window = { dispatchEvent() {}, addEventListener() {} };
global.__safety = { state: { isCanConnected: true }, socket: { addEventListener(type, fn) { (listeners[type] ||= []).push(fn); } }, logs };
const stub = (text) => `data:text/javascript,${encodeURIComponent(text)}`;
const shared = stub(`export const state=globalThis.__safety.state, socket=globalThis.__safety.socket; export const addLog=(...v)=>globalThis.__safety.logs.push(v); export const syncAllDeviceInfo=()=>{}, helpBadge=()=>null;`);
const common = stub(`export const el=()=>null, socketReady=()=>globalThis.__safety.state.isCanConnected, markReadNeeded=()=>{}, writeBankAndWait=async()=>({ok:true}), writeTuningAndWait=async()=>({ok:true}), saveToFlashAndWait=async()=>({ok:true}), readBankAndWait=async()=>({ok:true});`);
const legacy = stub(`export const syncAllCompatibilityData=async()=>{}, writeLegacyBlocks=async()=>({ok:true,written:[],uncertain:[]}), pendingLegacyChanges=()=>[], restoreLegacyDraft=()=>{}, LONG_WRITE_GAP_MS=0;`);
mod.registerHooks({
 resolve(specifier, context, next) {
  if (context.parentURL?.includes('/evistdrive/')) {
   if (specifier === '../shared.js') return {url:shared,shortCircuit:true};
   if (specifier === './common.js') return {url:common,shortCircuit:true};
   if (specifier === './legacy-params.js') return {url:legacy,shortCircuit:true};
   if (specifier === './dynamics.js') return {url:stub('export const restoreTuningFromRead=()=>{};'),shortCircuit:true};
   if (specifier === './limits.js') return {url:stub('export const writeSocFullThreshold=()=>null, pendingSocFullVolts=()=>null;'),shortCircuit:true};
  }
  return next(specifier, context);
 },
 load(url, context, next) {
  const result = next(url, context);
  if (url.endsWith('/v3-model-panel.js')) return {...result, source: fs.readFileSync(new URL(url),'utf8').replace('P.createModelClient(P.createSocketTransport(socket))','globalThis.__safety.client') + '\nexport { model as testModel };'};
  if (url.endsWith('/global-actions.js')) return {...result, source: fs.readFileSync(new URL(url),'utf8') + '\nexport { performSave, unsavedInRam };'};
  return result;
 }
});
let failures=0;
function check(name, ok) { console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}`); if (!ok) failures++; }
(async()=>{
 const P=await import(pathToFileURL(path.join(root,'v3-model-protocol.js')).href);
 const panel=await import(pathToFileURL(path.join(root,'v3-model-panel.js')).href);
 const actions=await import(pathToFileURL(path.join(root,'global-actions.js')).href);
 const m=panel.testModel; let fail4=false, fail5=false, persist='ok', mismatch=false, writes=[];
 const levels=P.factoryLevels(), rider=P.factoryRider();
 global.__safety.client={
  discover:async()=>({model:true,modelWritable:true,rider:true,persistState:0,carryV2:true}),
  read:async(i,v)=>{ if(fail4) throw Error('timeout'); const data=P.cloneLevels(levels); if(mismatch && v===P.VIEW.SAVED) data[0].carry++; return {levels:data,generation:1,rangeKnown:true}; },
  readRider:async()=>{if(fail5) throw Error('timeout'); return {rider:{...rider},generation:1};},
  write:async()=>{writes.push(4); return {ok:true,generation:1};}, writeRider:async()=>{writes.push(5); return {ok:true,generation:1};},
  persist:async()=>{if(persist==='timeout') throw Error('timeout'); return {ok:persist==='ok',text:'failed'};}
 };
 for(const [a,b] of [[true,false],[false,true],[true,true]]) {
  fail4=a; fail5=b; writes=[]; await panel.readModelFromBike(); await panel.writeAllLevels(); await panel.writeRider();
  check(`C02 timeout obj4=${a} obj5=${b}`, (!a || !writes.includes(4)) && (!b || !writes.includes(5)));
 }
 fail4=false; fail5=false; await panel.readModelFromBike();
 for(const fn of listeners.message || []) fn({data:'CAN_DEVICE_STATUS:LINK_LOST'});
 for(const fn of listeners.message || []) fn({data:'CAN_DEVICE_STATUS:CONNECTED'});
 writes=[]; await panel.writeAllLevels(); await panel.writeRider(); check('C02 reconnect requires new reads', writes.length===0);
 await panel.readModelFromBike();
 for(const kind of ['failure','timeout','mismatch']) {
  persist=kind==='mismatch'?'ok':kind; mismatch=kind==='mismatch'; logs.length=0; actions.markUnsavedInRam();
  let thrown = null; try { await actions.performSave('permanent'); } catch (error) { thrown = error; }
  check(`C01 permanent ${kind}`, !thrown && actions.unsavedInRam && logs.some(x=>x[0]==='ERR') && !logs.some(x=>String(x[1]).includes('Accepted as permanent')));
 }
 persist='ok'; mismatch=false; logs.length=0; actions.markUnsavedInRam(); await actions.performSave('permanent');
 check('C01 confirmed saved readback', !actions.unsavedInRam && logs.some(x=>String(x[1]).includes('Accepted as permanent')));
 for(const [from,to] of [[1,0],[4,0],[1,4],[3,4]]) for(const carry of [0,50]) {
  const before={...levels[0],mode:from,carry}; const after=panel.changeModeNative(before,to).level;
  const limits=(c)=>{if(!c)return [0,0]; const q=P.multiplierQ16(c), sq=Math.floor(q*q/65536); return [Math.min(3000,Math.floor((1200*sq+32768)/65536)),Math.min(50,Math.floor((15*sq+32768)/65536))];};
  const x=limits(carry), y=limits(after.carry);
  check(`C03 ${from}->${to} carry=${carry}`, after.carry===carry && y[0]<=x[0] && y[1]<=x[1]);
 }
 if(failures){console.error(`v3_save_safety: ${failures} failure(s)`);process.exitCode=1;}else console.log('v3_save_safety: all checks passed');
})().catch(e=>{console.error(e);process.exitCode=1;});


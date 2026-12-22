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
 // ---- Boost (0x6038): same save path, never in the way of levels and rider ----
 let caps={model:true,modelWritable:true,rider:true,persistState:0,carryV2:true};
 let stored=P.boostDefaults(), boostMode='ok', boostSaved=true; const frames=[];
 global.__safety.client.discover=async()=>caps;
 global.__safety.client.write=async(first,data)=>{writes.push(4); levels.splice(first-1,data.length,...P.cloneLevels(data)); return {ok:true,generation:1};};
 global.__safety.client.readBoost=async()=>{frames.push('R'); return {...stored,saved:boostSaved};};
 global.__safety.client.writeBoost=async(v)=>{frames.push('W'); if(boostMode==='fail') return {ok:false,text:'odrzucono'}; if(boostMode==='mismatch') return {ok:false,text:'różni się'}; stored={...v}; return {ok:true,saved:boostSaved};};

 await panel.readModelFromBike(); writes=[]; frames.length=0;
 m.levels[0].carry += 1; m.boost.strength = 25;
 check('no bit 20: Boost not listed', panel.pendingChanges().every(x=>!x.startsWith('Boost')));
 check('no bit 20: levels save and no Boost frame', await panel.saveToBike() && writes.includes(4) && frames.length===0);
 check('no bit 20: backup has no Boost', !('boost' in panel.modelForBackup()));
 check('no bit 20: Boost in a file is refused with a reason', panel.loadModelFromBackup({boost:P.boostDefaults()}).skipped.some(x=>x.startsWith('Boost')) && !m.boostBaseline);

 caps={...caps,boost:true};
 await panel.readModelFromBike();
 check('read gives Boost and its baseline', m.boostBaseline?.strength===20 && m.boostSaved===true && panel.pendingChanges().length===0);
 m.boost.strength=25; frames.length=0;
 check('change summary names the field', panel.pendingChanges().join()==='Boost: siła');
 check('confirmed Boost save', await panel.saveToBike() && stored.strength===25 && m.saveResult.ok && panel.pendingChanges().length===0 && /Zapisano na stałe/.test(m.saveResult.text));

 for(const kind of ['fail','mismatch']) {
  boostMode=kind; const want=kind==='fail'?30:20, was=m.boostBaseline.duration; m.boost.duration=want; m.levels[0].carry += 1; writes=[]; logs.length=0;
  const result=await panel.saveToBike();
  check(`Boost ${kind}: edit kept, reported, not presented as saved`, !result && !m.saveResult.ok && m.boost.duration===want && m.boostBaseline.duration===was
    && panel.pendingChanges().some(x=>x.startsWith('Boost')) && logs.some(x=>x[0]==='ERR') && !/Zapisano na stałe/.test(m.saveResult.text));
  check(`Boost ${kind}: levels were still sent before it`, writes.includes(4));
  boostMode='ok'; await panel.saveToBike();
 }
 boostSaved=false; m.boost.duration=40;
 const realSetTimeout=global.setTimeout; global.setTimeout=(fn)=>realSetTimeout(fn,0);
 await panel.saveToBike(); global.setTimeout=realSetTimeout;
 check('Boost accepted but b6=0: said so, not called permanent', /jeszcze nie zapisany na stałe/.test(m.saveResult.text) && !/^Zapisano na stałe/.test(m.saveResult.text));
 boostSaved=true;

 m.boost.duration=50; frames.length=0; logs.length=0;
 await actions.performSave('temporary');
 check('global "this ride only" does not send Boost', !frames.includes('W') && m.boost.duration===50);
 await actions.performSave('permanent');
 check('global permanent save sends Boost', frames.includes('W') && stored.duration===50);
 boostMode='fail'; m.boost.duration=60; logs.length=0; actions.markUnsavedInRam();
 await actions.performSave('permanent');
 check('global save: Boost failure reported, edit kept', actions.unsavedInRam && m.boost.duration===60 && logs.some(x=>x[0]==='ERR' && /Boost/.test(x[1])) && !logs.some(x=>String(x[1]).includes('Accepted as permanent')));
 boostMode='ok';

 await panel.readModelFromBike();
 const file=panel.modelForBackup();
 m.boost.strength=10;
 panel.loadModelFromBackup({levels:file.levels, rider:null});
 check('old backup without Boost does not change Boost', m.boost.strength===10);
 check('backup with Boost restores it as an unsaved edit', panel.loadModelFromBackup({boost:{...file.boost,strength:30}}).loaded.includes('Boost') && m.boost.strength===30);
 check('bad Boost in a file is skipped', panel.loadModelFromBackup({boost:{...file.boost,strength:99}}).skipped.length===1 && m.boost.strength===30);
 panel.restoreModelFromRead();
 check('undo returns to the read Boost', m.boost.strength===m.boostBaseline.strength);
 check('effective current: min(set, limit+2, 16), else none', panel.boostCurrentA(160,15)===16 && panel.boostCurrentA(160,12)===14 && panel.boostCurrentA(150,15)===null && panel.boostCurrentA(0,15)===null && panel.boostCurrentA(160,18)===null);
 if(failures){console.error(`v3_save_safety: ${failures} failure(s)`);process.exitCode=1;}else console.log('v3_save_safety: all checks passed');
})().catch(e=>{console.error(e);process.exitCode=1;});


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
const common = stub(`export const el=()=>null, socketReady=()=>globalThis.__safety.state.isCanConnected, markReadNeeded=()=>{}, writeBankAndWait=async()=>{globalThis.__safety.hook?.('bank'); return {ok:true};}, writeTuningAndWait=async()=>{globalThis.__safety.hook?.('tuning'); return {ok:true};}, saveToFlashAndWait=async()=>{globalThis.__safety.hook?.('flash'); return {ok:true};}, readBankAndWait=async()=>{globalThis.__safety.hook?.('readBank'); return {ok:true};};`);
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
  if (url.endsWith('/global-actions.js')) return {...result, source: fs.readFileSync(new URL(url),'utf8') + '\nexport { performSave, unsavedInRam, writeScope, describeScope };'};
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
  discover:async()=>({model:true,modelWritable:true,rider:true,caps:P.RIDER_REQUIRED_CAPS,persistState:0,carryV2:true}),
  read:async(i,v)=>{ if(fail4) throw Error('timeout'); const data=P.cloneLevels(levels); if(mismatch && v===P.VIEW.SAVED) data[0].carry++; return {levels:data,generation:1,rangeKnown:true}; },
  readRider:async()=>{if(fail5) throw Error('timeout'); return {rider:{...rider},wire:{flags:7,tHold100ms:20},generation:1};},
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
 let caps={model:true,modelWritable:true,rider:true,caps:P.RIDER_REQUIRED_CAPS,persistState:0,carryV2:true};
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
  boostMode=kind; const want=kind==='fail'?50:20, was=m.boostBaseline.duration; m.boost.duration=want; m.levels[0].carry += 1; writes=[]; logs.length=0;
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
 for (const [legacy, expected] of [[0, 0], [160, 20], [120, 35]]) {
  m.boostBaseline = {...m.boost, extraDeciamp:35}; m.boost.extraDeciamp = 50;
  const result = panel.loadModelFromBackup({boost:{...file.boost, schema:1, extraDeciamp:null, legacyCurrent:legacy}});
  check(`legacy backup ${legacy}`, m.boost.extraDeciamp===expected && (legacy !== 120 || result.skipped.length===1));
 }
 m.boost = {...m.boost, schema:2, extraDeciamp:200}; delete m.boost.legacyCurrent; m.boostBaseline = {...m.boost, extraDeciamp:20};
 panel.loadModelFromBackup({boost:{...m.boost, schema:1, extraDeciamp:null, legacyCurrent:130}});
 check('old backup: the current read from the motor stays, not an unsaved edit', m.boost.extraDeciamp===20, JSON.stringify(m.boost));
 m.boost = {...file.boost, schema:1, extraDeciamp:null, legacyCurrent:120}; m.boostBaseline = {...m.boost};
 panel.loadModelFromBackup({boost:file.boost});
 check('new backup keeps legacy current', m.boost.schema===1 && m.boost.legacyCurrent===120);
 m.boost = {...file.boost}; m.boostBaseline = {...file.boost};


 // ---- review: nothing that was not sent, or not stored by the controller, is called saved ----
 const fire=(data)=>{for(const fn of listeners.message || []) fn({data});};
 const drop=()=>{global.__safety.state.isCanConnected=false; fire('CAN_DEVICE_STATUS:LINK_LOST');};
 const back=()=>{global.__safety.state.isCanConnected=true; fire('CAN_DEVICE_STATUS:CONNECTED');};
 const realTimer=global.setTimeout; global.setTimeout=(fn)=>realTimer(fn,0);
 const claimed=()=>logs.some(x=>String(x[1]).includes('Accepted as permanent'));
 const said=(pattern)=>logs.some(x=>pattern.test(String(x[1])));
 let bikeRider={...rider}, storedAfter=0, reads=0, trace=[], cutAt=-1;
 const call=(name)=>{ if(!global.__safety.state.isCanConnected) throw Error('not connected'); trace.push(name); if(trace.length-1===cutAt){drop(); throw Error('link lost at '+name);} };
 global.__safety.hook=call;
 Object.assign(global.__safety.client, {
  discover:async()=>{call('discover'); return caps;},
  read:async(i,v)=>{call('read'+v); return {levels:P.cloneLevels(levels),generation:1,rangeKnown:true};},
  readRider:async()=>{call('readRider'); return {rider:{...bikeRider},wire:{flags:7,tHold100ms:20},generation:1};},
  write:async(first,data)=>{call('write4'); levels.splice(first-1,data.length,...P.cloneLevels(data)); return {ok:true,generation:1};},
  writeRider:async(r)=>{call('write5'); bikeRider={...r}; return {ok:true,generation:1};},
  persist:async()=>{call('persist'); return {ok:true};},
  readBoost:async()=>{call('readBoost'); return {...stored,saved:++reads>storedAfter};},
  writeBoost:async(v)=>{call('writeBoost'); stored={...v}; reads=0; return {ok:true,saved:storedAfter===0};},
 });
 const start=async()=>{ cutAt=-1; back(); storedAfter=0; reads=0; await panel.readModelFromBike(); m.saveResult=null; logs.length=0; trace=[]; actions.markUnsavedInRam(); };
 const edit=()=>{ m.levels[0].carry = m.levels[0].carry===50?51:50; m.rider.iqMinLow = m.rider.iqMinLow===30?31:30; m.boost.strength = m.boost.strength===25?26:25; return {carry:m.levels[0].carry, iq:m.rider.iqMinLow, strength:m.boost.strength}; };
 const kept=(e)=>m.levels[0].carry===e.carry && m.rider.iqMinLow===e.iq && m.boost.strength===e.strength;

 await start(); let e=edit(); drop(); back();
 const dialog=actions.describeScope(actions.writeScope(),'permanent').skipped.join(' | ');
 check('reconnected: the dialog names what will not be sent', ['V3 modes','V3 rider','V3 Boost'].every(n=>new RegExp(n+' [^|]*NOT sent').test(dialog)));
 await actions.performSave('permanent');
 check('reconnected: unsent edits stay unsaved and are not called permanent', actions.unsavedInRam && !claimed() && kept(e) && said(/NOT sent[^.]*V3 modes, V3 rider, V3 Boost/));
 await start(); e={strength: m.boost.strength===25?26:25}; m.boost.strength=e.strength; drop(); back(); await panel.readModelFromBike(); m.boost.strength=e.strength; m.readOk.boost=false; logs.length=0; actions.markUnsavedInRam();
 await actions.performSave('permanent');
 check('only Boost unsendable: still unsaved and named', actions.unsavedInRam && !claimed() && said(/NOT sent[^.]*V3 Boost/) && !trace.includes('writeBoost'));

 await start(); edit(); storedAfter=1000; await actions.performSave('permanent');
 check('b6 stays 0: unsaved, "przyjęty, jeszcze nie zapisany"', actions.unsavedInRam && !claimed() && said(/przyjęty, jeszcze nie zapisany na stałe/));
 logs.length=0; await actions.performSave('permanent');
 check('a second save still does not claim it while b6 is 0', actions.unsavedInRam && !claimed());
 await start(); edit(); storedAfter=3; await actions.performSave('permanent');
 check('b6 turns 1 during the wait: permanent', !actions.unsavedInRam && claimed());

 // ---- review R2: b6=0 on a plain read is not "a save in progress" ----
 await start(); storedAfter=1; reads=0; await panel.readModelFromBike(); logs.length=0; trace=[];
 check('new controller, b6=0: not taken for our pending write', m.boostSaved===false && !m.boostPending);
 check('the dialog names Boost in a permanent save', /V3 Boost/.test(actions.describeScope(actions.writeScope(),'permanent').included.join(' | ')));
 storedAfter=2; await actions.performSave('permanent');
 check('new controller, nothing edited: written once, then permanent', trace.filter(n=>n==='writeBoost').length===1 && claimed() && !actions.unsavedInRam);
 await start(); m.boost.strength=m.boost.strength===25?26:25; storedAfter=1000; await actions.performSave('permanent');
 check('our write, b6=0: pending', m.boostPending);
 trace=[]; logs.length=0; await actions.performSave('permanent');
 check('pending write is awaited, not repeated', !trace.includes('writeBoost') && trace.includes('readBoost') && !claimed());
 drop(); back(); logs.length=0; await actions.performSave('permanent');
 check('pending Boost, reconnected without a read: not called permanent', actions.unsavedInRam && !claimed() && said(/V3 Boost/));
 storedAfter=0; await panel.readModelFromBike(); logs.length=0; await actions.performSave('permanent');
 check('read after reconnect says stored: pending cleared', !m.boostPending && claimed());

 // ---- review R3: the controller restarts or is swapped while our write is pending ----
 const restartAfterWrite=(goodReads)=>{ let left=goodReads; const old={...stored}; const write=global.__safety.client.writeBoost; global.__safety.client.writeBoost=async(v)=>{const r=await write(v); global.__safety.client.readBoost=async()=>{trace.push('readBoost'); return left-->0 ? {...stored,saved:false} : {...old,saved:true};}; return {...r,saved:false};}; };
 const boostClient={readBoost:global.__safety.client.readBoost, writeBoost:global.__safety.client.writeBoost};
 for(const [path,goodReads] of [['global',0],['panel',0],['panel',1],['panel',3]]){
  await start(); const want=m.boost.strength===25?26:25; m.boost.strength=want; restartAfterWrite(goodReads);
  if(path==='global') await actions.performSave('permanent'); else await panel.saveToBike();
  const text=path==='global'?logs.map(x=>x[1]).join('|'):m.saveResult.text;
  check(`${path}, ${goodReads} good reads: restart before the store is not called permanent, edit kept`, !claimed() && !/^Zapisano na stałe/.test(text) && /zapisz jeszcze raz|różni się/.test(text) && m.boost.strength===want && panel.pendingChanges().length>0 && !m.boostPending);
  Object.assign(global.__safety.client,boostClient);
 }
 await start(); m.boostPending=true; stored={...stored,strength:stored.strength===10?11:10}; storedAfter=1000; await panel.readModelFromBike();
 check('read shows other values: nothing pending', !m.boostPending);
 m.boostPending=true; const capsBefore=caps; caps=null; await panel.readModelFromBike(); caps=capsBefore;
 check('controller without capabilities: nothing pending', !m.boostPending);

 // ---- the link drops at every single call of both save paths ----
 global.__safety.state.ebicsReceivedBanks=[true]; global.__safety.state.tuningSynced=true; global.__safety.state.lastTuning={};
 global.__safety.state.lastBanks=[{active_bank:0,levels:[{minimum_pedal_load_kg:4,riding_minimum_pedal_load_kg:3}]}];
 const press=()=>{ const lv=global.__safety.state.lastBanks[0].levels[0]; lv.minimum_pedal_load_kg = lv.minimum_pedal_load_kg===4?5:4; };
 await start(); edit(); storedAfter=2; await actions.performSave('permanent');
 const globalSteps=[...trace];
 check('global dry run goes through every step', claimed() && ['bank','write4','write5','tuning','persist','flash','writeBoost','readBoost'].every(n=>globalSteps.includes(n)));
 for(let i=0;i<globalSteps.length;i++){
  await start(); e=edit(); storedAfter=2; cutAt=i; await actions.performSave('permanent');
  check(`global save interrupted at #${i} ${globalSteps[i]}: unsaved, not claimed, edits on screen`, actions.unsavedInRam && !claimed() && kept(e));
 }
 await start(); edit(); press(); storedAfter=2; await panel.saveToBike();
 const panelSteps=[...trace];
 check('panel dry run goes through every step', m.saveResult.ok && ['write4','write5','bank','persist','flash','writeBoost','readBank','read0','readBoost'].every(n=>panelSteps.includes(n)));
 for(let i=0;i<panelSteps.length;i++){
  await start(); e=edit(); press(); storedAfter=2; cutAt=i;
  const ok=await panel.saveToBike();
  const text=m.saveResult?.text || '';
  const honest = ok ? /jeszcze nie zapisany na stałe/.test(text) && !/^Zapisano na stałe/.test(text)
   : !m.saveResult.ok && kept(e) && panel.pendingChanges().some(x=>x.startsWith('Boost')) && panel.pendingChanges().some(x=>x.startsWith('P1'));
  check(`panel save interrupted at #${i} ${panelSteps[i]}: not claimed, edits kept`, honest);
 }
 back(); global.__safety.hook=null; global.setTimeout=realTimer;
 if(failures){console.error(`v3_save_safety: ${failures} failure(s)`);process.exitCode=1;}else console.log('v3_save_safety: all checks passed');
})().catch(e=>{console.error(e);process.exitCode=1;});


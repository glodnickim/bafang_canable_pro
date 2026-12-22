// The top bar's permanent save, run end to end (real global-actions.js + legacy-params.js) against a
// bike that behaves like parser.c / 0x3203: it replaces or refuses values and writes flash at once.
const path = require('path');
const { pathToFileURL } = require('url');
const mod = require('module');
const fs = require('fs');
const dir = path.join(__dirname, '..', 'ui', 'js', 'evistdrive');
let failures = 0;
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` ${detail}`}`); if (!ok) failures++; };
const clone = (v) => JSON.parse(JSON.stringify(v));

const T = globalThis.__T = {
    state: { isCanConnected: true, lastBanks: [{}, {}], ebicsReceivedBanks: { 0: true, 1: true }, lastTuning: {}, tuningSynced: true, controllerErrors: [] },
    sent: [], logs: [], bankOk: true, persistOk: true, saveOk: true, onSend: () => {},
};
T.socket = { readyState: 1, send(text) { T.sent.push(text); T.onSend(text); } };
globalThis.WebSocket = { OPEN: 1 };
globalThis.window = { dispatchEvent() {}, addEventListener() {} };
globalThis.document = { getElementById: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} };
globalThis.confirm = () => true;

const stub = (text) => `data:text/javascript,${encodeURIComponent(text)}`;
const wheels = JSON.stringify([{ text: '29', code: [0xD1, 1] }]);
const STUBS = {
    '../shared.js': `const T=globalThis.__T; export const state=T.state, socket=T.socket; export const addLog=(...a)=>T.logs.push(a), syncAllDeviceInfo=()=>{}, sendCustomFrame=()=>{}, encodeToHex=()=>'', helpBadge=()=>null, isEbicsConnected=()=>true; export const wheelDiameterTable=${wheels}, errorDescriptions={}, errorRecommendations={}; export const delay=()=>Promise.resolve(); export const waitFor=async(p)=>{await null; return p();};`,
    './common.js': `const T=globalThis.__T; export const el=()=>null, socketReady=()=>true, updateFieldDisplays=()=>{}, registerFieldDisplay=()=>{}, markReadNeeded=()=>{}; export const writeBankAndWait=async()=>{T.sent.push('BANK'); return T.bankOk?{ok:true}:{ok:false,reason:'rejected'};}; export const writeTuningAndWait=async()=>({ok:true}), saveToFlashAndWait=async()=>{T.sent.push('SAVE_BANKS'); return T.saveOk?{ok:true}:{ok:false,reason:'rejected'};};`,
    './editable-chart.js': 'export const chartHost=()=>null, frozenAxis=()=>null, drawEditable=()=>{}, handleTraces=()=>[], fieldHandle=()=>null, handleEditor=()=>null;',
    './v3-model-panel.js': `const T=globalThis.__T; export const readModelFromBike=async()=>true, restoreModelFromRead=()=>'', v3ModelScope=()=>({writable:true,dirty:true,riderWritable:false,riderDirty:false}), writeAllLevels=async()=>{if(T.v3Throws) throw Error('socket closed'); T.sent.push('V3');return true;}, writeRider=async()=>true, writeBoost=async()=>true, awaitBoostStored=async()=>true, beginModelSave=()=>({values:{}}), endModelSave=()=>{}, saveOutcome=()=>({late:[],lost:false,boostDiffers:false}), persistModel=async()=>{T.sent.push('PERSIST');return T.persistOk;}, v3Saving=()=>false;`,
    './dynamics.js': "export const restoreTuningFromRead=()=>'';",
    './limits.js': 'export const writeSocFullThreshold=()=>null, pendingSocFullVolts=()=>null;',
};
const only = (parent) => /(global-actions|legacy-params)\.js$/.test(parent || '');
mod.registerHooks({
    resolve(specifier, context, next) {
        return only(context.parentURL) && STUBS[specifier] ? { url: stub(STUBS[specifier]), shortCircuit: true } : next(specifier, context);
    },
    load(url, context, next) {
        const result = next(url, context);
        if (url.endsWith('/global-actions.js')) return { ...result, source: `${fs.readFileSync(new URL(url), 'utf8')}\nexport { performSave, undoScreenChanges, unsavedInRam };` };
        return result;
    },
});

(async () => {
    const A = await import(pathToFileURL(path.join(dir, 'global-actions.js')).href);
    const L = await import(pathToFileURL(path.join(dir, 'legacy-params.js')).href);
    const S = T.state;
    const flash = {
        p1: {
            system_voltage: 48, current_limit: 15, overvoltage: 59, undervoltage_under_load: 38998, battery_capacity: 14000,
            limp_mode_soc_limit: 255, limp_mode_soc_limit_stage2: 255, battery_recovery_voltage: 10, par1_value_offset_6: 50, coaster_brake: true, speedmeter_magnets_number: 1, current_loading_time: 0.1,
        },
        speed: { speed_limit: 25, circumference: 2218, wheel_diameter: { text: '29', code: [0xD1, 1] } },
    };
    let override = null; let silent = false;
    T.onSend = (text) => {
        if (text.startsWith('WRITE_LONG_P1:')) {
            const v = JSON.parse(text.slice(14));
            if (v.current_limit > 40) v.current_limit = 15;
            Object.assign(flash.p1, v, override || {});
        } else if (text.startsWith('WRITE_LONG_SPEED:')) {
            const v = JSON.parse(text.slice(17));
            if (v.speed_limit > 60) S.lastErrorAck = { cmdCode: 0x32, subCode: 3, at: Date.now() };
            else Object.assign(flash.speed, v);
        } else if (silent) return;
        else if (text === 'READ:2:96:17') { S.lastControllerP1 = clone(flash.p1); L.updateLegacyParamsUI('controller_params_1'); }
        else if (text === 'READ:2:50:3') { S.controllerSpeedParams = clone(flash.speed); L.updateLegacyParamsUI('controller_speed_params'); }
    };
    const readAll = async () => { S.ebicsCompatibilityReceived = {}; T.onSend('READ:2:96:17'); T.onSend('READ:2:50:3'); };
    const save = async () => { T.sent.length = 0; T.logs.length = 0; await A.performSave('permanent'); return T.logs.map((l) => `${l[0]} ${l[1]}`).join('\n'); };
    const wrote = (what) => T.sent.some((s) => s.startsWith(what));
    const draft = () => S.ebicsCompatibilityDraft;

    await readAll();
    let log = await save();
    check('only Assist changed: P1 and speed not sent', !wrote('WRITE_LONG') && wrote('V3') && /Accepted as permanent/.test(log), log);

    draft().p1.current_limit = 20;
    log = await save();
    check('changed P1: written, read back, speed left alone', flash.p1.current_limit === 20 && wrote('WRITE_LONG_P1') && !wrote('WRITE_LONG_SPEED')
        && /Stored and checked by reading back: limits and system \(Maximum battery current 20 A\)/.test(log), log);
    check('then nothing is pending', L.pendingLegacyChanges().length === 0);

    draft().p1.current_limit = 41;
    log = await save();
    check('41 A: refused before sending, no success, edit stays', !wrote('WRITE_LONG') && !wrote('V3') && !/Accepted|Stored/.test(log) && flash.p1.current_limit === 20
        && draft().p1.current_limit === 41 && /Nothing was changed on the bike/.test(log), log);

    draft().p1.current_limit = 30; override = { current_limit: 15 };
    log = await save();
    check('controller stored something else: error with both values, save stops', /sent 30 A, the controller has 15 A/.test(log) && !/Accepted|Stored and/.test(log) && !wrote('V3'), log);
    check('... and the edit is still pending against the real value', L.pendingLegacyChanges().join() === 'Maximum battery current 15 A → 30 A', L.pendingLegacyChanges().join());
    override = null;

    draft().p1.current_limit = 25; T.bankOk = false;
    log = await save();
    check('later step fails: says what is already permanent', /Stopped: bank 1/.test(log) && /Already stored permanently: limits and system/.test(log) && !/Nothing was/.test(log), log);
    T.bankOk = true;

    T.persistOk = false; log = await save();
    check('V3 persist refused: no success, marked unsaved', !/Accepted as permanent/.test(log) && A.unsavedInRam && !wrote('SAVE_BANKS'), log);
    T.persistOk = true;
    log = await save();
    check('... and saving again makes it permanent', wrote('PERSIST') && /Accepted as permanent/.test(log) && !A.unsavedInRam, log);

    draft().p1.current_limit = 22; T.v3Throws = true;
    log = await save();
    check('exception mid-save: still says what is permanent and what is not', /interrupted: socket closed/.test(log) && /Already stored permanently: limits and system/.test(log)
        && /Active until power-off only: bank 1, bank 2/.test(log) && !S.bikeBusy, log);
    T.v3Throws = false;

    draft().p1.current_limit = 24; const answer = T.onSend;
    T.onSend = (text) => { answer(text); if (text.startsWith('WRITE_LONG_P1:')) { S.ebicsCompatibilityReceived = {}; } };
    log = await save();
    check('link lost mid-save (possibly another bike): no success, save stops', /connection was interrupted/.test(log) && !/Stored and|Accepted/.test(log) && !wrote('V3'), log);
    T.onSend = answer; await readAll();

    S.bikeBusy = 'reading'; log = await save();
    check('a save does not start during a read', T.sent.length === 0 && /Still reading/.test(log), log);
    S.bikeBusy = null;

    T.saveOk = false; log = await save();
    check('SAVE_BANKS refused: no success, V3 reported as already permanent', !/Accepted as permanent/.test(log) && A.unsavedInRam
        && /Already stored permanently: V3 modes/.test(log) && !/only:[^.]*V3/.test(log), log);
    T.saveOk = true;

    draft().speed.speed_limit = 30; draft().speed.circumference = 2100;
    A.undoScreenChanges();
    check('undo goes back to the speed and wheel that were read', draft().speed.speed_limit === 25 && draft().speed.circumference === 2218, JSON.stringify(draft().speed));

    draft().speed.circumference = 2100;
    log = await save();
    check('wheel: written and checked', flash.speed.circumference === 2100 && /Stored and checked/.test(log) && !wrote('WRITE_LONG_P1'), log);

    draft().p1.battery_capacity = 17000; silent = true;
    log = await save();
    check('no answer to the fresh read: nothing sent', !wrote('WRITE_LONG') && flash.p1.battery_capacity === 14000 && S.lastControllerP1 !== null, log);
    silent = false;

    // a file: every field counts as an edit until it has been compared with the bike
    S.lastControllerP1 = { ...clone(flash.p1), battery_capacity: 9000 };
    L.updateLegacyParamsUI('controller_params_1', { fromFile: true });
    check('loaded file is pending, not "read"', L.pendingLegacyChanges().length === 12, L.pendingLegacyChanges().length);
    log = await save();
    check('saving the file writes it to the bike', flash.p1.battery_capacity === 9000 && /Stored and checked/.test(log), log);

    if (failures) { console.error(`legacy_save_flow: ${failures} failure(s)`); process.exitCode = 1; } else console.log('legacy_save_flow: all checks passed');
})().catch((e) => { console.error(e); process.exitCode = 1; });

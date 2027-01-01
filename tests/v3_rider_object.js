// V3 object 5 "rowerzysta i sprzęt", capability gates (bit 8 / bit 11) and the chart math
// (effort map, Start target, hold model minimum). Spec: integration/roadmap/V3_PLAN_WDROZENIA_20261114_PL.md,
// object 5 hold model fields: integration/roadmap/V3_NACISK_PODTRZYMANIE_20261115_PL.md.
// Imports the real browser module.
const path = require('path');
const { pathToFileURL } = require('url');

let failures = 0;
function check(name, ok, detail = '') {
    if (ok) console.log(`  PASS ${name}`);
    else { failures++; console.error(`  FAIL ${name} ${detail}`); }
}
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `(got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`);
const near = (name, got, want, tol = 1e-9) => check(name, Math.abs(got - want) <= tol, `(got ${got}, want ${want})`);
const throwsMsg = (name, fn, part) => {
    try { fn(); check(name, false, '(did not throw)'); } catch (e) { check(name, e.message.includes(part), `(message "${e.message}")`); }
};

(async () => {
    const P = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'js', 'evistdrive', 'v3-model-protocol.js')).href);
    const seal = (b) => { const c = P.crc16(b, b.length - 2); b[b.length - 2] = c & 0xFF; b[b.length - 1] = c >> 8; return b; };

    const boost = { ...P.factoryLevels()[4], range: 50 };
    near('factory preview BOOST full effort (firmware V3_BOOST_E_FULL_Q12 3000)', P.effortFull(boost), 3000 / 4096);
    near('new range 100 halves BOOST', P.effortFull({ ...boost, range: 100 }), 1500 / 4096);
    near('factory preview SPORT+ full effort 1.0', P.effortFull(P.factoryLevels()[3]), 1);
    const rider = P.factoryRider();
    eq('editable rider has only current settings', rider, { riderStrengthX10kg: 600, iqMinLow: 14, iqMinHigh: 21 });
    const w = P.encodeRiderWrite(rider);
    eq('current rider wire bytes and required capabilities', [...w.slice(10, 14), ...w.slice(16, 24)], [0, 0x38, 0x0c, 0, 0x58, 2, 14, 0, 21, 0, 7, 20]);
    eq('current rider roundtrip', P.decodeRiderObject(w).rider, rider);
    for (let flags = 0; flags < 64; flags++) for (const hold of [5, 20, 40]) {
        const bytes = w.slice(); bytes[22] = flags; bytes[23] = hold; seal(bytes);
        const back = P.decodeRiderObject(bytes);
        if (!P.ridersEqual(back.rider, rider) || back.wire.flags !== flags || back.wire.tHold100ms !== hold) throw Error('historical bytes altered editable rider');
        if (P.riderOptionsActive(back.wire) !== ((flags & 0x37) !== 7 || hold !== 20)) throw Error('historical option detection');
        const write = P.encodeRiderWrite({ ...back.rider, effortMap: false, holdModel: false, mapV2: false, hardMin: true, legacyRange: true, tHold100ms: 5 });
        if (write[22] !== 7 || write[23] !== 20) throw Error('stale properties changed write');
    }
    for (let flags = 64; flags < 256; flags++) {
        const bytes = w.slice(); bytes[22] = flags; seal(bytes);
        throwsMsg(`unknown flag byte ${flags}`, () => P.decodeRiderObject(bytes), 'zarezerwowane');
    }
    for (const hold of [0, 4, 41, 255]) {
        const bytes = w.slice(); bytes[23] = hold; seal(bytes);
        throwsMsg(`invalid hold ${hold}`, () => P.decodeRiderObject(bytes), 'poza zakresem');
    }
    for (const invalid of [{riderStrengthX10kg:99}, {riderStrengthX10kg:601}, {iqMinLow:43}, {iqMinHigh:121}, {riderStrengthX10kg:300.5}]) check('invalid editable rider rejected', P.validateRider({...rider,...invalid}).length>0);
    eq('wide strength accepted', P.validateRider({...rider,strengthWide:true,riderStrengthX10kg:1350}), []);
    const bad = w.slice(); bad[17] ^= 1; throwsMsg('CRC rejected', () => P.decodeRiderObject(bad), 'CRC');
    const capsWith = (mask) => { const b = new Uint8Array(30); b[0]=0x42; b[1]=0x56; b[2]=2; b[3]=2; for(let i=0;i<4;i++) b[12+i]=(mask >>> (8*i))&255; return seal(b); };
    const modelCaps = P.CAP_MODEL | P.CAP_MODEL_WRITABLE;
    for (const missing of [P.CAP_RIDER, P.CAP_RIDER_HOLD, P.CAP_RIDER_MAP_V2, P.CAP_SOFT_MIN, P.CAP_FULL_EFFORT_RANGE]) {
        const log=[];
        const c = P.createModelClient({ caps: async()=>capsWith(modelCaps | (P.RIDER_REQUIRED_CAPS & ~missing)), read:async(req)=>{log.push(req[0]);const b=P.encodeModelWrite(1,P.factoryLevels());b[6]=0;b[9]=req[2];return seal(b);}, write:async(b)=>{log.push(b[2]);return {ok:true};} });
        await c.discover();
        check(`missing ${missing}: rider write blocked`, !(await c.writeRider(rider)).ok);
        let blocked=false;try{await c.readRider();}catch(e){blocked=e.message===P.RIDER_TOO_OLD;}
        check(`missing ${missing}: rider read blocked without traffic`, blocked && log.length===0);
        await c.read(0,P.VIEW.CONFIGURED);check('object 4 still works',log.includes(4));
    }
    for(const flags of [7,0x30,0x0f]) {
        const log=[];let stored=w.slice();
        const c=P.createModelClient({caps:async()=>capsWith(modelCaps|P.RIDER_REQUIRED_CAPS),write:async(b)=>{log.push(b[2]);stored=b.slice();stored[22]=flags;seal(stored);return {ok:true};},read:async()=>stored});
        await c.discover();const result=await c.writeRider(rider);
        check(`save verifies fixed flags (${flags})`,result.ok===(flags===7)&&log.length===1);
    }

    // An accepted write whose readback has other values is reported, for each editable field.
    for (const other of [{ riderStrengthX10kg: 590 }, { iqMinLow: 13 }, { iqMinHigh: 43 }]) {
        const c = P.createModelClient({ caps: async () => capsWith(modelCaps | P.RIDER_REQUIRED_CAPS), write: async () => ({ ok: true }), read: async () => P.encodeRiderWrite({ ...rider, ...other }) });
        await c.discover(); const result = await c.writeRider(rider);
        check(`readback mismatch reported ${JSON.stringify(other)}`, result.ok === false && /różni/.test(result.text));
    }
    // Firmware with schema 1 levels: the client writes back in the version it read.
    {
        const sizes = [];
        const c = P.createModelClient({ caps: async () => capsWith(modelCaps), write: async (b) => { sizes.push(b.length); return { ok: true }; },
            read: async (req) => { const b = P.encodeModelWrite(1, P.factoryLevels(), { schemaVersion: 1 }); b[6] = 0; b[9] = req[2]; return seal(b); } });
        await c.discover(); await c.read(0, P.VIEW.CONFIGURED);
        const result = await c.write(1, P.factoryLevels());
        check('schema 1 levels written as schema 1 (68 B)', result.ok === true && sizes[0] === 68, JSON.stringify([sizes, result]));
    }

    // ---- Asysta cap 800 % (OWNER-DEC-20261118-ASSIST-800, firmware cap bit 14) ----
    const lvB = P.factoryLevels();
    P.setAssistCap(true);
    eq('BOOST assist 100 capped at 800 %', P.effectiveValues({ ...lvB[4], assist: 100 }).ratioPct, 800);
    near('BOOST assist 50 = 525 %', P.effectiveValues(lvB[4]).ratioPct, 500);
    eq('ECO assist 100 = 190 % (below cap)', Math.round(P.effectiveValues({ ...lvB[0], assist: 100 }).ratioPct), 200);
    P.setAssistCap(false);
    eq('0.707 (no bit 14): BOOST assist 100 = 1050 %', P.effectiveValues({ ...lvB[4], assist: 100 }).ratioPct, 1000);
    P.setAssistCap(true);
    eq('CAPS bit 14 parsed', P.CAP_ASSIST_800, 1 << 14);

    // ---- chart math ----
    near('T_max at 0 rpm = T0', P.tMaxKg(0, 30), 30);
    near('T_max at 95 rpm', P.tMaxKg(95, 30), 15.75);
    near('T_max capped at 150 rpm', P.tMaxKg(180, 30), P.tMaxKg(150, 30));
    near('u(0.3) linear', P.effortCurve(0.3), 0.18);
    near('u(0.6) knee = 0.8', P.effortCurve(0.6), 0.44);
    near('u(0.8) after knee', P.effortCurve(0.8), 0.72);
    eq('u(1) and above = 1', [P.effortCurve(1), P.effortCurve(1.7)], [1, 1]);
    eq('u(<=0) = 0', [P.effortCurve(0), P.effortCurve(-1)], [0, 0]);
    const lv = P.factoryLevels();
    near('e_full S at range 50', P.effortFull(lv[2]), 1);
    near('e_full S at range 100 halves', P.effortFull({ ...lv[2], range: 100 }), 0.5);
    near('e_full S at range 0 doubles', P.effortFull({ ...lv[2], range: 0 }), 2);
    eq('mode table s', P.MODES.map((m) => m.s), [614 / 4096, 1352 / 4096, 1925 / 4096, 3154 / 4096, 1, 1352 / 4096]);
    eq('mode table F_full', P.MODES.map((m) => m.startPct), [58, 47, 40, 33, 27, 47]);
    // Physical kg <-> control kg (CLU / 100), firmware torque_input.h tables (REVIEW-...-AGENT2-20261118).
    near('T0 30 = 16.6 kg physical', P.ctrlKgToKg(30), 16.60, 0.01);
    near('T0 60 = 26.3 kg physical (sensor saturation 6000 CLU)', P.ctrlKgToKg(60), 26.33, 0.01);
    near('6 CLU/100 = 600 CLU = 146 native = 8.1 kg', P.ctrlKgToKg(6), 3 + 126 * 6.5 / 165, 1e-9);
    near('kg -> ctrl -> kg roundtrip 5 / 12 / 20 kg', [5, 12, 20].map((k) => P.ctrlKgToKg(P.kgToCtrlKg(k))).reduce((x, y) => x + y), 37, 1e-9);
    eq('zero and negative kg = 0', [P.ctrlKgToKg(0), P.kgToCtrlKg(-1)], [0, 0]);
    // Map v2 curve: 0.6x to 0.5, then 0.3 + 1.4 (x - 0.5).
    near('v2 u(0.1) = 0.06', P.effortCurve(0.1, true), 0.06);
    near('v2 u(0.5) = 0.30', P.effortCurve(0.5, true), 0.3);
    near('v2 u(0.7) = 0.58', P.effortCurve(0.7, true), 0.58);
    near('v2 u(0.9) = 0.86', P.effortCurve(0.9, true), 0.86);
    eq('v2 u(1) and above = 1', [P.effortCurve(1, true), P.effortCurve(1.5, true)], [1, 1]);
    const tMax60 = P.tMaxKg(60, 30);
    const fullKgBoost = P.fullEffortKg(60, lv[4], 30);
    near('BOOST knee x = 0.5', P.effortOutput(P.ctrlKgToKg(0.5 * P.effortFull(lv[4]) * tMax60 + P.legWeightCtrl(60)),60,lv[4],30).x,0.5);
    near('BOOST full output is P', P.effortOutput(fullKgBoost,60,lv[4],30).output,1);
    const ecoFull = P.effortOutput(P.ctrlKgToKg(tMax60 + P.legWeightCtrl(60)), 60, lv[0], 30, true);
    near('ECO v2 full effort = s 0.15 (Max Torque 80 % does not cap)', ecoFull.output, 614 / 4096, 1e-9);
    const sAssist = P.effortOutput(25, 60, { ...lv[3], assist: 100, maxTorquePct: 100 }, 30, true);
    eq('S+ v2 assist 100 at full effort capped at Max Torque', [sAssist.capped, sAssist.output], [true, 1]);
    const tCap = P.effortOutput(25, 60, { ...lv[1], assist: 100, maxTorquePct: 50 }, 30, true);
    near('Max Torque 50 % caps TRAIL v2 x2 (0.66 -> 0.5)', tCap.output, 0.5, 1e-12);

    // C assist_v3.c: leg = 120 + 9 * max(0, 70 - cadence), in CLU.
    eq('leg offset C vectors at 0/30/70/100 rpm', [0,30,70,100].map(P.legWeightCtrl), [7.5,4.8,1.2,1.2]);
    near('C push 2100 - 480 = 1620 CLU at 30 rpm', P.effortOutput(P.ctrlKgToKg(21), 30, lv[0], 60).x, 16.2 / P.tMaxKg(30, 60));
    eq('leg alone yields zero map', P.effortOutput(P.ctrlKgToKg(4.8), 30, lv[0], 60).output, 0);

    // Start target: S F_full 24 control kg; Start 100 halves it; 0 off; 0.65 P x Max Torque at full.
    near('S start at half F_full = 0.65 x 50 %', P.startTarget(P.ctrlKgToKg(12), lv[2]), (2 / 3) * 0.5, 1e-9);
    near('S start at 25 kg = full (0.65 P)', P.startTarget(25, lv[2]), 2 / 3, 1e-12);
    near('S start 100 at F_full/2 = full', P.startTarget(P.ctrlKgToKg(12), { ...lv[2], start: 100 }), 2 / 3, 1e-9);
    near('ECO start full = 0.65 x Max Torque 80 %', P.startTarget(26, lv[0]), (2 / 3) * 0.8, 1e-9);
    eq('Start 0 = off', P.startTarget(30, { ...lv[2], start: 0 }), 0);
    near('F_full effective S start 100 in physical kg', P.startFullForceKg({ ...lv[2], start: 100 }), P.ctrlKgToKg(12), 1e-9);
    eq('fade: 1 to 25 rpm, 0.5 at 37.5, 0 from 50', [P.startFade(0), P.startFade(25), P.startFade(37.5), P.startFade(50), P.startFade(80)], [1, 1, 0.5, 0, 0]);

    // Hold model minimum (replaces C1): firmware integer interpolation 28 -> 42 between 30 and 60 rpm.
    const r = { ...P.factoryRider(), iqMinLow: 28, iqMinHigh: 42 };
    eq('Iq_min at 0 / 30 / 45 / 60 / 90 rpm', [0, 30, 45, 60, 90].map((c) => P.holdMinimumIq(c, r)), [28, 28, 35, 42, 42]);
    eq('Iq_min at 44 rpm truncates like the firmware', P.holdMinimumIq(44, r), 34);
    // Soft minimum (firmware assist_v3_softmin.h): min + request / 2 below 2 x min.
    eq('hold output: soft minimum', [P.holdOutput(10, 60, r), P.holdOutput(80, 60, r), P.holdOutput(90, 60, r)], [47, 82, 90]);
    near('light press lowers the minimum to 2/3 at 60 rpm', P.pressureMinimumIq(60, r, 0), 28, 1e-9);
    near('half of 1500 CLU at 60 rpm', P.pressureMinimumIq(60, r, P.ctrlKgToKg(7.5)), 35, 1e-9);
    near('blend: 45 rpm takes half of the cut', P.pressureMinimumIq(45, r, 0), 35 - 35 / 6, 1e-9);
    near('no cut at 30 rpm', P.pressureMinimumIq(30, r, 0), 28);
    near('no cut at 1500 CLU', P.pressureMinimumIq(60, r, P.ctrlKgToKg(15)), 42);
    near('ride output at 10 kg ECO: map + minimum', P.rideOutput(10, 60, lv[0], r, true), P.holdOutput(P.effortOutput(10, 60, lv[0], r.riderStrengthX10kg / 10, true).output * 700, 60, r, 10) / 700, 1e-9);
    check('ride output never above Max Torque', P.rideOutput(40, 60, { ...lv[4], assist: 100, maxTorquePct: 40 }, r, true) === 0.4);
    near('Asysta multiplier stops at 800 % (S+ / BOOST)', P.assistMultiplier({ ...lv[4], assist: 100 }), 800 / 500, 1e-9);
    near('effort output uses the capped multiplier', P.effortOutput(12, 60, { ...lv[4], assist: 100 }, 30, true).assisted, P.effortOutput(12, 60, lv[4], 30, true).base * 800 / 500, 1e-9);
    P.setAssistCap(false);
    eq('old firmware: multiplier x2', P.assistMultiplier({ ...lv[4], assist: 100 }), 2);
    P.setAssistCap(true);
    eq('Iq_min 0 / 0: no minimum', P.holdMinimumIq(60, { ...r, iqMinLow: 0, iqMinHigh: 0 }), 0);
    eq('timeout: 53/96 turn from 40 rpm, else one turn, cap 4 s (ms)', [80, 60, 40, 39, 30, 15, 10, 0].map((c) => Math.round(P.holdTimeoutS(c) * 1000)), [414, 552, 828, 1538, 2000, 4000, 4000, 4000]);
    eq('percent of 700: 28 -> 4 %, 42 -> 6 %, 21 -> 3 %', [P.iqPercent(28), P.iqPercent(42), P.iqPercent(21)], [4, 6, 3]);

    if (failures) { console.error(`\n${failures} FAILED`); process.exit(1); }
    console.log('\nALL V3 RIDER OBJECT / CHART MATH TESTS PASS');
})().catch((e) => { console.error(e); process.exit(1); });

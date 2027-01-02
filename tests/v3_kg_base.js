// The kilograms of a level belong to the user; the base stored in the motor (object 5) never changes from the page.
// Converting levels between bases must keep them, and leave them alone where the bases are equal.
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
(async () => {
    const dir = path.join(__dirname, '..', 'ui', 'js', 'evistdrive');
    const P = await import(pathToFileURL(path.join(dir, 'v3-model-protocol.js')).href);
    const fs = require('node:fs');
    const src = fs.readFileSync(path.join(dir, 'v3-model-panel.js'), 'utf8');
    // Every write of object 5 carries the base read from this motor, every load of levels is converted.
    assert.match(src, /const sent = \{ \.\.\.values, riderStrengthX10kg: model\.riderBaseline\.riderStrengthX10kg \}/);
    assert.equal((src.match(/levelsToBase\((?:preset|v3)\.levels, \w+, motorT0\(\)\)/g) || []).length, 2, 'backup and profile file');
    assert.equal(/Twoj\S* sił/.test(src), false);
    const kg = (levels, t0) => levels.map((l) => [P.fullEffortKg(60, l, t0 / 10), P.startFullForceKg(l, t0 / 10)]);
    const text = JSON.stringify(P.buildPreset(P.factoryLevels(), 'a', 'b', 450));
    assert.equal(P.parsePreset(text).riderStrengthX10kg, 450);
    const old = JSON.parse(text); delete old.riderStrengthX10kg;
    assert.equal(P.parsePreset(JSON.stringify(old)).riderStrengthX10kg, undefined);
    assert.throws(() => P.parsePreset(JSON.stringify({ ...old, riderStrengthX10kg: 5 })), /Nieprawidłowa wartość nacisku/);
    const body = src.slice(src.indexOf('export function levelsToBase'), src.indexOf('const FILE_KG_UNKNOWN')).replaceAll('export ', '');
    const near = src.slice(src.indexOf('export function nativeToCorrection'), src.indexOf('export function changeModeNative')).replaceAll('export ', '');
    const native = `const nativeValue = (l, key, t0) => key === 'start' ? (P.startFullForceKg(l, t0) ?? 0) : P.fullEffortKg(60, l, t0); const model = {}; const clamp = (v, a, b) => Math.min(b, Math.max(a, v));`;
    const levelsToBase = new Function('P', `${native}\n${near}\n${body}\nreturn levelsToBase;`)(P);
    const same = P.factoryLevels();
    assert.deepEqual(levelsToBase(same, 450, 450).levels, same);
    for (const [from, to] of [[450, 600], [600, 450], [500, 700], [1350, 600], [600, 1350]]) {
        const { levels, unreachable } = levelsToBase(same, from, to);
        const a = kg(same, from), b = kg(levels, to);
        let off = 0;
        a.forEach((pair, i) => pair.forEach((value, k) => { if (Math.abs(value - b[i][k]) > 0.5) off += 1; }));
        assert.equal(off, unreachable.length, `${from} -> ${to}: every kg that moved is reported`);
        if (to !== 1350 && from !== 1350) assert.equal(off, 0, `${from} -> ${to} keeps every kg`);
        console.log(`PASS ${from} -> ${to}: ${a.map((p, i) => `${p[0].toFixed(1)}=${b[i][0].toFixed(1)}`).join(' ')}; reported ${unreachable.length}`);
    }
    console.log('v3_kg_base: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });

// TASK-EVD-CANABLE-BATTERY-LIMITS-UI-001: the low-SoC chart must show what the firmware does, and
// P1 bytes 5 and 6 (recovery margin, current left at stage 2) must travel as two settings.
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { BafangCanControllerParser } = require('../bafang-parser');
const serializer = require('../bafang-serializer');

let failures = 0;
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` ${detail}`}`); if (!ok) failures++; };
const FIRMWARE = process.env.EVD_FIRMWARE_DIR || path.join(__dirname, '..', '..', 'motor-controller-firmware');
const ui = (file) => import(pathToFileURL(path.join(__dirname, '..', 'ui', 'js', 'evistdrive', file)).href);

async function encode(value) {
    const frames = [];
    serializer.prepareParameter1WriteData({
        isConnected: () => true, emit: (...args) => { throw new Error(args.join(' ')); },
        sendFrame: async (text) => { frames.push(text.split('#')[1]); return true; },
    }, value);
    for (let i = 0; i < 200 && frames.join('').length < 128; i++) await new Promise((r) => setTimeout(r, 10));
    return [...Buffer.from(frames.join('').slice(-128), 'hex')];
}

(async () => {
    const { limpLimitPct, limpStage2Active } = await ui('limp-curve.js');
    const { legacyFieldSupported, legacyRangeErrors, changedLegacyKeys, LEGACY_RANGES } = await ui('legacy-save.js');

    // Values produced by the firmware's own soc_current_cap_update() (src/soc_core.c, d4dd849).
    const firmware = [
        [20, 255, 50, [[30, 100], [20, 100], [15, 88], [10, 75], [5, 63], [0, 50]]],
        [20, 10, 50, [[20, 100], [15, 75], [10, 50], [5, 50], [0, 50]]],
        [30, 10, 50, [[25, 88], [20, 75], [15, 63], [10, 50], [0, 50]]],
    ];
    for (const [p1, p2, power, points] of firmware) {
        const wrong = points.filter(([soc, pct]) => Math.abs(limpLimitPct(soc, p1, p2, power) - pct) > 0.6);
        check(`curve ${p1}/${p2} at ${power}% matches the firmware`, !wrong.length, JSON.stringify(wrong));
    }
    check('limp off: always 100%', [0, 255].every((off) => limpLimitPct(5, off, 10, 50) === 100));
    check('stage 2 not below stage 1 is ignored', !limpStage2Active(20, 20) && limpLimitPct(10, 20, 20, 50) === 75);
    check('invalid power falls back to 50%', limpLimitPct(0, 20, 10, 0) === 50 && limpLimitPct(0, 20, 10, 255) === 50);

    const raw = new Array(64).fill(0);
    raw[3] = 0x4A; raw[4] = 0x71; raw[5] = 10; raw[6] = 50; raw[10] = 20; raw[11] = 10;
    const read = BafangCanControllerParser.parameter1({ data: raw });
    check('bytes 5 and 6 read as two settings', read.battery_recovery_voltage === 10 && read.par1_value_offset_6 === 50 && !('undervoltage' in read));
    let sent = await encode({ ...read, battery_recovery_voltage: 15 });
    check('margin alone changes byte 5 only', sent[5] === 15 && sent[6] === 50 && sent[3] === 0x4A && sent[4] === 0x71);
    sent = await encode({ ...read, par1_value_offset_6: 80 });
    check('power alone changes byte 6 only', sent[5] === 10 && sent[6] === 80);
    sent = await encode({ ...read, undervoltage: 3600, par1_value_offset_6: 80 });
    check('joined value from an old file does not win', sent[5] === 10 && sent[6] === 80);
    const old = { ...read, undervoltage: 12810 }; delete old.battery_recovery_voltage; delete old.par1_value_offset_6;
    sent = await encode(old);
    check('joined value alone still gives both bytes', sent[5] === 10 && sent[6] === 50);

    check('range: power 4% and margin 5.1 V refused', legacyRangeErrors('p1', { par1_value_offset_6: 4 }, ['par1_value_offset_6']).length === 1
        && legacyRangeErrors('p1', { battery_recovery_voltage: 51 }, ['battery_recovery_voltage']).length === 1);
    check('older firmware: field not supported', !legacyFieldSupported('p1', 'par1_value_offset_6', 255) && !legacyFieldSupported('p1', 'battery_recovery_voltage', 0));
    const fromFile = changedLegacyKeys('p1', { ...read, battery_recovery_voltage: 0, par1_value_offset_6: 255 }, null);
    check('a file without them keeps the bike\'s values', !fromFile.includes('battery_recovery_voltage') && !fromFile.includes('par1_value_offset_6'));

    let parser = null; try { parser = fs.readFileSync(path.join(FIRMWARE, 'src', 'parser.c'), 'utf8'); } catch { /* not beside this repo */ }
    const limits = (n) => parser?.match(new RegExp(`Para1\\[${n}\\] >= (\\d+)U && Para1\\[${n}\\] <= (\\d+)U`));
    if (!limits(5)) console.log(`  SKIPPED firmware range comparison (not in ${FIRMWARE})`);
    else {
        const m = limits(5); const p = limits(6); const R = LEGACY_RANGES;
        check('ranges equal the firmware', R.battery_recovery_voltage.min * 10 === +m[1] && R.battery_recovery_voltage.max * 10 === +m[2]
            && R.par1_value_offset_6.min === +p[1] && R.par1_value_offset_6.max === +p[2]);
    }
    if (failures) { console.error(`limp_curve: ${failures} failure(s)`); process.exitCode = 1; } else console.log('limp_curve: all checks passed');
})().catch((e) => { console.error(e); process.exitCode = 1; });

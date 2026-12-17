// TASK-EVD-CANABLE-SAVE-VERIFY-RANGES-001: the panel must not offer a value the firmware replaces
// with a default. The limits are read out of the firmware sources, so this test fails when they move.
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

let failures = 0;
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` ${detail}`}`); if (!ok) failures++; };
const FIRMWARE = process.env.EVD_FIRMWARE_DIR || path.join(__dirname, '..', '..', 'motor-controller-firmware');
const source = (file) => { try { return fs.readFileSync(path.join(FIRMWARE, file), 'utf8'); } catch { return null; } };

(async () => {
    const L = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'js', 'evistdrive', 'legacy-save.js')).href);
    const R = L.LEGACY_RANGES;

    const parser = source('src/parser.c'); const config = source('inc/config.h');
    if (!parser || !config) console.log(`  SKIPPED firmware comparison (no sources at ${FIRMWARE})`);
    else {
        const num = (text, re) => { const m = text.match(re); if (!m) throw new Error(`not found in firmware: ${re}`); return Number(m[1]); };
        const above = (field) => num(parser, new RegExp(`MP->${field}>(\\d+)\\)`));
        const below = (field) => num(parser, new RegExp(`MP->${field}<(\\d+) `));
        check('battery current', R.current_limit.min * 1000 >= below('battery_current_max') && R.current_limit.max * 1000 <= above('battery_current_max'));
        check('overvoltage', R.overvoltage.min >= below('max_voltage') && R.overvoltage.max <= above('max_voltage'));
        check('battery capacity', R.battery_capacity.min >= below('battery_capacity_mah') && R.battery_capacity.max <= above('battery_capacity_mah'));
        check('pulses per revolution', R.speedmeter_magnets_number.min >= 1 && R.speedmeter_magnets_number.max <= above('pulses_per_revolution'));
        const tick = num(parser, /MP->PAS_timeout=\s*Para1\[38\]\*(\d+)/);
        check('PAS timeout', R.current_loading_time.max * 10 * tick <= above('PAS_timeout'));
        check('speed limit', R.speed_limit.max * 100 <= num(config, /SPEEDLIMIT_X100_MAX\s+(\d+)/) && R.speed_limit.min * 100 >= num(config, /SPEEDLIMIT_X100_MIN\s+(\d+)/));
        check('wheel circumference', R.circumference.max <= num(config, /WHEEL_CIRCUMFERENCE_MAX\s+(\d+)/) && R.circumference.min >= num(config, /WHEEL_CIRCUMFERENCE_MIN\s+(\d+)/));
        check('voltage step', num(config, /CAL_BAT_V\s+(\d+)/) === 17);
    }

    const p1 = {
        system_voltage: 48, current_limit: 15, overvoltage: 59, undervoltage_under_load: 38998, battery_capacity: 14000,
        limp_mode_soc_limit: 255, limp_mode_soc_limit_stage2: 255, battery_recovery_voltage: 10, par1_value_offset_6: 50, coaster_brake: true, speedmeter_magnets_number: 1,
        current_loading_time: 0.1, par1_value_offset_62: 7,
    };
    const speed = { speed_limit: 25, circumference: 2218, wheel_diameter: { text: '29', code: [0xD1, 1] } };
    check('41 A rejected', L.legacyRangeErrors('p1', { ...p1, current_limit: 41 }, ['current_limit']).length === 1);
    check('40 A accepted', L.legacyRangeErrors('p1', { ...p1, current_limit: 40 }, ['current_limit']).length === 0);
    check('99 km/h rejected', L.legacyRangeErrors('speed', { ...speed, speed_limit: 99 }, ['speed_limit']).length === 1);
    check('NaN rejected', L.legacyRangeErrors('p1', { ...p1, current_limit: NaN }, ['current_limit']).length === 1);
    check('undervoltage above overvoltage rejected', L.legacyRangeErrors('p1', { ...p1, undervoltage_under_load: 60000 }, ['undervoltage_under_load']).length === 1);
    check('identical block has no changes', L.changedLegacyKeys('p1', { ...p1 }, p1).length === 0);
    check('17 mV rounding is not a change', L.legacyMismatches('p1', { ...p1, undervoltage_under_load: 39000 }, p1).length === 0);

    const bike = (store, block, broken = {}) => {
        const log = [];
        return {
            log, refused: () => !!broken.refuse,
            async read() { log.push('read'); return broken.noRead?.(log) ? null : JSON.parse(JSON.stringify(store)); },
            async write(v) { log.push('write'); if (!broken.refuse) Object.assign(store, v, broken.force || {}); },
        };
    };
    let io = bike({ ...p1 }, 'p1');
    let r = await L.writeLegacyBlockVerified('p1', { ...p1 }, p1, io);
    check('nothing changed: no traffic at all', r.ok && !r.sent && io.log.length === 0);
    io = bike({ ...p1 }, 'p1');
    r = await L.writeLegacyBlockVerified('p1', { ...p1, current_limit: 41 }, p1, io);
    check('41 A: nothing sent', !r.ok && !r.sent && !io.log.includes('write'));
    let store = { ...p1, battery_capacity: 17000 };
    r = await L.writeLegacyBlockVerified('p1', { ...p1, current_limit: 20 }, p1, bike(store));
    check('only the edited field changes, the rest comes from the fresh read', r.ok && r.sent && store.current_limit === 20 && store.battery_capacity === 17000 && store.par1_value_offset_62 === 7);
    r = await L.writeLegacyBlockVerified('p1', { ...p1, current_limit: 20 }, p1, bike({ ...p1 }, 'p1', { force: { current_limit: 15 } }));
    check('controller kept another value: not a success, both values named', !r.ok && r.sent && /sent 20 A, the controller has 15 A/.test(r.reason), r.reason);
    r = await L.writeLegacyBlockVerified('p1', { ...p1, current_limit: 20 }, p1, bike({ ...p1 }, 'p1', { force: { overvoltage: 50 } }));
    check('a side effect on another field is reported', !r.ok && /Overvoltage/.test(r.reason), r.reason);
    r = await L.writeLegacyBlockVerified('speed', { ...speed, speed_limit: 30 }, speed, bike({ ...speed }, 'speed', { refuse: true }));
    check('ERROR_ACK named', !r.ok && /refused/.test(r.reason), r.reason);
    r = await L.writeLegacyBlockVerified('p1', { ...p1, current_limit: 20 }, p1, bike({ ...p1 }, 'p1', { noRead: () => true }));
    check('no fresh read: nothing sent', !r.ok && !r.sent);
    r = await L.writeLegacyBlockVerified('p1', { ...p1, current_limit: 20 }, p1, bike({ ...p1 }, 'p1', { noRead: (log) => log.includes('write') }));
    check('no check read: sent but not confirmed', !r.ok && r.sent);

    let reads = 0; let value = { ...p1 };
    r = await L.writeLegacyBlockVerified('p1', { ...p1, current_limit: 20 }, p1, {
        async read() { reads++; return reads === 2 ? { ...p1, current_limit: 20 } : { ...value }; },
        async write() { value = { ...p1, current_limit: 15 }; },
    });
    check('one stale answer with the wanted value is not a confirmation', !r.ok && /has 15 A/.test(r.reason), r.reason);
    let up = true; io = bike({ ...p1 }); const write = io.write; io.alive = () => up; io.write = async (v) => { await write(v); up = false; };
    r = await L.writeLegacyBlockVerified('p1', { ...p1, current_limit: 20 }, p1, io);
    check('link lost after the write: not confirmed', !r.ok && r.sent && r.back === null, r.reason);
    up = false; io.log.length = 0; r = await L.writeLegacyBlockVerified('p1', { ...p1, current_limit: 20 }, p1, io);
    check('link lost before the write: nothing sent', !r.ok && !r.sent && !io.log.includes('write'));
    io = bike({ ...p1 }); io.write = async () => { throw new Error('socket closed'); };
    r = await L.writeLegacyBlockVerified('p1', { ...p1, current_limit: 20 }, p1, io);
    check('send throws: reported as not confirmed', !r.ok && r.sent && r.reason === 'socket closed');

    if (failures) { console.error(`legacy_save: ${failures} failure(s)`); process.exitCode = 1; } else console.log('legacy_save: all checks passed');
})().catch((e) => { console.error(e); process.exitCode = 1; });

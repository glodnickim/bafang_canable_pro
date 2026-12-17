// evistdrive/legacy-save.js — what may be written to the legacy blocks, and whether it arrived.
//
// Pure logic, no DOM and no socket, so it is tested in Node (tests/legacy_save.js).
// TASK-EVD-CANABLE-SAVE-VERIFY-RANGES-001: the firmware does not refuse an out-of-range P1
// value, it silently stores a default (41 A became 15 A) and still acknowledges the write.
// So the ranges here are the firmware's own, and only a readback counts as "written".

/** Accepted by the firmware: repair_motor_params() in src/parser.c, 0x3203 limits in config.h.
 *  In the units the fields show. */
export const LEGACY_RANGES = Object.freeze({
    current_limit: { min: 1, max: 40 },
    // The firmware stores up to 90 V, but its measurement ends at 69.6 V (4095 x 17 mV): a higher
    // threshold could never act.
    overvoltage: { min: 20, max: 69 },
    undervoltage_under_load: { min: 1, max: 69 },
    battery_recovery_voltage: { min: 0.5, max: 5 },
    par1_value_offset_6: { min: 5, max: 100 },
    battery_capacity: { min: 1000, max: 60000 },
    speedmeter_magnets_number: { min: 1, max: 100 },
    // Above 16.3 s the firmware's 16-bit tick count overflows and stores an arbitrary time.
    current_loading_time: { min: 0.1, max: 15 },
    speed_limit: { min: 1, max: 60 },
    circumference: { min: 400, max: 3000 },
});

const same = (a, b) => a === b;
const scaled = (factor) => (a, b) => Math.round(a * factor) === Math.round(b * factor);
const wheelText = (wheel) => wheel?.text ?? 'unknown wheel';

// Every field the eVistDrive cards can edit. `shown` converts to the unit on screen.
const FIELDS = Object.freeze({
    p1: {
        system_voltage: { label: 'System voltage', unit: 'V' },
        current_limit: { label: 'Maximum battery current', unit: 'A' },
        overvoltage: { label: 'Overvoltage cutoff', unit: 'V' },
        // Stored in 17 mV steps (CAL_BAT_V), so it comes back up to one step lower.
        undervoltage_under_load: { label: 'Undervoltage cutoff', unit: 'V', shown: (v) => v / 1000, equal: (a, b) => Math.abs(a - b) <= 17 },
        // Firmware before 0.666 has neither of these two; what it returns there is not a setting.
        battery_recovery_voltage: { label: 'Undervoltage recovery margin', unit: 'V', shown: (v) => v / 10, sinceLater: true },
        battery_capacity: { label: 'Battery capacity', unit: 'mAh' },
        limp_mode_soc_limit: { label: 'Limp stage 1', unit: '%' },
        limp_mode_soc_limit_stage2: { label: 'Limp stage 2', unit: '%' },
        par1_value_offset_6: { label: 'Limp battery current', unit: '%', sinceLater: true },
        coaster_brake: { label: 'Legal speed-limit flag' },
        speedmeter_magnets_number: { label: 'Speed sensor pulses/revolution' },
        current_loading_time: { label: 'PAS timeout', unit: 's', equal: scaled(10) },
    },
    speed: {
        speed_limit: { label: 'Speed limit', unit: 'km/h', equal: scaled(100) },
        circumference: { label: 'Wheel circumference', unit: 'mm', equal: scaled(1) },
        wheel_diameter: { label: 'Wheel diameter', equal: (a, b) => a?.code?.[0] === b?.code?.[0] && a?.code?.[1] === b?.code?.[1] },
    },
});

export const legacyFieldKeys = (block) => Object.keys(FIELDS[block]);

/** One value as the rider sees it on screen. */
export function showLegacyValue(block, key, value) {
    if (value === undefined || value === null) return 'no value';
    if (key === 'wheel_diameter') return wheelText(value);
    if (typeof value === 'boolean') return value ? 'on' : 'off';
    const field = FIELDS[block][key];
    const shown = field.shown ? Number(field.shown(value).toFixed(2)) : value;
    return field.unit ? `${shown} ${field.unit}` : String(shown);
}

/** False when a later-added field holds no valid setting: older firmware, or a file from it. */
export function legacyFieldSupported(block, key, value) {
    const field = FIELDS[block][key];
    if (!field.sinceLater) return true;
    const shown = field.shown ? field.shown(value) : value;
    return shown >= LEGACY_RANGES[key].min && shown <= LEGACY_RANGES[key].max;
}

/** Keys whose value differs. No reference at all (a restored file) = every field differs, except
 *  those the file holds no valid value for: there the bike keeps its own. */
export function changedLegacyKeys(block, values, reference) {
    if (!values) return [];
    return legacyFieldKeys(block).filter((key) => {
        if (!reference) return values[key] !== undefined && legacyFieldSupported(block, key, values[key]);
        return !(FIELDS[block][key].equal || same)(values[key], reference[key]);
    });
}

/** Reasons why these values must not be sent. Empty = fine. */
export function legacyRangeErrors(block, values, keys = legacyFieldKeys(block)) {
    const errors = [];
    for (const key of keys) {
        const range = LEGACY_RANGES[key];
        if (!range) continue;
        const field = FIELDS[block][key];
        const raw = values[key];
        const shown = typeof raw === 'number' ? (field.shown ? field.shown(raw) : raw) : NaN;
        if (!(shown >= range.min && shown <= range.max)) {
            errors.push(`${field.label}: ${showLegacyValue(block, key, raw)} is outside ${range.min}–${range.max}${field.unit ? ` ${field.unit}` : ''}`);
        }
    }
    if (block === 'p1' && keys.some((k) => k === 'overvoltage' || k === 'undervoltage_under_load')
        && !(values.undervoltage_under_load < values.overvoltage * 1000)) {
        errors.push('Undervoltage cutoff must be below the overvoltage cutoff');
    }
    return errors;
}

/** Sent versus read back, as sentences. Covers every editable field, not only the changed ones. */
export function legacyMismatches(block, sent, back) {
    return changedLegacyKeys(block, sent, back)
        .map((key) => `${FIELDS[block][key].label}: sent ${showLegacyValue(block, key, sent[key])}, the controller has ${showLegacyValue(block, key, back?.[key])}`);
}

/** "Maximum battery current 15 A → 20 A" for the dialog and the log. */
export function describeLegacyChanges(block, values, reference) {
    return changedLegacyKeys(block, values, reference).map((key) => {
        const after = showLegacyValue(block, key, values[key]);
        return reference ? `${FIELDS[block][key].label} ${showLegacyValue(block, key, reference[key])} → ${after}`
            : `${FIELDS[block][key].label} ${after}`;
    });
}

/** The named fields with their values, for the "stored" line. */
export const describeLegacyValues = (block, values, keys) => keys
    .map((key) => `${FIELDS[block][key].label} ${showLegacyValue(block, key, values[key])}`).join(', ');

// A read answer carries no request number, so a late answer to an earlier request, or to another
// client's, looks like ours. Only two answers in a row that agree count as what the bike holds.
async function readSettled(block, io) {
    let previous = await io.read();
    for (let i = 0; i < 3 && previous; i++) {
        const next = await io.read();
        if (next && !changedLegacyKeys(block, next, previous).length) return next;
        previous = next;
    }
    return null;
}

/**
 * Write one legacy block and prove it arrived: fresh read, overlay only the edited fields,
 * range check, write, readback, compare.
 *
 * io.read()      -> the block as the controller holds it now, or null when there is no answer
 * io.alive()     -> false once the connection it all started on is gone
 * io.write(obj)  -> send the complete block
 * io.refused()   -> true when the controller answered the write with ERROR_ACK
 *
 * Returns { ok, sent, back, keys, reason? }. `sent` true means the controller may already have
 * stored something even when ok is false. `back` is the last state actually read from the bike.
 */
export async function writeLegacyBlockVerified(block, draft, baseline, io) {
    const keys = changedLegacyKeys(block, draft, baseline);
    if (!keys.length) return { ok: true, sent: false, back: null, keys };
    const early = legacyRangeErrors(block, draft, keys);
    if (early.length) return { ok: false, sent: false, back: null, keys, reason: early.join('; ') };
    // P1 is one fixed 64-byte block: every field goes out, edited or not. Taking the rest from a
    // fresh read keeps an old screen from undoing something changed on the bike meanwhile.
    const alive = () => io.alive?.() !== false;
    const fresh = await io.read();
    if (!alive()) return { ok: false, sent: false, back: null, keys, reason: 'the connection was interrupted, so nothing was sent' };
    if (!fresh) return { ok: false, sent: false, back: null, keys, reason: 'could not read the current values first, so nothing was sent' };
    const wanted = { ...fresh };
    keys.forEach((key) => { wanted[key] = draft[key]; });
    if (!changedLegacyKeys(block, wanted, fresh).length) return { ok: true, sent: false, back: fresh, keys };
    const errors = legacyRangeErrors(block, wanted, keys);
    if (errors.length) return { ok: false, sent: false, back: fresh, keys, reason: errors.join('; ') };
    let back = null;
    try {
        await io.write(wanted);
        back = await readSettled(block, io);
    } catch (error) {
        return { ok: false, sent: true, back: null, keys, reason: error.message };
    }
    if (!alive()) return { ok: false, sent: true, back: null, keys, reason: 'the connection was interrupted before the check' };
    if (!back) return { ok: false, sent: true, back: null, keys, reason: 'sent, but the controller did not answer the check read' };
    const wrong = legacyMismatches(block, wanted, back);
    if (wrong.length) {
        return { ok: false, sent: true, back, keys, reason: `${io.refused?.() ? 'the controller refused it. ' : ''}${wrong.join('; ')}` };
    }
    return { ok: true, sent: true, back, keys };
}

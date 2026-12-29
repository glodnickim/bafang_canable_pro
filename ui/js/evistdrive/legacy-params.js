// evistdrive/legacy-params.js — the editable fields the eVistDrive cards show for
// parameters that still live in the legacy Controller/Assist CAN blocks (0x6010,
// 0x6011, 0x6012, 0x62D9) rather than in an eVistDrive blob.
//
// Deliberately NOT split per card, unlike the rest of this folder: one draft object,
// one read/write path and one validation pass are shared by every section below, and
// separating them would mean exporting that plumbing across module boundaries for no
// gain. Sections, in order, and the card each one feeds:
//
//   previewP0/P1/P2, ensureDraft, createField   plumbing: draft state and field builder
//   renderLimpSocChart .. renderLimitsFields    Limits card
//   renderWalkFields, syncWalkData              Walk card
//   renderSystemFields                          System card
//   renderErrors                                System card's error list
//   writeLegacyBlocks / restoreLegacyDraft      what the top bar's save and undo call
//
// The factory Controller/Assist tabs still own these blocks too; this module writes
// the same frames, so a change here shows up there after a re-read, and vice versa.
import {
    state, socket, addLog, waitFor, delay,
    sendCustomFrame, encodeToHex,
    wheelDiameterTable,
    errorDescriptions, errorRecommendations, helpBadge, isEbicsConnected,
} from '../shared.js';
// Shared write-then-confirm helpers, so every 'Save to flash' button behaves identically.
import { writeBankAndWait, updateFieldDisplays, registerFieldDisplay, markReadNeeded } from './common.js';
import { markUnsavedInRam } from './global-actions.js';
// CB-025: the limp-mode chart is an editor. Same drag machinery as every other editable
// chart in the app — see editable-chart.js.
import {
    chartHost, frozenAxis, drawEditable, handleTraces, fieldHandle, handleEditor,
} from './editable-chart.js';
import {
    LEGACY_RANGES, legacyFieldKeys, legacyFieldSupported, changedLegacyKeys, describeLegacyChanges, describeLegacyValues, writeLegacyBlockVerified,
} from './legacy-save.js';
import { LIMP_DISABLED, limpOn, limpStage2Active, limpPower, limpLimitPct } from './limp-curve.js';

const el = (id) => document.getElementById(id);
const clone = (value) => JSON.parse(JSON.stringify(value));
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);

function previewP0() {
    const loadsKg = [0, 3, 6, 9, 12, 16, 20, 24, 28];
    return {
        par0_value_offset_0: 0,
        acceleration_levels: Array.from({ length: 9 }, (_, index) => ({ acceleration_level: clamp(2 + Math.floor(index / 2), 1, 7) })),
        // P0 holds the assist RATIO in percent (firmware), not a pressure threshold. The model
        // panel owns it now; this record is only kept raw for read-modify-write.
        assist_ratio_levels: loadsKg.map(() => ({ assist_ratio_level: 0 })),
        assist_ratio_upper_limit: 0,
        unknown_bytes: new Array(33).fill(0),
    };
}

function previewP1() {
    return {
        system_voltage: 48,
        current_limit: 15,
        overvoltage: 59,
        undervoltage_under_load: 29002,
        battery_recovery_voltage: 10,
        par1_value_offset_6: 50,
        battery_capacity: 15000,
        max_current_on_low_charge: 25,
        // CB-018: these three must match what a controller actually leaves the factory with
        // — InitEEPROM() in the firmware's src/parser.c. They were invented instead, and the
        // card shows them in ordinary-looking fields, so "Legal speed-limit flag: Enabled"
        // was read as the bike's own setting when the bike in fact had the limit OFF. That
        // is a rider believing the bike limits their speed when it does not.
        limp_mode_soc_limit: LIMP_DISABLED,        // firmware: LIMP_DISABLED
        limp_mode_soc_limit_stage2: LIMP_DISABLED, // firmware: LIMP_DISABLED
        full_capacity_range: 10,
        coaster_brake: true,                       // firmware: LEGALFLAG 1 — the 25 km/h legal limit is on by default
        motor_type: 1,
        motor_pole_pair_number: 22,
        speedmeter_magnets_number: 1,
        temperature_sensor_type: 16,
        motor_max_rotor_rpm: 202,
        throttle_start_voltage: 1.1,
        throttle_max_voltage: 3.6,
        speed_limit_enabled: 30,
        start_current: 0,
        current_loading_time: 1.0,
        current_shedding_time: 1.0,
        assist_levels: Array.from({ length: 9 }, (_, index) => ({
            current_limit: clamp(20 + index * 10, 0, 100),
            speed_limit: 100,
        })),
        displayless_mode: false,
        lamps_always_on: false,
        walk_assist_speed: 45, // FW-043: target chainring RPM (was 6 km/h)
    };
}

function previewP2() {
    return {
        torque_profiles: Array.from({ length: 6 }, (_, speedIndex) => ({
            start_torque_value: 20 + speedIndex * 2,
            max_torque_value: 40 + speedIndex * 3,
            return_torque_value: 60 + speedIndex * 4,
            max_current: 80 + speedIndex * 3,
            min_current: 100,
            torque_decay_time: speedIndex ? 20 : 0,
            start_pulse: speedIndex ? 100 : 0,
            current_decay_time: 5,
            stop_delay: 2,
        })),
        unknown_bytes_1: new Array(6).fill(0),
        unknown_bytes_2: new Array(8).fill(0),
        acceleration_level: 4,
    };
}

function ensureDraft() {
    if (!state.ebicsCompatibilityDraft) {
        const wheel = wheelDiameterTable.find((item) => item.text.startsWith('29')) || wheelDiameterTable[0];
        state.ebicsCompatibilityDraft = {
            p0: previewP0(),
            p1: previewP1(),
            p2: previewP2(),
            speed: { speed_limit: 25, wheel_diameter: clone(wheel), circumference: 2300 },
            startup_angle: 0,
        };
    }
    state.ebicsCompatibilityReceived = state.ebicsCompatibilityReceived || {};
    return state.ebicsCompatibilityDraft;
}

// What the controller held at the last read, per block; null = never read from this bike (or the
// screen came from a file). Edits are the difference between the draft and this.
const legacyBaseline = { p1: null, speed: null };
// v3-model-panel.js counts the Boost current from the limit, so it has to know which limit the motor really holds.
state.ebicsLegacyBaseline = legacyBaseline;
const limitsChanged = (name = 'evd-limits-changed') => window.dispatchEvent?.(new Event(name));
// Reads made BY the save must not overwrite the edits on screen; it settles the draft itself.
let legacySaveRunning = false;

function captureEvent(eventType, { fromFile = false } = {}) {
    const draft = ensureDraft();
    const received = state.ebicsCompatibilityReceived;
    if (legacySaveRunning && (eventType === 'controller_params_1' || eventType === 'controller_speed_params')) return;
    if (eventType === 'controller_params_0' && state.lastControllerP0) {
        draft.p0 = clone(state.lastControllerP0);
        received.p0 = true;
    }
    if (eventType === 'controller_params_1' && state.lastControllerP1) {
        draft.p1 = clone(state.lastControllerP1);
        received.p1 = true;
        legacyBaseline.p1 = fromFile ? null : clone(state.lastControllerP1);
    }
    if (eventType === 'controller_params_2' && state.lastControllerP2) {
        draft.p2 = clone(state.lastControllerP2);
        received.p2 = true;
    }
    if (eventType === 'controller_speed_params' && state.controllerSpeedParams) {
        draft.speed = clone(state.controllerSpeedParams);
        received.speed = true;
        legacyBaseline.speed = fromFile ? null : clone(state.controllerSpeedParams);
    }
    if (eventType === 'controller_startup_angle' && state.lastStartupAngle !== null) {
        draft.startup_angle = state.lastStartupAngle;
        received.startup = true;
    }
    if (eventType === 'controller_errors' && Array.isArray(state.controllerErrors)) received.errors = true;
    if (eventType === 'controller_bank' && state.ebicsReceivedBanks?.[0] && state.ebicsReceivedBanks?.[1]) {
        received.banks = true;
    }
}

function socketReady() {
    if (socket.readyState === WebSocket.OPEN && state.isCanConnected) return true;
    addLog('ERR', 'CAN controller is not connected.');
    return false;
}

function sourceLabel(keys) {
    const received = state.ebicsCompatibilityReceived || {};
    const count = keys.filter((key) => received[key]).length;
    const complete = count === keys.length;
    const stale = !complete && isEbicsConnected();
    let text;
    if (['p1', 'speed'].some((key) => keys.includes(key) && received[key] && !legacyBaseline[key])) {
        text = 'Values loaded from a file — not on the bike until you save them permanently.';
    } else if (complete) text = 'Values read from controller';
    else if (stale) text = count
        ? `⚠ Only partly read (${count}/${keys.length}) — read again before writing, values below may be stale.`
        : '⚠ Not read from the controller yet — values below are placeholders, NOT your bike\'s real settings.';
    else text = count
        ? `Partly read (${count}/${keys.length}) — read all before writing`
        : 'Offline defaults — connect and Read to load your real settings.';
    return { text, stale };
}

function updateSourceLabels() {
    const labels = {
        ebicsCompatibilitySourceLimits: { keys: ['p1', 'speed'] },
        ebicsCompatibilitySourceWalk: { keys: ['banks'] },
        ebicsCompatibilitySourceLegacy: { keys: ['p0', 'p1', 'p2', 'startup'] },
        ebicsCompatibilitySourceSystem: { keys: ['p1'] },
    };
    Object.entries(labels).forEach(([id, { keys }]) => {
        const { text, stale } = sourceLabel(keys);
        if (el(id)) {
            el(id).textContent = text;
            el(id).classList.toggle('ebics-stale-warning', stale);
        }
        markReadNeeded(id, stale);
    });
}

// CB-018: which read does this field's data come from, and has that read happened?
//
// Until now an unread block was announced by one line of text above the card while the
// fields below it looked like ordinary values. Nobody reads the line — they read the field.
// That is how "Legal speed-limit flag: Enabled" was taken for the bike's own setting while
// the bike had the limit switched off.
function fieldIsUnread(target) {
    const draft = state.ebicsCompatibilityDraft;
    const received = state.ebicsCompatibilityReceived || {};
    if (draft) {
        if (target === draft.p0) return !received.p0;
        if (target === draft.p1) return !received.p1;
        if (target === draft.p2) return !received.p2;
        if (target === draft.speed) return !received.speed;
        // The startup angle sits on the draft root rather than in a sub-block, so it needs
        // its own case — without it, that one field kept showing a value nobody read.
        if (target === draft) return !received.startup;
    }
    // Walk fields are handed a bank object; the placeholders are a separate array, so an
    // object from it is by definition not something the controller sent.
    if (WALK_FIELD_PLACEHOLDERS.includes(target)) return true;
    return false;
}

const NOT_READ_TEXT = 'not read';

// Blank and lock the control, so a placeholder can never be mistaken for a measurement.
// Greying alone is not enough — a disabled select still shows "Enabled".
function markFieldUnread(control, isSelect) {
    control.disabled = true;
    control.title = 'Not read from the controller yet — press Read on this card. Nothing here is your bike\'s setting until you do.';
    if (isSelect) {
        control.innerHTML = '';
        control.add(new Option(`— ${NOT_READ_TEXT} —`, ''));
        control.value = '';
    } else {
        control.value = '';
        control.placeholder = NOT_READ_TEXT;
    }
}

function createField(container, target, descriptor) {
    if (!container || !target) return;
    const wrapper = document.createElement('div');
    wrapper.className = 'ebics-field';
    const label = document.createElement('label');
    label.append(descriptor.unit ? `${descriptor.label} (${descriptor.unit})` : descriptor.label);
    if (descriptor.help) label.appendChild(helpBadge(descriptor.help));
    wrapper.appendChild(label);

    const unread = fieldIsUnread(target);

    if (descriptor.options) {
        const select = document.createElement('select');
        select.className = 'form-select';
        select.disabled = !!descriptor.disabled;
        descriptor.options.forEach((option) => select.add(new Option(option.label, String(option.value))));
        const fromNative = descriptor.fromNative || ((value) => value);
        select.value = String(fromNative(target[descriptor.key]));
        if (unread) markFieldUnread(select, true);
        select.addEventListener('change', () => {
            const raw = select.value;
            const parsed = descriptor.boolean ? raw === 'true' : parseFloat(raw);
            const toNative = descriptor.toNative || ((value) => value);
            target[descriptor.key] = toNative(parsed);
            descriptor.onChange?.();
        });
        wrapper.appendChild(select);
    } else {
        const input = document.createElement('input');
        input.type = 'number';
        input.className = 'form-input';
        input.min = descriptor.min;
        input.max = descriptor.max;
        input.step = descriptor.step ?? 1;
        input.disabled = !!descriptor.disabled;
        const fromNative = descriptor.fromNative || ((value) => value);
        const current = fromNative(target[descriptor.key]);
        input.value = isNumber(current) ? current : '';

        // CB-015: some firmware fields carry an "off" value outside their own range — limp
        // mode uses 255. Shown in a plain 0-100 box it read as a broken value, the browser
        // flagged it as out of range, and touching the box clamped 255 down to 100, turning
        // "off" into a real threshold with no way to type "off" back. The switch makes the
        // state explicit and settable in both directions.
        const isOff = (value) => value === descriptor.disabledValue || value === 0 || !isNumber(value);
        let offToggle = null;
        if (descriptor.disabledValue !== undefined) {
            const toggle = document.createElement('label');
            toggle.className = 'ebics-inline-check';
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = !isOff(target[descriptor.key]);
            offToggle = box;
            toggle.appendChild(box);
            toggle.append(descriptor.enableLabel || 'Enabled');
            wrapper.appendChild(toggle);

            const applyState = () => {
                input.disabled = !box.checked || !!descriptor.disabled;
                if (!box.checked) {
                    target[descriptor.key] = descriptor.disabledValue;
                    input.value = '';
                } else if (!isNumber(parseFloat(input.value))) {
                    // Coming back from off with nothing to go on: start somewhere sane
                    // rather than at the range minimum, which is itself "off".
                    input.value = descriptor.enableDefault ?? descriptor.min;
                    target[descriptor.key] = Number(input.value);
                }
                descriptor.onChange?.();
            };
            box.addEventListener('change', applyState);
            // Off at render time means the box shows nothing rather than a raw 255.
            if (isOff(target[descriptor.key])) { input.value = ''; input.disabled = true; }
        }
        const updateValue = (normalizeInput) => {
            let value = parseFloat(input.value);
            if (!Number.isFinite(value)) return;
            value = clamp(value, descriptor.min, descriptor.max);
            if (normalizeInput) input.value = value;
            const toNative = descriptor.toNative || ((next) => next);
            target[descriptor.key] = toNative(value);
            descriptor.onChange?.();
        };
        input.addEventListener('change', () => { updateValue(true); limitsChanged('evd-limits-edited'); limitsChanged(); });
        if (descriptor.liveUpdate) input.addEventListener('input', () => updateValue(false));
        // CB-025: chart -> box. The limp-mode chart writes the draft and then asks every
        // control bound to that key to repaint, so the number here follows the handle.
        registerFieldDisplay(wrapper, descriptor.key, () => {
            const value = target[descriptor.key];
            const off = descriptor.disabledValue !== undefined && isOff(value);
            if (offToggle) offToggle.checked = !off;
            input.disabled = off || !!descriptor.disabled;
            input.value = off ? '' : fromNative(value);
        });
        // Last, so it wins over the CB-015 on/off state above: an unread field must not
        // present any value at all, on or off.
        if (unread) markFieldUnread(input, false);
        wrapper.appendChild(input);
    }
    container.appendChild(wrapper);
}

// Above 56 V the firmware cannot tell the cell count, so it has no SoC there.
const voltageOptions = [36, 40, 43, 48, 52].map((value) => ({ value, label: `${value} V` }));

function appendLimpRow(table, socRange, scale) {
    const row = table.insertRow();
    row.insertCell().textContent = socRange;
    row.insertCell().textContent = scale;
}

/*
 * CB-025: the limp chart is an editor too.
 *
 * Its container is created once and reused, never rebuilt. That is a requirement, not a
 * preference: updateLimpSocSummary runs on every frame of a drag, and a chart element removed
 * from the document loses the overlay's pointer capture — which would end the drag after the
 * first pixel.
 */
const LIMP_CHART_ID = 'ebicsLimpSocChart';
let limpChartElement = null;

function limpChartNode() {
    if (!limpChartElement) {
        limpChartElement = document.createElement('div');
        limpChartElement.className = 'ebics-limp-chart';
        limpChartElement.id = LIMP_CHART_ID;
        // First drawn while the tab is hidden, where it has no width. Redraw once it gets one, or
        // the picture and the drag handles disagree about where a point is.
        let width = 0;
        if (typeof ResizeObserver === 'function') new ResizeObserver(() => {
            if (!limpChartElement.clientWidth || limpChartElement.clientWidth === width) return;
            width = limpChartElement.clientWidth;
            requestAnimationFrame(updateLimpSocSummary);
        }).observe(limpChartElement);
    }
    return limpChartElement;
}

// What the handles may do to each field: the same ranges as the boxes above.
const LIMP_FIELD_DESCRIPTORS = [
    { key: 'limp_mode_soc_limit', label: 'Limp SoC stage 1', unit: '%', min: 1, max: 100, step: 1 },
    { key: 'limp_mode_soc_limit_stage2', label: 'Limp SoC stage 2', unit: '%', min: 1, max: 100, step: 1 },
    { key: 'par1_value_offset_6', label: 'Limp battery current', unit: '%', ...LEGACY_RANGES.par1_value_offset_6, step: 1 },
];

function renderLimpSocChart(chart, stage1, stage2, power, powerSupported) {
    if (!chart || !globalThis.Plotly) return;

    const host = chartHost(LIMP_CHART_ID);
    if (!host) return;
    const disabled = !limpOn(stage1);
    const stage2Enabled = limpStage2Active(stage1, stage2);
    const limitAt = (soc) => limpLimitPct(soc, stage1, stage2, power);
    // Frozen while dragging: the axis end is derived from Stage 1, which is what the handle
    // moves — an axis that followed it would make the drag chase itself.
    const maxSoc = disabled
        ? 100
        : Math.min(100, frozenAxis(host, 'x', Math.max(15, stage1 * 1.25), 5));
    // Straight segments only, so the corners are the whole curve.
    const socValues = [...new Set([0, maxSoc, ...(disabled ? [] : [stage1]), ...(stage2Enabled ? [stage2] : [])])]
        .filter((value) => value <= maxSoc).sort((a, b) => a - b);

    const traces = [{
        x: socValues,
        y: socValues.map(limitAt),
        name: 'Battery current limit',
        type: 'scatter',
        mode: 'lines',
        fill: 'tozeroy',
        fillcolor: 'rgba(37, 99, 235, 0.12)',
        line: { color: '#2563eb', width: 3 },
    }];

    /*
     * The thresholds are a SoC, so they slide left and right; the current left at stage 2 is the
     * height of the flat part and slides up and down. The axis runs backwards (100 % on the left,
     * empty on the right) because that is the direction a ride goes; the drag maths is a straight
     * linear map either way.
     *
     * A threshold whose switch is off gets no handle: turning limp mode on is a decision, not
     * something to stumble into by brushing the chart.
     */
    const edit = {
        descriptors: LIMP_FIELD_DESCRIPTORS,
        onEdit: (key) => updateFieldDisplays(key),
    };
    const xRange = [maxSoc, 0];
    const yRange = [0, 105];
    const handles = [
        fieldHandle(edit, 'limp_mode_soc_limit', {
            axis: 'x', x: stage1, y: 100, value: stage1, color: '#ea580c',
            label: 'Stage 1 — the limit starts to drop', disabled,
        }),
        fieldHandle(edit, 'limp_mode_soc_limit_stage2', {
            axis: 'x', x: stage2, y: limitAt(stage2), value: stage2,
            color: '#ea580c', label: 'Stage 2 — constant from here down',
            disabled: !stage2Enabled,
        }),
        fieldHandle(edit, 'par1_value_offset_6', {
            axis: 'y', x: stage2Enabled ? stage2 / 2 : 0, y: limpPower(power), value: limpPower(power),
            color: '#16a34a', label: 'Battery current left',
            disabled: disabled || !powerSupported,
        }),
    ];
    traces.push(...handleTraces(handles, 'Drag a point'));

    const layout = {
        width: chart.clientWidth || undefined,
        height: 280,
        margin: { t: 18, r: 12, b: 48, l: 52 },
        paper_bgcolor: 'rgba(0,0,0,0)',
        plot_bgcolor: 'rgba(255,255,255,0.72)',
        font: { color: '#1e3a8a', size: 11 },
        showlegend: false,
        hovermode: false,
        xaxis: {
            title: 'Displayed SoC (%) — decreasing →',
            range: xRange,
            fixedrange: true,
            automargin: false,
            ticksuffix: '%',
            gridcolor: '#dbeafe',
            zerolinecolor: '#93c5fd',
        },
        yaxis: {
            title: 'Battery current limit',
            range: yRange,
            fixedrange: true,
            automargin: false,
            ticksuffix: '%',
            gridcolor: '#dbeafe',
            zerolinecolor: '#93c5fd',
        },
    };

    drawEditable(LIMP_CHART_ID, traces, layout, {
        handles,
        xRange,
        yRange,
        grab: 'point',
        description: 'Low-SoC battery current limit. Drag a point, or use the arrow keys.',
        // The draft is what every other control on this tab edits; nothing here reaches the
        // controller until the tab's own Write button is pressed.
        onChange: handleEditor(ensureDraft().p1, edit, updateLimpSocSummary),
    });
}

function updateLimpSocSummary() {
    const summary = el('ebicsLimpSocSummary');
    if (!summary) return;

    const p1 = ensureDraft().p1 || {};
    const stage1 = Number(p1.limp_mode_soc_limit);
    const stage2 = Number(p1.limp_mode_soc_limit_stage2);
    const power = limpPower(p1.par1_value_offset_6);
    const powerSupported = legacyFieldSupported('p1', 'par1_value_offset_6', p1.par1_value_offset_6);
    const limited = (pct) => `${pct}% (${Number((p1.current_limit * pct / 100).toFixed(1))} A)`;

    const { table, chart, noteElement } = limpSummaryNodes(summary);
    while (table.rows.length) table.deleteRow(0);

    const notes = [];
    if (!limpOn(stage1)) {
        appendLimpRow(table, 'All SoC values', limited(100));
        notes.push('Limp mode is off.');
    } else {
        appendLimpRow(table, `SoC ≥ ${stage1}%`, limited(100));
        if (limpStage2Active(stage1, stage2)) {
            appendLimpRow(table, `SoC ${stage1}% → ${stage2}%`, `falls to ${power}%`);
            appendLimpRow(table, `SoC ≤ ${stage2}%, until the undervoltage cutoff`, limited(power));
        } else {
            appendLimpRow(table, `SoC ${stage1}% → 0%`, `falls to ${power}%`);
            appendLimpRow(table, 'SoC = 0%', limited(power));
            notes.push('Stage 2 is off or not below stage 1, so the limit falls all the way to 0% SoC.');
        }
        notes.push('Assist that draws less than the limit is not reduced. Walk Assist is limited too.');
        notes.push('The limit rises again only after charging or a restart, not when the voltage recovers.');
    }
    if (!powerSupported) notes.push('This firmware does not report the stage 2 current; its real curve may differ. Update the motor firmware.');

    noteElement.textContent = notes.join(' ');
    renderLimpSocChart(chart, stage1, stage2, power, powerSupported);
}

/*
 * The summary's furniture, built once and then updated in place.
 *
 * This used to replaceChildren() on every call, which was harmless while the chart was only a
 * picture. It is not harmless now: this function runs on every frame of a drag, and removing
 * the chart element from the document — which replaceChildren does even when the same node is
 * put straight back — releases the overlay's pointer capture and ends the drag after one pixel.
 */
let limpNodes = null;
function limpSummaryNodes(summary) {
    if (!limpNodes || limpNodes.summary !== summary || !summary.contains(limpNodes.chart)) {
        const title = document.createElement('div');
        title.className = 'ebics-limp-title';
        title.textContent = 'Battery current limit at low SoC:';
        const table = document.createElement('table');
        table.className = 'ebics-limp-table';
        const chart = limpChartNode();
        const noteElement = document.createElement('div');
        noteElement.className = 'ebics-limp-note';
        summary.replaceChildren(title, table, chart, noteElement);
        limpNodes = { summary, title, table, chart, noteElement };
    }
    return limpNodes;
}

function renderLimitsFields() {
    const draft = ensureDraft();
    const electrical = el('ebicsLimitsElectricalFields');
    const speed = el('ebicsLimitsSpeedFields');
    // Drawn by v3-model-panel.js; kept across redraws and put back under the battery current.
    const boostCurrent = el('evdV3BoostCurrentHost');
    if (electrical) electrical.innerHTML = '';
    if (speed) speed.innerHTML = '';
    const supported = (key) => legacyFieldSupported('p1', key, draft.p1[key]);

    [
        { key: 'system_voltage', label: 'System voltage', options: voltageOptions,
            help: 'Nominal battery voltage. Tells the controller the number of cells for SoC and range: 36 V = 10S, 40 V = 11S, 43 V = 12S, 48 V = 13S, 52 V = 14S. It switches nothing off.' },
        { key: 'current_limit', label: 'Maximum battery current', unit: 'A', ...LEGACY_RANGES.current_limit, step: 1,
            help: 'Hard ceiling on current drawn from the battery, across all assist levels and Walk Assist. Protects the battery/BMS — separate from, and on top of, the Max Power and Max Torque limits of each mode in the eVistDrive Profiles tab.',
            onChange: updateLimpSocSummary, liveUpdate: true },
        { key: 'overvoltage', label: 'Overvoltage cutoff', unit: 'V', ...LEGACY_RANGES.overvoltage, step: 1,
            help: 'Above this voltage the motor does not run and the display shows error 07. Assist returns 1 V below it. Set it above the full-charge voltage (11S: 46.2 V, 13S: 54.6 V).' },
        {
            key: 'undervoltage_under_load', label: 'Undervoltage cutoff under load', unit: 'V', ...LEGACY_RANGES.undervoltage_under_load, step: 0.1,
            fromNative: (value) => Number((value / 1000).toFixed(1)), toNative: (value) => Math.round(value * 1000),
            help: 'Below this voltage all assist stops at once. After about 5 s below it the bike switches off. Set it low enough for the voltage sag under load, but high enough to protect the cells.',
        },
        {
            key: 'battery_recovery_voltage', label: 'Undervoltage recovery margin', unit: 'V', ...LEGACY_RANGES.battery_recovery_voltage, step: 0.1,
            disabled: !supported('battery_recovery_voltage'),
            fromNative: (value) => (supported('battery_recovery_voltage') ? value / 10 : ''), toNative: (value) => Math.round(value * 10),
            help: 'After an undervoltage cut, assist returns when the voltage is this far above the cutoff. Default 1.0 V. Greyed out: the motor firmware is too old.',
        },
        { key: 'battery_capacity', label: 'Battery capacity', unit: 'mAh', ...LEGACY_RANGES.battery_capacity, step: 100,
            help: 'Nominal battery capacity, used for the range/remaining-capacity estimate shown on the display. Doesn\'t affect how the motor is driven.' },
        {
            key: 'limp_mode_soc_limit', label: 'Limp SoC stage 1', unit: '%', min: 1, max: 100, step: 1,
            // 255 is the firmware's "off"; so is 0. A fresh controller ships with both off.
            disabledValue: LIMP_DISABLED, enableLabel: 'Limp mode on', enableDefault: 20,
            help: 'Below this SoC the battery current limit starts to drop. Unticked: no reduction (factory setting).',
            onChange: updateLimpSocSummary,
            liveUpdate: true,
        },
        {
            key: 'limp_mode_soc_limit_stage2', label: 'Limp SoC stage 2', unit: '%', min: 1, max: 100, step: 1,
            disabledValue: LIMP_DISABLED, enableLabel: 'Second stage on', enableDefault: 10,
            help: 'The drop ends here; below it the limit stays constant until the undervoltage cutoff. Must be below stage 1. Unticked: the limit falls all the way to 0% SoC.',
            onChange: updateLimpSocSummary,
            liveUpdate: true,
        },
        {
            key: 'par1_value_offset_6', label: 'Limp battery current', unit: '%', ...LEGACY_RANGES.par1_value_offset_6, step: 1,
            disabled: !supported('par1_value_offset_6'),
            fromNative: (value) => (supported('par1_value_offset_6') ? value : ''),
            help: 'Battery current left at stage 2 and below, in percent of Maximum battery current. Default 50%. Assist that draws less is not reduced. Greyed out: the motor firmware is too old.',
            onChange: updateLimpSocSummary,
        },
    ].forEach((field) => {
        createField(electrical, draft.p1, field);
        if (field.key === 'current_limit' && electrical && boostCurrent) electrical.appendChild(boostCurrent);
    });
    updateLimpSocSummary();

    [
        { key: 'coaster_brake', label: 'Legal speed-limit flag', options: [{ value: true, label: 'Enabled' }, { value: false, label: 'Disabled' }], boolean: true,
            help: 'Turns the speed limit below on or off. When Disabled, there is no speed limit. This same limit can also be lifted temporarily on the bike, without touching Canable, with a handlebar gesture (cycle the assist level Eco→0→Eco within about 2.5 s); repeating the gesture restores the limit. The gesture resets to "restored" every time the bike is switched off.' },
        { key: 'speedmeter_magnets_number', label: 'Speed sensor pulses/revolution', ...LEGACY_RANGES.speedmeter_magnets_number, step: 1,
            help: 'Number of speed-sensor pulses per wheel revolution. Must match your actual sensor/magnet setup — wrong here means every speed and distance reading (and the speed limit) is scaled incorrectly.' },
    ].forEach((field) => createField(speed, draft.p1, field));
    createField(speed, draft.speed, { key: 'speed_limit', label: 'Speed limit', unit: 'km/h', ...LEGACY_RANGES.speed_limit, step: 0.1,
        help: 'Assist fades from 2 km/h below this speed and ends 1.2 km/h above it (see Legal speed-limit flag above to turn this on/off, and the handlebar gesture to lift it temporarily).' });
    createWheelField(speed, draft.speed);
    createField(speed, draft.speed, { key: 'circumference', label: 'Wheel circumference', unit: 'mm', ...LEGACY_RANGES.circumference, step: 1,
        help: 'Wheel circumference in millimetres, used together with the speed sensor to compute speed and distance. Overrides the rough estimate from Wheel diameter above if you\'ve measured your actual tyre. Typical values: 20″=1590, 24″=1905, 26″=2050, 27.5″(650B)=2145, 28″/700C=2224, 29″=2326 — exact figure depends on tyre width, so measure yours (roll the wheel one full turn, marked point to marked point) if you want it precise.' });

    renderLegalLimitState(speed, draft);
}

// CB-018: whether the bike limits your speed is worth more than one entry in a dropdown
// nobody opens. Say it, in the card, in words — and only once it is known, so an unread
// block never claims either way.
function renderLegalLimitState(container, draft) {
    if (!container) return;
    const note = document.createElement('div');
    note.className = 'ebics-source-note';
    note.style.gridColumn = '1 / -1';

    if (!state.ebicsCompatibilityReceived?.p1) {
        note.textContent = 'Speed limit: not read from the controller yet — press "Read" to see whether this bike limits assist.';
    } else if (draft.p1.coaster_brake) {
        const limit = isNumber(draft.speed?.speed_limit) ? `${draft.speed.speed_limit} km/h` : 'the speed set below';
        note.textContent = `Speed limit ACTIVE — assist fades around ${limit} (from 2 km/h below, gone 1.2 km/h above). It can still be lifted on the bike with the Eco→0→Eco handlebar gesture until the next power-off, which Canable cannot see.`;
    } else {
        note.classList.add('ebics-stale-warning');
        note.textContent = '⚠ Speed limit OFF — this bike does not limit assist at any speed. Set the flag above to Enabled and write it if you want the limit.';
    }
    container.appendChild(note);
}

function createWheelField(container, speedDraft) {
    if (!container || !speedDraft) return;
    const wrapper = document.createElement('div');
    wrapper.className = 'ebics-field';
    const label = document.createElement('label');
    label.append('Wheel diameter');
    label.appendChild(helpBadge('Used with the speed sensor pulse count to compute wheel speed. Pick the closest standard size; small errors here are usually not worth chasing — set "Wheel circumference" below directly if you have measured it.'));
    const select = document.createElement('select');
    select.className = 'form-select';
    wheelDiameterTable.forEach((wheel, index) => select.add(new Option(wheel.text, String(index))));
    const selectedIndex = wheelDiameterTable.findIndex((wheel) =>
        wheel.code?.[0] === speedDraft.wheel_diameter?.code?.[0] && wheel.code?.[1] === speedDraft.wheel_diameter?.code?.[1]);
    select.value = String(selectedIndex >= 0 ? selectedIndex : 0);
    select.addEventListener('change', () => {
        speedDraft.wheel_diameter = clone(wheelDiameterTable[parseInt(select.value, 10)]);
    });
    // CB-018: builds its own select rather than going through createField, so it needs the
    // same treatment — otherwise it alone would still show a wheel size nobody read.
    if (fieldIsUnread(speedDraft)) markFieldUnread(select, true);
    wrapper.append(label, select);
    container.appendChild(wrapper);
}

/*
 * FW-044/FW-057: the Walk Assist cut-off speed is edited here for convenience, but it physically
 * lives in the PROFILE BANK blob, not in the 0x6011 record the rest of this tab writes. Both
 * banks are shown side by side (no picker) so the rider can compare/edit them without switching.
 *
 * Writing still needs a guard: state.lastBanks holds placeholder defaults until a bank has
 * actually been read. Sending WRITE_BANK/SAVE_BANKS before that would overwrite the rider's real
 * per-level tuning with those placeholders — so Write/Save check ebicsReceivedBanks per bank.
 */
function bankStateFor(index) {
    const hasData = !!(state.lastBanks && state.ebicsReceivedBanks?.[index]);
    return { index, bank: hasData ? state.lastBanks[index] : WALK_FIELD_PLACEHOLDERS[index], hasData };
}

function setWalkStatus(text, isError = false) {
    const status = el('ebicsWalkStatus');
    if (!status) return;
    status.textContent = text;
    status.style.display = text ? 'block' : 'none';
    status.style.color = isError ? '#b91c1c' : '';
}

// Firmware boot defaults (assist_modes.c BANK_WA_*_DEFAULT) — matches what a fresh bank ships
// with. One independent object PER bank so editing bank 1's placeholder never bleeds into bank 2.
// FW-130: wa_current_pct 30 -> 25 (BANK_WA_CURRENT_DEFAULT; 25 % resolves to the firmware's hard
// WA ceiling, i.e. the most force a walk gets), and wa_target_rpm 18 -> 30: 20 was below the
// firmware minimum anyway, and 30 is the value confirmed on the bike (at 20 the motor cannot
// reach target under load and runs rough). (Historical: older firmware minimum was 20.)
// NW-07 (Walk x2): firmware default is now 60 RPM (WALK_ASSIST_RPM_DEFAULT) and the range 10..60.
const WALK_FIELD_PLACEHOLDERS = [
    { wa_current_pct: 25, wa_target_rpm: 60, wa_latch_after_release: false, wa_latch_timeout_s: 30, wa_cutoff_kmh: 7 },
    { wa_current_pct: 25, wa_target_rpm: 60, wa_latch_after_release: false, wa_latch_timeout_s: 30, wa_cutoff_kmh: 7 },
];

function renderWalkActiveSummary() {
    const active = state.lastBanks?.[0]?.active_bank ?? state.lastBanks?.[1]?.active_bank ?? 0;
    const { bank, hasData } = bankStateFor(active);
    if (el('ebicsWalkSpeed')) el('ebicsWalkSpeed').textContent = hasData ? (bank.wa_target_rpm ?? 'N/A') : String(bank.wa_target_rpm);
}

function renderWalkFields() {
    const bothRead = !!(state.ebicsReceivedBanks?.[0] && state.ebicsReceivedBanks?.[1]);
    const stale = !bothRead && isEbicsConnected();
    if (!bothRead) {
        const text = state.ebicsBankReadError
            ? `Bank read failed: ${state.ebicsBankReadError}`
            : (stale
                ? '⚠ Not read from the controller yet — fields below are placeholders, NOT your bike\'s real settings. Press "Read".'
                : 'Offline defaults — connect and press "Read from bike" to load your real settings.');
        setWalkStatus(text, stale || !!state.ebicsBankReadError);
    } else {
        setWalkStatus('');
    }
    markReadNeeded('walk', stale);
    renderWalkActiveSummary();

    const active = state.lastBanks?.[0]?.active_bank ?? state.lastBanks?.[1]?.active_bank ?? 0;
    [0, 1].forEach((index) => {
        const container = el(`ebicsWalkFields${index}`);
        if (!container) return;
        container.innerHTML = '';
        const { bank, hasData } = bankStateFor(index);
        const label = el(`ebicsWalkBankLabel${index}`);
        if (label) {
            label.textContent = hasData
                ? (index === active ? '— active' : '')
                : (isEbicsConnected() ? '— ⚠ not read yet' : '— offline default');
            label.classList.toggle('ebics-stale-warning', !hasData && isEbicsConnected());
        }
        // CB-026 / FW-130: "Walk motor current" is BACK, because it finally does something.
        // CB-019 removed it for a good reason — the byte travelled all the way (Para1[36] seeds
        // it, the bank stores it in byte 8, the controller reports it back) but no firmware code
        // read it, so the slider moved nothing while the real ceiling was a fixed 40 Iq. FW-130
        // wired assist_modes_get_wa_current_pct() into the Walk Assist ceiling, so the slider is
        // now the single control that says how hard Walk Assist may push.
        createField(container, bank, {
            key: 'wa_current_pct', label: 'Walk motor current', unit: '%', min: 1, max: 100, step: 1,
            help: 'How hard Walk Assist may push, as a percentage of the motor\'s phase-current ceiling. This is the strength control, not a speed: the speed comes from "Walk chainring speed" below. Default 25%, which already reaches the firmware\'s own absolute Walk Assist ceiling — every value from about 23% up gives exactly the same force, so this setting only has room to go DOWN from the default. Getting more force than this needs a firmware change, not a bigger number here.',
        });
        createField(container, bank, {
            key: 'wa_target_rpm', label: 'Walk chainring speed', unit: 'RPM', min: 10, max: 60, step: 1,
            onChange: renderWalkActiveSummary,
            help: 'Target CHAINRING speed Walk Assist tries to hold (the crank/chainring shaft, not the wheel) — bike walking speed then depends on the gear you\'re in, same as normal pedalling. Range 10-60 RPM (default 60) keeps this at a walking pace. The controller holds this speed by easing the current off as the chainring approaches it, so the actual pace sits a little above the number when the going is easy and a little below it on a slope.',
        });
        createField(container, bank, {
            key: 'wa_cutoff_kmh', label: 'Cut-off speed', unit: 'km/h', min: 1, max: 25.5, step: 0.1,
            help: 'Bike-speed safety backstop. Walk Assist holds motor speed, not wheel speed, so in a high gear the bike could otherwise be pushed faster than you can walk beside it. Power is eased off over the last 1.5 km/h before this number and reaches zero at it, so on a light gear you get a smooth reduction rather than the motor cutting out; a further 1 km/h above it stops Walk Assist outright until you press the button again.',
        });
        createField(container, bank, {
            key: 'wa_latch_after_release', label: 'Continue after releasing Walk button',
            options: [
                { value: false, label: 'Off - hold button' },
                { value: true, label: 'On - timed run' },
            ],
            boolean: true,
            help: 'Off (default): you must keep the Walk button held down the whole time — release it and the motor stops immediately. On: releasing the button after a proper press lets Walk Assist keep running hands-free for up to Timed run limit, until you brake, change assist level, press another button, or the timer runs out.',
        });
        createField(container, bank, {
            key: 'wa_latch_timeout_s', label: 'Timed run limit', unit: 's', min: 1, max: 120, step: 1,
            help: 'How long the hands-free timed run (see "Continue after releasing Walk button") is allowed to continue after you release the Walk button, if that option is enabled.',
        });
    });
}

function renderSystemFields() {
    const draft = ensureDraft();
    const motor = el('ebicsSystemMotorFields');
    const ride = el('ebicsSystemRideFields');
    if (motor) motor.innerHTML = '';
    if (ride) ride.innerHTML = '';
    [
        { key: 'speedmeter_magnets_number', label: 'Speed sensor pulses/revolution', ...LEGACY_RANGES.speedmeter_magnets_number, step: 1,
            help: 'Number of speed-sensor pulses per wheel revolution. Must match your actual sensor/magnet setup — wrong here means every speed and distance reading (and the speed limit) is scaled incorrectly.' },
    ].forEach((field) => createField(motor, draft.p1, field));
    [
        { key: 'current_loading_time', label: 'PAS timeout', unit: 's', ...LEGACY_RANGES.current_loading_time, step: 0.1,
            help: 'How long the cranks must stand still, with no pedal pressure for 1 s, before the reverse-pedalling block clears. It does not set when cadence drops to zero: the controller adapts that to your pedalling speed.' },
    ].forEach((field) => createField(ride, draft.p1, field));
}

function renderErrors() {
    const body = el('ebicsControllerErrorsTableBody');
    if (!body) return;
    body.innerHTML = '';
    const errors = state.controllerErrors || [];
    if (!errors.length) {
        const row = body.insertRow();
        const cell = row.insertCell();
        cell.colSpan = 3;
        cell.textContent = state.ebicsCompatibilityReceived?.errors ? 'No controller errors reported.' : 'Errors not read yet.';
        return;
    }
    errors.forEach((code) => {
        const row = body.insertRow();
        row.insertCell().textContent = code;
        row.insertCell().textContent = errorDescriptions[String(code)] || 'Unknown controller error';
        row.insertCell().textContent = errorRecommendations[String(code)] || 'Inspect controller and wiring.';
    });
}

function renderCompatibilityUI() {
    renderLimitsFields();
    renderWalkFields();
    renderSystemFields();
    renderErrors();
    updateSourceLabels();
    limitsChanged();
}

async function readBlock(command, reset, predicate, key, timeoutMs = 1800) {
    reset();
    socket.send(command);
    const received = await waitFor(predicate, timeoutMs, 50);
    if (!received) addLog('WARN', `Timeout while reading eVistDrive compatibility ${key}.`);
    return received;
}

export async function syncAllCompatibilityData() {
    if (!socketReady()) return;
    addLog('REQ', 'Reading eVistDrive compatibility Controller/Assist blocks...');
    state.ebicsCompatibilityReceived = {};
    await readBlock('READ:2:96:7', () => { state.controllerErrors = null; }, () => Array.isArray(state.controllerErrors), 'errors');
    await readBlock('READ:2:96:16', () => { state.lastControllerP0 = null; }, () => state.lastControllerP0 !== null, 'P0');
    await readBlock('READ:2:96:17', () => { state.lastControllerP1 = null; state.controllerParams1 = null; }, () => state.lastControllerP1 !== null, 'P1');
    await readBlock('READ:2:96:18', () => { state.lastControllerP2 = null; }, () => state.lastControllerP2 !== null, 'P2');
    await readBlock('READ:2:50:3', () => { state.controllerSpeedParams = null; }, () => state.controllerSpeedParams !== null, 'speed');
    await readBlock('READ_STARTUP_ANGLE', () => { state.lastStartupAngle = null; }, () => state.lastStartupAngle !== null, 'startup angle');
    renderCompatibilityUI();
}

async function syncWalkData() {
    if (!socketReady()) return;
    addLog('REQ', 'Reading eVistDrive Walk bank settings...');
    setWalkStatus('Reading Walk settings from profile banks...');
    state.ebicsBankReadError = '';
    state.ebicsReceivedBanks = {};
    state.banksSynced = false;
    if (state.lastBanks) {
        delete state.lastBanks[0];
        delete state.lastBanks[1];
    }
    renderCompatibilityUI();

    // Needed only for migration from very old bank blobs that did not store Walk current/RPM.
    await readBlock('READ:2:96:17', () => {
        state.lastControllerP1 = null;
        state.controllerParams1 = null;
    }, () => state.lastControllerP1 !== null, 'P1 for Walk migration');

    const bank0Read = await readBlock('READ_BANK:0', () => {
        state.ebicsReceivedBanks[0] = false;
    }, () => state.ebicsReceivedBanks?.[0] === true, 'bank 1', 3000);
    const bank1Read = await readBlock('READ_BANK:1', () => {
        state.ebicsReceivedBanks[1] = false;
    }, () => state.ebicsReceivedBanks?.[1] === true, 'bank 2', 3000);

    state.banksSynced = !!(state.ebicsReceivedBanks?.[0] && state.ebicsReceivedBanks?.[1]);
    if (!state.banksSynced) {
        const missing = [];
        if (!bank0Read) missing.push('bank 1');
        if (!bank1Read) missing.push('bank 2');
        state.ebicsBankReadError = `${missing.join(', ')} did not answer`;
    }
    renderCompatibilityUI();
}

/*
 * CB-026: the legacy blocks, written by the ONE save action in the top bar.
 *
 * These blocks are not like the eVistDrive blobs: the controller commits them to permanent
 * storage the moment it receives them, so there is no "try it and switch the bike off"
 * for anything in here. That is a property of the controller, not a choice this app makes,
 * and it is why the save dialog says so out loud.
 *
 * Limits and System both live in P1, so they go out as ONE P1 frame. WRITE_LONG_P1 carries a
 * fixed 64-byte structure packed by position: a subset packs every other field from `undefined`
 * (measured 2026-08-07: 15 A / 59 V / 22.44 V became 66 A / 8 V / 1.28 V). So the whole block is
 * sent, but only when one of its fields was edited, on top of a fresh read.
 */

/** Edited fields per block, as text for the dialog. Nothing edited = nothing is sent. */
export function pendingLegacyChanges() {
    const received = state.ebicsCompatibilityReceived || {};
    const draft = state.ebicsCompatibilityDraft;
    const of = (block) => (draft && received[block] ? describeLegacyChanges(block, draft[block], legacyBaseline[block]) : []);
    return [...of('p1'), ...of('speed')];
}

const LEGACY_IO = {
    p1: {
        read: 'READ:2:96:17', write: 'WRITE_LONG_P1', name: 'limits and system', ack: [0x60, 0x11],
        get: () => state.lastControllerP1, set: (value) => { state.lastControllerP1 = value; },
    },
    speed: {
        read: 'READ:2:50:3', write: 'WRITE_LONG_SPEED', name: 'speed limit and wheel', ack: [0x32, 0x03],
        get: () => state.controllerSpeedParams, set: (value) => { state.controllerSpeedParams = value; },
    },
};

async function readLegacyBlock(block) {
    const io = LEGACY_IO[block];
    const before = io.get();
    for (let attempt = 0; attempt < 2; attempt++) {
        const answered = await readBlock(io.read, () => io.set(null), () => io.get() !== null, io.name);
        const value = io.get();
        // A block that did not parse, or whose checksum is wrong, is not evidence of anything.
        if (answered && value && !value.parseError && !value.checksum_missmatch
            && legacyFieldKeys(block).every((key) => value[key] !== undefined)) return clone(value);
    }
    if (io.get() === null) io.set(before); // the other tabs still show this block
    return null;
}

/**
 * Write the edited legacy blocks and check each one by reading it back.
 * Returns { ok, written, uncertain, reason? }: `written` is confirmed by a readback, `uncertain`
 * was sent but not confirmed. The caller does the talking.
 */
export async function writeLegacyBlocks() {
    const received = state.ebicsCompatibilityReceived;
    if (!received) return { ok: true, written: [], uncertain: [] };
    const written = [];
    const draft = ensureDraft();
    // A lost link replaces this object (detection.js): after that the answers may come from
    // another bike, and nothing here may be sent to it or believed from it.
    const alive = () => state.isCanConnected && state.ebicsCompatibilityReceived === received;
    legacySaveRunning = true;
    try {
        for (const block of ['p1', 'speed']) {
            if (!received[block]) continue;
            const io = LEGACY_IO[block];
            const edited = clone(draft[block]);
            let sentAt = 0;
            if (!alive()) return { ok: false, written, uncertain: [], reason: `${io.name}: the connection was interrupted` };
            const result = await writeLegacyBlockVerified(block, edited, legacyBaseline[block], {
                alive,
                read: () => (alive() ? readLegacyBlock(block) : null),
                write: async (values) => {
                    const payload = { ...values };
                    delete payload._rawBytes;
                    delete payload.checksum_missmatch;
                    sentAt = Date.now();
                    socket.send(`${io.write}:${JSON.stringify(payload)}`);
                    // The controller has ONE multi-frame channel: the block must be through
                    // before the check read, or anything else, starts.
                    await delay(LONG_WRITE_GAP_MS);
                },
                refused: () => state.lastErrorAck?.at >= sentAt
                    && state.lastErrorAck.cmdCode === io.ack[0] && state.lastErrorAck.subCode === io.ack[1],
            });
            if (result.back) {
                // What the bike holds is the new reference. The edit stays on screen: on success it
                // is the same thing, on failure it must stay visible as not saved.
                legacyBaseline[block] = clone(result.back);
                const now = draft[block];
                const keep = result.ok ? changedLegacyKeys(block, now, edited) : [...new Set([...result.keys, ...changedLegacyKeys(block, now, edited)])];
                const next = clone(result.back);
                keep.forEach((key) => { next[key] = clone(now[key]); });
                draft[block] = next;
            }
            if (!result.ok) {
                return { ok: false, written, uncertain: result.sent ? [io.name] : [], reason: `${io.name}: ${result.reason}` };
            }
            if (result.sent) written.push(`${io.name} (${describeLegacyValues(block, result.back, result.keys)})`);
        }
        return { ok: true, written, uncertain: [] };
    } finally {
        legacySaveRunning = false;
        renderCompatibilityUI();
    }
}

// One multi-frame transfer must finish before the next one starts; see writeLegacyBlocks().
// A 255-byte bank blob is the longest of them, so the gap is sized for that rather than for
// the 64-byte P1 block.
export const LONG_WRITE_GAP_MS = 600;

/** Throw away on-screen edits to the legacy blocks and rebuild the draft from what was read. */
export function restoreLegacyDraft() {
    state.ebicsCompatibilityDraft = null;
    const draft = ensureDraft();
    const received = state.ebicsCompatibilityReceived;
    captureEvent('controller_params_0');
    captureEvent('controller_params_2');
    // From the read itself. Without this the speed block fell back to the 25 km/h / 2300 mm
    // placeholder while still counting as read, and the next save sent it to the bike.
    for (const block of ['p1', 'speed']) {
        if (legacyBaseline[block]) draft[block] = clone(legacyBaseline[block]);
        else received[block] = false; // came from a file: there is nothing read to go back to
    }
    updateLegacyParamsUI();
}

// CB-026: applyWalk and applySystem are gone. Walk Assist lives inside the bank blob, so the
// top bar's save already carries it when it writes the banks, and the System block is part of
// the single P1 frame writeLegacyBlocks() sends. Both were writing the same bytes a second
// time from a second button.

async function clearControllerErrors() {
    if (!socketReady()) return;
    if (!confirm('Clear all controller error codes?')) return;
    socket.send('WRITE_SHORT:2:96:7:01');
    await delay(500);
    sendCustomFrame(encodeToHex(5, 2, 4, '6007'), '00');
    await delay(500);
    sendCustomFrame(encodeToHex(5, 2, 6, '0000'), '');
    await delay(500);
    socket.send('READ:2:96:7');
    addLog('SAVE_REQ', 'Clear controller errors from eVistDrive System');
}

function calibratePosition() {
    if (!socketReady()) return;
    if (!confirm('WARNING: the motor will spin. Secure the bike with the rear wheel off the ground. The chain may stay on. Continue?')) return;
    socket.send('WRITE_SHORT:2:98:0:0000000000');
    addLog('SAVE_REQ', 'Calibrate position sensor from eVistDrive System');
}

async function restoreControllerDefaults() {
    if (!socketReady()) return;
    const confirmed = confirm(
        'Restore controller defaults using native eVistDrive0x6101?\n\n'
        + 'This overwrites saved controller settings in EEPROM, including P0/P1/P2 Legacy settings, TS coefficient, Walk settings, limits, bank/tuning flags and related controller defaults.\n\n'
        + 'eVistDrive torque zero remains automatic; this is not manual torque-zero calibration.\n\n'
        + 'Continue?'
    );
    if (!confirmed) return;
    socket.send('WRITE_SHORT:2:97:1');
    addLog('SAVE_REQ', 'Restore controller defaults from eVistDrive System (native 0x6101)');
    await delay(1200);
    await syncAllCompatibilityData();
}

function repairChecksum(block) {
    if (!socketReady()) return;
    const snapshot = block === 'P1' ? state.lastControllerP1Read : state.lastControllerP2Read;
    if (!snapshot) {
        addLog('ERR', `Cannot repair ${block} checksum: no last-read snapshot.`);
        return;
    }
    if (!confirm(`Rewrite ${block} from the last-read snapshot to repair its checksum?`)) return;
    socket.send(`WRITE_LONG_${block}:${JSON.stringify(snapshot)}`);
    setTimeout(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send(block === 'P1' ? 'READ:2:96:17' : 'READ:2:96:18');
    }, 1000);
    addLog('SAVE_REQ', `Repair ${block} checksum from eVistDrive System`);
}

/*
 * CB-026: the per-card Read and Write buttons are gone from every eVistDrive tab.
 *
 * Reading one block was always a subset of the top bar's read, and writing one card was
 * always a subset of its save — so a rider faced six buttons that did four overlapping
 * things, with only the tooltips explaining which of them actually survived a power cycle.
 * There is now one read, one save (with the temporary/permanent choice made in the dialog)
 * and one undo, in one place. What stays here is what is genuinely NOT a settings write:
 * calibration, defaults, error clearing and checksum repair.
 */
function bindButtons() {
    el('ebicsCalibratePositionButton')?.addEventListener('click', calibratePosition);
    el('ebicsRestoreControllerDefaultsButton')?.addEventListener('click', restoreControllerDefaults);
    el('ebicsClearControllerErrorsButton')?.addEventListener('click', clearControllerErrors);
    el('ebicsRepairP1ChecksumButton')?.addEventListener('click', () => repairChecksum('P1'));
    el('ebicsRepairP2ChecksumButton')?.addEventListener('click', () => repairChecksum('P2'));
}

export function updateLegacyParamsUI(eventType = '', options = {}) {
    ensureDraft();
    if (eventType) captureEvent(eventType, options);
    if (legacySaveRunning) return; // the save renders once, when it is done
    const relevant = [
        'controller_params_0', 'controller_params_1', 'controller_params_2',
        'controller_speed_params', 'controller_startup_angle', 'controller_errors',
        'controller_bank', // FW-044: unlocks/refreshes the Walk cut-off once banks are read
    ];
    if (!eventType || relevant.includes(eventType)) renderCompatibilityUI();
}

bindButtons();
renderCompatibilityUI();

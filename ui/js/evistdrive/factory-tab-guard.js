// evistdrive/factory-tab-guard.js — the stock Bafang tabs on an eVistDrive controller
//
// The Controller and Assist tabs were written for stock Bafang firmware. eVistDrive stores the
// same blocks but reads only part of them, so a field can be edited, saved and read back without
// ever changing the ride. When (and only when) the controller is recognised as eVistDrive those
// fields are greyed out with a short note; on a stock controller nothing here changes.
//
// A disabled <fieldset> does the greying: it also covers rows the tabs render later, and
// enableAppControls(), which re-enables every control on connect, cannot undo it.
import { updateWriteControlsGating } from '../shared.js';

const NOTE = 'Not used by eVistDrive firmware.';

export const DEAD_FIELDS = Object.freeze({
    ctrlP1MaxCurrentLowChargeInput: 'Not used by eVistDrive firmware. See eVistDrive Limits: Limp battery current.',
    ctrlP1FullRangeInput: NOTE,
    ctrlP1GearRatioInput: NOTE,
    ctrlP1MaxRpmInput: NOTE,
    ctrlP1CadenceSignalsInput: NOTE,
    ctrlP1MotorTypeInput: NOTE,
    ctrlP1PolePairNumberInput: NOTE,
    ctrlP1TempSensorInput: NOTE,
    ctrlP1LampsOnInput: NOTE,
    ctrlP1StartCurrentInput: 'Not used by eVistDrive firmware. See eVistDrive Profiles: Kop na starcie.',
    ctrlP1CurrentShedTimeInput: 'Not used by eVistDrive firmware. See eVistDrive Profiles: Opadanie.',
    ctrlP1PedalTypeInput: NOTE,
    ctrlP1SpeedLimitEnabledInput: 'Not used by eVistDrive firmware. See eVistDrive Limits: Legal speed-limit flag.',
    ctrlP1ThrottleStartInput: NOTE,
    ctrlP1ThrottleEndInput: NOTE,
    ctrlP1WalkAssistSpeedInput: 'eVistDrive uses the eVistDrive Walk tab instead.',
    controllerStartupAngleInput: NOTE,
    controllerStartupAngleInputM820: NOTE,
});
export const DEAD_TABLES = Object.freeze({
    torqueProfileTableBody: 'This table is not used by eVistDrive firmware. Ride feel is set in eVistDrive Profiles.',
    torqueProfileTableBodyM820: 'This table is not used by eVistDrive firmware. Ride feel is set in eVistDrive Profiles.',
});
// What the eVistDrive firmware accepts, where it differs from the stock range.
const RANGES = Object.freeze({
    ctrlP1CurrentLimitInput: { max: '40', placeholder: 'New value (1-40 A)' },
    ctrlP1CurrentLoadTimeInput: { max: '15' },
});
// 60 V and 72 V packs are above what the eVistDrive voltage measurement can read (69.6 V).
const VOLTAGES_NOT_SUPPORTED = ['60', '72'];

const guards = [];

function guard(target, text) {
    if (!target) return;
    const box = document.createElement('fieldset');
    box.className = 'evd-dead-field';
    target.replaceWith(box);
    box.appendChild(target);
    const note = document.createElement('small');
    note.className = 'form-hint';
    note.textContent = text;
    note.hidden = true;
    box.after(note);
    guards.push({ box, note });
}

export function applyFactoryTabGuard(isEvistdrive) {
    guards.forEach(({ box, note }) => {
        box.disabled = isEvistdrive;
        note.hidden = !isEvistdrive;
    });
    Object.entries(RANGES).forEach(([id, values]) => {
        const input = document.getElementById(id);
        if (!input) return;
        Object.entries(values).forEach(([name, value]) => {
            const key = `stock${name}`;
            if (input.dataset[key] === undefined) input.dataset[key] = input.getAttribute(name) ?? '';
            input.setAttribute(name, isEvistdrive ? value : input.dataset[key]);
        });
    });
    const voltage = document.getElementById('ctrlP1SysVoltageSelect');
    // Disabled, not removed: a value already stored in the controller still shows.
    [...(voltage?.options ?? [])].forEach((option) => {
        if (VOLTAGES_NOT_SUPPORTED.includes(option.value)) option.disabled = isEvistdrive;
    });
    updateWriteControlsGating(); // the 0x6101 button changes meaning with the controller
}

export function initFactoryTabGuard() {
    Object.entries(DEAD_FIELDS).forEach(([id, text]) => guard(document.getElementById(id), text));
    Object.entries(DEAD_TABLES).forEach(([id, text]) => guard(document.getElementById(id)?.closest('table'), text));
    window.addEventListener('controller-flavor-changed', (event) => applyFactoryTabGuard(event.detail?.flavor === 'ebics'));
}

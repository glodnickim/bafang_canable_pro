// evistdrive/common.js — pieces every eVistDrive card needs
//
// Everything under ui/js/evistdrive/ belongs to the eVistDrive Ride Core
// configurator. The factory Bafang tabs live one level up in ui/js/ and must
// keep working with an untouched factory controller, so nothing here is
// imported from there — the dependency only ever points this way.
import {
    state, socket, addLog, torqueMvToKg, helpBadge,
} from '../shared.js';

export const LEVEL_NAMES = ['ECO', 'TOUR', 'SPORT', 'SPORT+', 'BOOST'];
export const el = (id) => document.getElementById(id);
export const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
export const displayNumber = (value, precision = 0) => isNumber(value) ? value.toFixed(precision) : 'N/A';
export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function socketReady() {
    if (socket.readyState === WebSocket.OPEN && state.isCanConnected) return true;
    addLog('ERR', 'CAN controller is not connected.');
    return false;
}

export function activeBankIndex() {
    const value = state.lastBanks?.[0]?.active_bank ?? state.lastBanks?.[1]?.active_bank;
    return value === 1 ? 1 : 0;
}

export function currentLevelIndex() {
    const value = state.displayRealtime?.current_assist_level;
    if (Number.isInteger(value) && value >= 1 && value <= 5) return value - 1;
    return 0;
}

export function setText(id, value) {
    const node = el(id);
    // Write only on a real change: the Live and System cards refresh every field on every
    // CAN frame, and most values are identical to the previous frame. A no-op write is
    // still a DOM mutation, with the layout and style work that follows it.
    if (node && node.textContent !== String(value)) node.textContent = value;
}

export function getPedalLoadKg() {
    const raw = isNumber(state.controllerRealtime0?.torque)
        ? state.controllerRealtime0.torque
        : state.sensorRealtime?.torque;
    return isNumber(raw) ? torqueMvToKg(raw) : null;
}

export function currentElectricalPower() {
    const current = state.controllerRealtime1?.current;
    const voltage = state.controllerRealtime1?.voltage;
    return isNumber(current) && isNumber(voltage) ? Math.max(0, current * voltage) : null;
}

/**
 * CB-012: Shift+click a field to put that one value back.
 *
 * `descriptor.restoreValue` is a function returning `{ value, source }` — `source` being
 * 'read' (what the controller sent) or 'defaults' (firmware defaults, when nothing has
 * been read). Cards that do not supply it simply do not get the behaviour.
 *
 * Only ever changes what is on screen. The controller keeps whatever it has until Write.
 */
function attachShiftRestore(input, target, descriptor, onChanged, applyToInput) {
    if (typeof descriptor.restoreValue !== 'function') return;
    const restore = (event) => {
        if (!event.shiftKey) return;
        event.preventDefault(); // do not also focus/toggle the control
        const { value, source } = descriptor.restoreValue();
        if (value === undefined) return;
        target[descriptor.key] = value;
        applyToInput(value);
        addLog('INFO', `${descriptor.label}: back to ${source === 'read' ? 'the value read from the controller' : 'the firmware default'} (not written to the bike yet).`);
        onChanged?.();
    };
    input.addEventListener('click', restore);
    input.title = 'Shift+click to put this one value back to what was read (or to the firmware default).';
}

/*
 * CB-024: last non-zero value of an off-able numeric field, so switching it back on restores
 * what the rider had rather than snapping to a default.
 *
 * UI-ONLY STATE, on purpose. It is never serialized, never written to the controller and
 * never put in the profile object — the wire format has one field with one meaning, and 0 IS
 * "off". Keeping a shadow value in the model would be a second source of truth that the
 * firmware knows nothing about.
 */
const lastNonZeroByField = new Map();

/*
 * How a control gets told that its value was changed somewhere else.
 *
 * Until the editable charts existed, every edit started at the control itself, so a control
 * only ever had to WRITE the model. A chart point that moves writes the same model field, and
 * the number box beside it has to follow immediately — otherwise the two disagree about what
 * the bike is about to be sent.
 *
 * Each field registers a function that re-reads the model and repaints itself. The wrapper
 * carries the key as a data attribute so it can be found without giving every control an id,
 * and the functions live in a WeakMap so a re-rendered card's old controls are collected with
 * their entries. Display only — nothing here changes a value or touches the controller.
 */
const fieldDisplayUpdaters = new WeakMap();

export function registerFieldDisplay(wrapper, key, update) {
    wrapper.dataset.ebicsField = key;
    fieldDisplayUpdaters.set(wrapper, update);
}

/**
 * Repaint every on-screen control bound to `key`. Call AFTER the model has been updated —
 * the registered updaters read the value back out of it.
 */
export function updateFieldDisplays(key, root = document) {
    if (!key) return;
    root.querySelectorAll(`[data-ebics-field="${key}"]`)
        .forEach((node) => fieldDisplayUpdaters.get(node)?.());
}

export function fieldInput(container, target, descriptor, onChanged) {
    if (!container || !target) return;
    if (descriptor.type === 'toggleValue') {
        toggleValueInput(container, target, descriptor, onChanged);
        return;
    }
    const wrapper = document.createElement('div');
    wrapper.className = 'ebics-field';
    const label = document.createElement('label');
    label.append(descriptor.unit ? `${descriptor.label} (${descriptor.unit})` : descriptor.label);
    if (descriptor.help) {
        const details = [descriptor.help];
        if (Object.prototype.hasOwnProperty.call(descriptor, 'factoryDefault')) {
            const fromNative = descriptor.fromNative || ((value) => value);
            const rawDefault = descriptor.factoryDefault;
            const displayDefault = descriptor.type === 'checkbox'
                ? (rawDefault ? 'On' : 'Off')
                : fromNative(rawDefault);
            const suffix = descriptor.type === 'checkbox' || !descriptor.unit
                ? '' : ` ${descriptor.unit}`;
            details.push(`${descriptor.factoryDefaultLabel || 'Factory default'}: ${displayDefault}${suffix}.`);
        }
        if (descriptor.type !== 'checkbox'
            && Number.isFinite(descriptor.min) && Number.isFinite(descriptor.max)) {
            const suffix = descriptor.unit ? ` ${descriptor.unit}` : '';
            details.push(`Allowed range: ${descriptor.min}-${descriptor.max}${suffix}.`);
        }
        label.appendChild(helpBadge(details.join(' ')));
    }
    wrapper.appendChild(label);

    /*
     * CB-024: an optional live caption under the control, e.g. "≈ 60 Nm · 75% of the
     * phase-current limit". Descriptors supply `note(nativeValue)`; it is re-rendered on
     * every edit, including while a slider is being dragged, because a slider without a
     * readout is a control you cannot set deliberately.
     */
    const note = typeof descriptor.note === 'function'
        ? document.createElement('small') : null;
    const refreshNote = () => {
        if (note) {
            note.textContent = descriptor.note(target[descriptor.key]);
        }
    };
    if (note) {
        note.className = 'form-hint';
        note.style.display = 'block';
    }

    const input = document.createElement('input');
    input.disabled = !!descriptor.disabled;
    if (descriptor.disabled) input.dataset.locked = '1';
    if (descriptor.type === 'checkbox') {
        input.type = 'checkbox';
        input.checked = !!target[descriptor.key];
        input.addEventListener('change', () => {
            target[descriptor.key] = input.checked;
            refreshNote();
            onChanged?.();
        });
        attachShiftRestore(input, target, descriptor, onChanged, (value) => {
            input.checked = !!value;
            refreshNote();
        });
        registerFieldDisplay(wrapper, descriptor.key, () => {
            input.checked = !!target[descriptor.key];
            refreshNote();
        });
    } else {
        input.type = 'number';
        input.className = 'form-input';
        input.min = descriptor.min;
        input.max = descriptor.max;
        input.step = descriptor.step ?? 1;
        const fromNative = descriptor.fromNative || ((value) => value);
        const toNative = descriptor.toNative || ((value) => value);
        input.value = fromNative(target[descriptor.key] ?? descriptor.min);

        /*
         * CB-024: an optional slider beside the number box, for settings where the useful
         * question is "more or less" rather than "which exact number" — motor torque and the
         * power ceiling. The number box stays: a slider alone cannot be typed into, and 25 W
         * steps are painful to hit by dragging.
         *
         * Both controls write the same model field and nothing else. Dragging NEVER writes to
         * the controller; that still only happens through the card's Write button.
         */
        const slider = descriptor.slider ? document.createElement('input') : null;
        let framePending = 0;
        const applyNative = (nativeValue, { fromSlider }) => {
            target[descriptor.key] = nativeValue;
            if (!fromSlider && slider) slider.value = fromNative(nativeValue);
            if (fromSlider) input.value = fromNative(nativeValue);
            refreshNote();
        };
        // The model updates on every pixel of the drag so the caption tracks the thumb, but
        // the chart redraw is coalesced to one per animation frame. Plotly cannot keep up
        // with a redraw per input event, and the queued frames are what make a slider feel
        // like it is fighting back.
        const scheduleRedraw = () => {
            if (framePending) return;
            const raf = typeof requestAnimationFrame === 'function'
                ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
            framePending = raf(() => {
                framePending = 0;
                onChanged?.();
            });
        };

        input.addEventListener('change', () => {
            let value = parseFloat(input.value);
            if (!Number.isFinite(value)) value = descriptor.min;
            value = clamp(value, descriptor.min, descriptor.max);
            const nativeValue = toNative(value);
            applyNative(nativeValue, { fromSlider: false });
            // Show the value that will actually be stored. This matters for
            // quantized fields such as the 0.1 kg Start condition thresholds.
            input.value = fromNative(nativeValue);
            onChanged?.();
        });
        attachShiftRestore(input, target, descriptor, onChanged, (value) => {
            input.value = fromNative(value);
            if (slider) slider.value = fromNative(value);
            refreshNote();
        });

        if (slider) {
            slider.type = 'range';
            slider.className = 'ebics-slider';
            slider.min = descriptor.min;
            slider.max = descriptor.max;
            slider.step = descriptor.sliderStep ?? descriptor.step ?? 1;
            slider.value = fromNative(target[descriptor.key] ?? descriptor.min);
            slider.disabled = !!descriptor.disabled;
            slider.addEventListener('input', () => {
                const value = clamp(parseFloat(slider.value), descriptor.min, descriptor.max);
                applyNative(toNative(value), { fromSlider: true });
                scheduleRedraw();
            });
            // Dragging is a preview; letting go is the edit. Snap the thumb to what will
            // really be stored, so a quantized field cannot leave the slider showing a value
            // the controller will never hold.
            slider.addEventListener('change', () => {
                slider.value = fromNative(target[descriptor.key]);
                onChanged?.();
            });
            wrapper.appendChild(slider);
        }

        // Chart -> box. The editable level-curve chart writes the model field and then asks
        // every control bound to that key to repaint, which is how dragging a point makes the
        // number here change under your finger.
        registerFieldDisplay(wrapper, descriptor.key, () => {
            const shown = fromNative(target[descriptor.key] ?? descriptor.min);
            input.value = shown;
            if (slider) slider.value = shown;
            refreshNote();
        });
    }
    wrapper.appendChild(input);
    if (note) {
        refreshNote();
        wrapper.appendChild(note);
    }
    container.appendChild(wrapper);
}

/*
 * CB-024: a checkbox that owns a numeric field whose 0 means "no limit".
 *
 * Off  -> the field is 0, the number/slider are hidden, and the caption says what that
 *         actually means instead of leaving the rider to infer it from a zero.
 * On   -> the field carries the chosen value; the last non-zero one is remembered per
 *         bank/level so toggling off and on does not lose the tuning.
 *
 * Only ever writes the ONE real field. Nothing extra reaches the profile or the wire.
 */
function toggleValueInput(container, target, descriptor, onChanged) {
    const wrapper = document.createElement('div');
    wrapper.className = 'ebics-field';

    const memoryKey = `${descriptor.memoryScope || ''}:${descriptor.key}`;
    const stored = Number(target[descriptor.key]) || 0;
    if (stored > 0) lastNonZeroByField.set(memoryKey, stored);

    const label = document.createElement('label');
    label.append(descriptor.label);
    if (descriptor.help) {
        const details = [descriptor.help];
        if (Object.prototype.hasOwnProperty.call(descriptor, 'factoryDefault')) {
            const raw = Number(descriptor.factoryDefault) || 0;
            details.push(`${descriptor.factoryDefaultLabel || 'Factory default'}: ${raw > 0 ? `${raw} ${descriptor.unit}` : 'off'}.`);
        }
        if (Number.isFinite(descriptor.min) && Number.isFinite(descriptor.max)) {
            details.push(`Allowed range when on: ${descriptor.min}-${descriptor.max} ${descriptor.unit}.`);
        }
        label.appendChild(helpBadge(details.join(' ')));
    }

    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.checked = stored > 0;
    toggle.disabled = !!descriptor.disabled;
    label.prepend(toggle, ' ');
    wrapper.appendChild(label);

    const valueRow = document.createElement('div');
    const slider = document.createElement('input');
    const number = document.createElement('input');
    const note = document.createElement('small');
    note.className = 'form-hint';
    note.style.display = 'block';

    const currentValue = () => Number(target[descriptor.key]) || 0;
    const refresh = () => {
        const value = currentValue();
        const on = value > 0;
        valueRow.style.display = on ? '' : 'none';
        if (on) {
            slider.value = value;
            number.value = value;
        }
        note.textContent = on
            ? (typeof descriptor.onText === 'function' ? descriptor.onText(value) : `${value} ${descriptor.unit}`)
            : (descriptor.offText || 'Off');
    };

    const setValue = (raw, { redrawNow }) => {
        const value = Math.round(clamp(Number(raw) || 0, descriptor.min, descriptor.max));
        target[descriptor.key] = value;
        if (value > 0) lastNonZeroByField.set(memoryKey, value);
        refresh();
        if (redrawNow) onChanged?.();
    };

    slider.type = 'range';
    slider.className = 'ebics-slider';
    number.type = 'number';
    number.className = 'form-input';
    [slider, number].forEach((control) => {
        control.min = descriptor.min;
        control.max = descriptor.max;
        control.step = descriptor.step ?? 1;
        control.disabled = !!descriptor.disabled;
    });

    let framePending = 0;
    slider.addEventListener('input', () => {
        setValue(slider.value, { redrawNow: false });
        number.value = target[descriptor.key];
        if (framePending) return;
        const raf = typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
        framePending = raf(() => { framePending = 0; onChanged?.(); });
    });
    slider.addEventListener('change', () => setValue(slider.value, { redrawNow: true }));
    number.addEventListener('change', () => setValue(number.value, { redrawNow: true }));
    // CB-012 still applies here: Shift+click puts this one value back. Restoring a 0 has to
    // switch the toggle off as well, or the card would show "on" with nothing set.
    attachShiftRestore(number, target, descriptor, onChanged, (value) => {
        toggle.checked = Number(value) > 0;
        refresh();
    });

    toggle.addEventListener('change', () => {
        if (toggle.checked) {
            const remembered = lastNonZeroByField.get(memoryKey);
            const fallback = descriptor.defaultOnValue ?? descriptor.min ?? 0;
            setValue(remembered > 0 ? remembered : fallback, { redrawNow: true });
        } else {
            // Deliberately not through setValue: 0 must not be remembered as "last value".
            target[descriptor.key] = 0;
            refresh();
            onChanged?.();
        }
    });

    valueRow.appendChild(slider);
    valueRow.appendChild(number);
    wrapper.appendChild(valueRow);
    wrapper.appendChild(note);
    registerFieldDisplay(wrapper, descriptor.key, () => {
        toggle.checked = currentValue() > 0;
        refresh();
    });
    refresh();
    container.appendChild(wrapper);
}

/* ── Writing to the controller ──────────────────────────────────────────────────────
 *
 * SAVE_BANKS only tells the controller to persist what it already holds in RAM. Edits
 * made in a card live in the browser until a WRITE_BANK or WRITE_TUNING sends them over,
 * so a "Save to flash" button that sends SAVE_BANKS alone persists the OLD values and the
 * next read brings them straight back. Every one of the three save buttons did exactly
 * that. These helpers live here so all three do the same thing and cannot drift apart.
 *
 * Each waits for the controller's own acknowledgement. Only one write is ever outstanding,
 * so a single result slot per kind is enough.
 */
const WRITE_ACK_TIMEOUT_MS = 5000;

async function waitForResult(read, clear, timeoutMs) {
    clear();
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const result = read();
        if (result) {
            return result.success
                ? { ok: true }
                : { ok: false, reason: result.timedOut ? 'timed out' : (result.error || 'the controller rejected it') };
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return { ok: false, reason: 'no answer from the controller' };
}

// A bank blob is ~190 bytes of multi-frame traffic, hence the generous wait.
export async function writeBankAndWait(bank, timeoutMs = WRITE_ACK_TIMEOUT_MS) {
    const pending = waitForResult(() => state.lastBankWriteResult,
        () => { state.lastBankWriteResult = null; }, timeoutMs);
    socket.send(`WRITE_BANK:${JSON.stringify(bank)}`);
    return pending;
}

export async function writeTuningAndWait(tuning, timeoutMs = WRITE_ACK_TIMEOUT_MS) {
    const pending = waitForResult(() => state.lastTuningWriteResult,
        () => { state.lastTuningWriteResult = null; }, timeoutMs);
    socket.send(`WRITE_TUNING:${JSON.stringify(tuning)}`);
    return pending;
}

// Fresh READ_BANK of one bank, for the save path's readback. Bound to THIS request: the receive
// counter (state.bankRxSeq, counted in websocket.js) is captured before the request is sent, so an
// answer that arrived earlier never counts. The bank answer has no request id, so an answer to an
// older READ_BANK still in flight could arrive after the send; it comes before ours (one bus, one
// server queue), hence after the first new answer we wait `settleMs` and the newest answer wins.
// The received flags are left alone, so a failed read never marks the bank as unread.
export async function readBankAndWait(index, timeoutMs = 3000, settleMs = 300) {
    const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const seq = () => state.bankRxSeq?.[index] ?? 0;
    const seqAtSend = seq();
    const errorsAtSend = state.bankReadErrorSeq ?? 0;
    socket.send(`READ_BANK:${index}`);
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (seq() > seqAtSend && state.lastBanks?.[index]) {
            await sleepMs(settleMs);
            // Re-check after the settle window: a read error after the send means this request
            // failed, even if an (older) answer arrived; otherwise state.lastBanks holds the newest
            // answer received after the send, and that is what the caller compares.
            if ((state.bankReadErrorSeq ?? 0) > errorsAtSend) return { ok: false, reason: state.ebicsBankReadError || 'bank read error' };
            return { ok: true };
        }
        if ((state.bankReadErrorSeq ?? 0) > errorsAtSend) return { ok: false, reason: state.ebicsBankReadError || 'bank read error' };
        await sleepMs(20);
    }
    return { ok: false, reason: 'no answer from the controller' };
}

// The controller defers the actual flash write to full standstill; this only confirms it
// accepted the request (there is no flash-done report for banks).
export async function saveToFlashAndWait(timeoutMs = WRITE_ACK_TIMEOUT_MS) {
    const pending = waitForResult(() => state.lastBankSaveResult,
        () => { state.lastBankSaveResult = null; }, timeoutMs);
    socket.send('SAVE_BANKS');
    return pending;
}

// Drawing a chart nobody can see costs exactly as much as drawing one they can. The Live
// and Limits cards already checked this; Profiles and Dynamics did not, so switching to
// any eVistDrive tab redrew five hidden charts.
/*
 * CB-026: "you are looking at placeholders, press Read" now has ONE button to point at.
 *
 * Each card used to highlight its own Read button. With a single read in the top bar they
 * would all be toggling the same class, and the last card to render would decide — so a fresh
 * Profiles tab could switch off a warning that Limits still needs. The flags are therefore
 * collected and the highlight is on while ANY source is stale.
 */
const staleReadSources = new Set();

export function markReadNeeded(sourceId, stale) {
    if (stale) staleReadSources.add(sourceId);
    else staleReadSources.delete(sourceId);
    el('evdReadAllButton')?.classList.toggle('btn-needs-read', staleReadSources.size > 0);
}

// Shared Plotly styling. Every eVistDrive chart starts here so they read as one
// set instead of five slightly different ones.
export function plotLayout(titleX, titleY) {
    return {
        // Top margin must leave room for the legend, which sits ABOVE the plot area (y > 1).
        // With t:18 the legend rendered outside the chart and painted over the input fields
        // above it (most visible on the two-series Deceleration chart).
        margin: { l: 58, r: 24, t: 58, b: 52 },
        paper_bgcolor: '#ffffff', plot_bgcolor: '#f8fafc',
        font: { family: 'system-ui, sans-serif', size: 11, color: '#475569' },
        xaxis: { title: titleX, gridcolor: '#e2e8f0', zerolinecolor: '#cbd5e1' },
        yaxis: { title: titleY, gridcolor: '#e2e8f0', rangemode: 'tozero' },
        legend: { orientation: 'h', y: 1.06, yanchor: 'bottom' },
        hovermode: 'x unified',
    };
}

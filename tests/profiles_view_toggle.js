// eVistDrive Profiles panel: the Prosty / Zaawansowany switch must not lose any action.
// Renders the real v3-model-panel.js into a tiny in-memory DOM (no browser, no jsdom) with
// shared.js / common.js / global-actions.js replaced by stubs, then checks:
//  - default view is Prosty, the choice is stored in localStorage (and a throwing localStorage
//    does not break loading);
//  - the advanced view holds every control of the panel (buttons and fields per level, rider,
//    pressure thresholds, charts, hardware links), and nothing shown in Prosty is missing there;
//  - switching back and forth keeps the same set;
//  - order: level cards first (after the banner), then pressure thresholds;
//  - level cards carry no explanatory text: settings are explained once (no help text twice);
//  - before a read: compact banner, "podgląd fabryczny" tag; pressure fields stay VISIBLE (owner rule:
//    every settable parameter has a field) with factory values, disabled.
const path = require('path');
const { pathToFileURL } = require('url');
const mod = require('module');

let failures = 0;
function check(name, ok, detail = '') {
    if (ok) console.log(`  PASS ${name}`);
    else { failures++; console.error(`  FAIL ${name} ${detail}`); }
}

// ---- minimal DOM ---------------------------------------------------------------------------
class ClassList {
    constructor(owner) { this.owner = owner; }
    get set() { return new Set(this.owner.className.split(/\s+/).filter(Boolean)); }
    write(set) { this.owner.className = [...set].join(' '); }
    add(...c) { const s = this.set; c.forEach((x) => s.add(x)); this.write(s); }
    remove(...c) { const s = this.set; c.forEach((x) => s.delete(x)); this.write(s); }
    contains(c) { return this.set.has(c); }
    toggle(c, force) { const on = force === undefined ? !this.contains(c) : !!force; if (on) this.add(c); else this.remove(c); return on; }
}
class Node {
    constructor(tag) {
        this.tagName = tag.toUpperCase();
        this.children = [];
        this.parent = null;
        this.attributes = {};
        this.listeners = {};
        this.className = '';
        this.classList = new ClassList(this);
        this.dataset = {};
        this.style = { setProperty(k, v) { this[k] = v; } };
        this._text = '';
        this.id = '';
        this.value = '';
        this.disabled = false;
        this.open = false;
    }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) { this.children = []; this._text = String(v); }
    append(...nodes) { nodes.forEach((n) => this.appendChild(typeof n === 'string' ? Object.assign(new Node('#text'), { _text: n }) : n)); }
    appendChild(n) { n.parent = this; this.children.push(n); return n; }
    replaceChildren(...nodes) { this.children = []; this._text = ''; this.append(...nodes); }
    replaceWith(n) { const p = this.parent; if (!p) return; const i = p.children.indexOf(this); n.parent = p; p.children[i] = n; this.parent = null; }
    add(option) { this.appendChild(option); }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k] ?? null; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    dispatch(type) { (this.listeners[type] || []).forEach((fn) => fn({ type, target: this, preventDefault() {}, stopPropagation() {} })); }
    click() { if (!this.disabled) this.dispatch('click'); }
    walk(fn) { fn(this); this.children.forEach((c) => c.walk(fn)); }
    all(pred) { const out = []; this.walk((n) => { if (pred(n)) out.push(n); }); return out; }
    closestClass(c) { let n = this; while (n) { if (n.classList.contains(c)) return n; n = n.parent; } return null; }
}
const body = new Node('body');
const byId = (id) => { let hit = null; body.walk((n) => { if (!hit && n.id === id) hit = n; }); return hit; };
global.document = {
    body,
    createElement: (tag) => new Node(tag),
    createElementNS: (_ns, tag) => new Node(tag),
    getElementById: byId,
    querySelector: () => null,
    querySelectorAll: (sel) => {
        const m = /^#(\S+) \[data-view\]$/.exec(sel);
        if (!m) return [];
        const root = byId(m[1]);
        return root ? root.all((n) => n.dataset.view !== undefined) : [];
    },
};
global.window = { addEventListener() {}, devicePixelRatio: 1 };
global.Option = class extends Node { constructor(text, value) { super('option'); this._text = text; this.value = value; } };
const storage = new Map();
let storageThrows = false;
global.localStorage = {
    getItem: (k) => { if (storageThrows) throw new Error('blocked'); return storage.has(k) ? storage.get(k) : null; },
    setItem: (k, v) => { if (storageThrows) throw new Error('blocked'); storage.set(k, String(v)); },
};
global.__evdTestState = { isCanConnected: false, lastBanks: null, ebicsReceivedBanks: null };

// ---- module stubs --------------------------------------------------------------------------
const dataUrl = (src) => `data:text/javascript,${encodeURIComponent(src)}`;
const STUBS = {
    '../shared.js': `export const socket = { readyState: 1 }; export const state = globalThis.__evdTestState;
        export function addLog() {}
        export function helpBadge(text) { const b = document.createElement('button'); b.className = 'ebics-help'; b.textContent = '?'; b.setAttribute('data-help', text); return b; }`,
    './common.js': `export const el = (id) => document.getElementById(id); export const socketReady = () => !!globalThis.__evdSocketReady;
        export const markReadNeeded = () => {}; export const writeBankAndWait = async (b) => (globalThis.__evdBankWrite ? globalThis.__evdBankWrite(b) : { ok: true }); export const saveToFlashAndWait = async () => ({ ok: true });
        export const readBankAndWait = async (i) => (globalThis.__evdBankRead ? globalThis.__evdBankRead(i) : { ok: true });`,
    './global-actions.js': 'export const markUnsavedInRam = () => {}; export const clearUnsavedInRam = () => {};',
};
mod.registerHooks({
    resolve(specifier, context, next) {
        if (STUBS[specifier] && context.parentURL?.endsWith('v3-model-panel.js')) return { url: dataUrl(STUBS[specifier]), shortCircuit: true };
        return next(specifier, context);
    },
});

(async () => {
    const dir = path.join(__dirname, '..', 'ui', 'js', 'evistdrive');
    const P = await import(pathToFileURL(path.join(dir, 'v3-model-protocol.js')).href);
    const tab = new Node('div'); tab.id = 'tab-ebics-profiles';
    const toggle = new Node('div'); toggle.id = 'evdV3ViewToggle';
    const simpleBtn = new Node('button'); simpleBtn.dataset.view = 'simple';
    const advancedBtn = new Node('button'); advancedBtn.dataset.view = 'advanced';
    toggle.append(simpleBtn, advancedBtn);
    const root = new Node('div'); root.id = 'evdV3Panel';
    tab.append(toggle, root);
    body.appendChild(tab);

    const panel = await import(pathToFileURL(path.join(dir, 'v3-model-panel.js')).href);
    for (const mode of P.MODES) for (const key of ['assist', 'attack', 'release', 'start', 'carry', 'range']) {
        for (const correction of [0, 50, 100]) {
            const level = { ...P.factoryLevels()[0], mode: mode.id, [key]: correction };
            const native = panel.nativeValue(level, key);
            const back = panel.nativeToCorrection(level, key, native);
            // Asysta capped at 800 % and Attack at the mode's rise floor: the roundtrip returns the lowest correction giving the same value.
            const same = back.correction === correction || (((key === 'assist' && native === P.ASSIST_MAX_PCT) || (key === 'attack' && native === P.attackFloorMs(mode.id) / 1000))
                && panel.nativeValue({ ...level, [key]: back.correction }, key) === native && back.correction < correction);
            check(`native roundtrip ${mode.name} ${key} ${correction}`, same && !back.clipped);
        }
        const level = { ...P.factoryLevels()[0], mode: mode.id };
        check(`native clipping ${mode.name} ${key}`, panel.nativeToCorrection(level, key, 1e6).clipped && panel.nativeToCorrection(level, key, -1).clipped);
    }
    for (const key of ['assist', 'attack', 'release', 'start', 'carry', 'range']) {
        const ax = panel.nativeAxis(key);
        const eco = { ...P.factoryLevels()[0], mode: 0 }, sport = { ...P.factoryLevels()[0], mode: 2 };
        const v = key === 'start' ? 24 : panel.nativeValue({ ...eco, [key]: 100 }, key);
        const a = panel.nativeValue({ ...eco, [key]: panel.axisToCorrection(eco, key, v) }, key);
        const b = panel.nativeValue({ ...sport, [key]: panel.axisToCorrection(sport, key, v) }, key);
        const stepTol = (x) => Math.abs(x - v) / v < 0.02;
        check(`shared axis ${key}: one axis for all modes, same position = same value where both modes reach it`,
            ax.min < ax.max && (!stepTol(a) || !stepTol(b) || Math.abs(a - b) / v < 0.03));
    }
    const switched = panel.changeModeNative(P.factoryLevels()[0], 2);
    check('ECO 100 to SPORT clamps to 150 percent', switched.clipped && switched.level.assist === 0 && panel.nativeValue(switched.level, 'assist') === 150);

    panel.bindModelPanel();

    // ---- view choice and storage ----
    check('default view is Prosty', root.dataset.view === 'simple' && tab.dataset.evdView === 'simple');
    check('toggle shows Prosty pressed', simpleBtn.getAttribute('aria-pressed') === 'true' && advancedBtn.getAttribute('aria-pressed') === 'false');
    storageThrows = true;
    check('throwing localStorage -> Prosty, no exception', panel._loadViewForTests() === 'simple');
    panel.setProfilesView('advanced'); // must not throw either
    check('switch works while localStorage throws', root.dataset.view === 'advanced');
    storageThrows = false;
    panel.setProfilesView('simple');

    // ---- before a read ----
    check('simple: retired angle LS absent before read', !byId('evdV3AngleSimple') && !byId('evdV3AngleLs'));
    const banner = byId('evdV3Banner');
    check('not connected: compact banner', !!banner && /Read from bike/.test(banner.textContent));
    check('cards show "podgląd fabryczny"', root.all((n) => n.classList.contains('evd-v3-tag')).filter((n) => n.textContent === 'podgląd fabryczny').length === 5);
    const boostEmpty = byId('evdV3Boost');
    check('Boost visible before read, its settings disabled',
        ['evdV3BoostEnabled', 'evdV3BoostDuration', 'evdV3BoostModes', 'evdV3BoostStrength'].every((id) => byId(id)?.disabled)
        && !!boostEmpty && !byId('evdV3BoostLevel').disabled);
    check('cards marked as preview', root.all((n) => n.classList.contains('is-preview') && n.classList.contains('evd-v3-card')).length === 5);
    const pressureEmpty = byId('evdV3Pressure');
    const pInputs = pressureEmpty.all((n) => n.tagName === 'INPUT');
    check('pressure fields visible before read (factory preview), all disabled',
        pressureEmpty.classList.contains('is-preview') && pInputs.length >= 2 && pInputs.every((n) => n.disabled)
        && /podgląd fabryczny/.test(pressureEmpty.textContent));
    panel.setProfilesView('advanced');
    const riderPreview = byId('evdV3Rider');
    check('advanced: retired angle LS absent before read', !byId('evdV3AngleLs'));
    check('rider factory preview has all disabled fields', riderPreview.all((n) => n.tagName === 'INPUT').length === 2
        && riderPreview.all((n) => n.tagName === 'INPUT').every((n) => n.disabled)
        && /podgląd fabryczny/i.test(riderPreview.textContent));
    panel.setProfilesView('simple');

    // ---- Moc maks. follows the battery power (P1 current x system voltage) ----
    const powerInput = () => byId('evdV3-0-power');
    const powerSub = () => powerInput().parent.children[0].children.find((n) => n.classList.contains('evd-sl-sub'));
    check('before P1: fallback 15 A × 48 V flagged', !panel.v3PowerSourceKnown() && powerSub().classList.contains('is-fallback')
        && /przyjęto 15 A × 48 V/.test(powerSub().textContent) && /odczytaj z roweru/.test(powerSub().title));
    check('before P1: slider max = 720 W + "bez limitu" stop', Number(powerInput().max) === 730 && panel.batteryPowerW() === 720);
    global.__evdTestState.lastControllerP1 = { current_limit: 20, system_voltage: 52 };
    panel.onPowerSourceChanged();
    check('after P1: battery power 20 A × 52 V = 1040 W', panel.batteryPowerW() === 1040 && panel.v3PowerSourceKnown());
    check('after P1: slider max follows (1040 W + "bez limitu" stop)', Number(powerInput().max) === 1050);
    check('after P1: note shows the source, not flagged', /z 20 A × 52 V/.test(powerSub().textContent) && !powerSub().classList.contains('is-fallback'));
    check('after P1: factory levels take the new mode defaults', panel._modelForTests.levels.every((l) => l.maxPowerW === P.modeDefaultPowerW(l.mode))
        && panel._modelForTests.levels[0].maxPowerW === Math.round(1040 * P.MODES[0].powerPct / 100));
    // Limits tab edit (draft after P1 was read) wins over the last read
    global.__evdTestState.ebicsCompatibilityReceived = { p1: true };
    global.__evdTestState.ebicsCompatibilityDraft = { p1: { current_limit: 25, system_voltage: 48 } };
    panel.onPowerSourceChanged();
    check('Limits tab edit (25 A × 48 V) drives the slider', panel.batteryPowerW() === 1200 && Number(powerInput().max) === 1210);
    const hwPos = powerInput(); hwPos.value = hwPos.max; hwPos.dispatch('input');
    check('last slider stop = no mode limit', panel._modelForTests.levels[0].maxPowerW === P.HW_POWER_W);
    panel._modelForTests.levels[0].maxPowerW = P.modeDefaultPowerW(panel._modelForTests.levels[0].mode);
    panel.renderPanel();

    // ---- with a read: baseline and a bank with equal thresholds ----
    const S = global.__evdTestState;
    S.isCanConnected = true;
    S.lastBanks = [{ active_bank: 0, bank_schema_version: 11, levels: Array.from({ length: 5 }, () => ({ minimum_pedal_load_kg: 4, riding_minimum_pedal_load_kg: 3 })) }];
    S.ebicsReceivedBanks = [true];
    panel._modelForTests.baseline = P.cloneLevels(panel._modelForTests.levels);
    panel._modelForTests.riderBaseline = { ...panel._modelForTests.rider };
    panel._modelForTests.caps = { model: true, modelWritable: true, rider: true, caps: P.RIDER_REQUIRED_CAPS, riderHold: true };

    // A control's identity: id, else aria-label, else button text.
    const controls = () => root.all((n) => ['BUTTON', 'INPUT', 'SELECT'].includes(n.tagName) && !n.classList.contains('ebics-help'))
        .map((n) => `${n.tagName}:${n.id || n.getAttribute('aria-label') || n.textContent}${n.closestClass('evd-v3-card') ? `@${n.closestClass('evd-v3-card').id}` : ''}`);

    panel.renderPanel();
    check('read + connected: no banner', !byId('evdV3Banner'));
    const simple = new Set(controls());
    check('simple hides rider strength text', !/Twoja si?a|Twojej si?y/.test(root.textContent));
    check('simple shows full effort slider', !!byId('evdV3-0-range'));
    check('simple: shared pressure sliders', simple.has('INPUT:evdV3PressStart') && simple.has('INPUT:evdV3PressRide'));
    check('simple: link to advanced thresholds', simple.has('BUTTON:evdV3PressureToAdvanced'));
    check('simple: no attack/release/carry', ![0, 1, 2, 3, 4].some((i) => ['attack', 'release', 'carry'].some((k) => byId(`evdV3-${i}-${k}`))));
    check('simple support displays native percent', byId('evdV3-0-assist').getAttribute('aria-valuetext') === '100 %');
    check('simple: no retired angle LS control', !simple.has('INPUT:evdV3AngleLs') && !byId('evdV3AngleSimple'));
    check('simple: no rider, charts, hardware', !byId('evdV3Rider') && !byId('evdV3ChartEffort') && !byId('evdV3Hardware'));
    for (let i = 0; i < 5; i++) {
        // owner 2026-11-18: one save path — the simple view has no per-level send button
        check(`simple level ${i + 1}: mode buttons, 3 big sliders, no per-level send`, P.MODES.every((m) => simple.has(`BUTTON:${m.name}@evdV3Card-${i}`))
            && ['assist', 'power', 'start', 'range'].every((k) => simple.has(`INPUT:evdV3-${i}-${k}@evdV3Card-${i}`))
            && !simple.has(`BUTTON:evdV3WriteOne-${i}@evdV3Card-${i}`));
    }
    // shared pressure slider applies to all levels and keeps riding <= start
    const ps = byId('evdV3PressStart'); ps.value = '2.5'; ps.dispatch('input');
    check('shared start applied to all levels, riding clamped', S.lastBanks[0].levels.every((lv) => lv.minimum_pedal_load_kg === 2.5 && lv.riding_minimum_pedal_load_kg === 2.5));

    // ---- one mini chart per card: Asysta + Kop (rise and fade) + Moc bar, redrawn live ----
    for (let i = 0; i < 5; i++) {
        const card = byId(`evdV3Card-${i}`);
        const charts = card.all((n) => n.tagName === 'SVG');
        check(`simple level ${i + 1}: exactly one chart`, charts.length === 1 && charts[0].id === `evdV3Mini-${i}`);
        const series = new Set(charts[0].children.map((n) => n.getAttribute('data-series')));
        check(`level ${i + 1}: chart has support, Kop and power bar`, ['support', 'kop', 'power', 'power-default'].every((k) => series.has(k)));
        check(`level ${i + 1}: inline legend Asysta / Kop / Moc`, /Asysta.*Kop.*Moc/.test(card.all((n) => n.classList.contains('evd-v3-combo-legend'))[0]?.textContent || ''));
    }
    const part = (key) => byId('evdV3Mini-0').children.find((n) => n.getAttribute('data-series') === key);
    const barWidth = () => Number(part('power').getAttribute('width'));
    const pw = byId('evdV3-0-power');
    pw.value = '200'; pw.dispatch('input');
    const narrow = barWidth();
    pw.value = '1000'; pw.dispatch('input');
    check('Moc: bar follows the slider live', barWidth() > narrow, `(${narrow} -> ${barWidth()})`);
    check('Moc: battery power from the mode share', panel.batteryPowerW() === P.modeDefaultPowerW(P.MODES.find((m) => m.powerPct === 100).id));
    const lvl0 = panel._modelForTests.levels[0];
    check('Moc: share of the battery power, no limit = full', Math.abs(panel.powerShare(lvl0) - Math.min(1, 1000 / panel.batteryPowerW())) < 1e-9
        && panel.powerShare({ ...lvl0, maxPowerW: P.HW_POWER_W }) === 1);
    pw.value = String(Math.round(P.modeDefaultPowerW(lvl0.mode) / 50) * 50); pw.dispatch('input');
    // Kop: rises, then falls (time chart), scales with the slider
    const share = (start, t) => panel.startDemoShare({ ...lvl0, start }, t);
    check('Kop: starts at 0, rises, then falls back to 0', share(50, 0) === 0 && share(50, 1) > share(50, 0.1) && share(50, 3.4) === 0 && share(50, 4) === 0
        && share(50, 1) > share(50, 2.5));
    check('Kop: more Kop = higher curve', share(100, 1) > share(50, 1) && share(0, 1) === 0);
    const kopYs = () => part('kop').getAttribute('d').split(/[ML]/).filter((pt) => pt.trim()).map((pt) => Number(pt.split(',')[1]));
    const st = byId('evdV3-0-start');
    // Shared native axis (physical kg): the default ECO Kop is 18.2 kg (35 control kg), 12.5 kg is the strongest ECO Kop.
    st.value = '18.2'; st.dispatch('input');
    const ys = kopYs();
    const top = Math.min(...ys);
    const topAt = ys.indexOf(top);
    check('Kop curve in the chart goes up and then down', top < ys[0] && top < ys[ys.length - 1] && topAt > 0 && topAt < ys.length - 1);
    st.value = '12.6'; st.dispatch('input');
    check('Kop curve higher with the slider', Math.min(...kopYs()) < top);
    st.value = '200'; st.dispatch('input'); // past the strongest-to-weakest band: Kop off
    check('Kop = 0: flat curve', new Set(kopYs()).size === 1);
    st.value = '50'; st.dispatch('input');

    // order: cards first, then pressure
    const order = root.children.map((n) => n.id || n.className);
    check('order: save bar, level cards, then pressure', order[0] === 'evdV3SaveBar' && order[1] === 'evd-v3-grid' && order[2] === 'evdV3Pressure', JSON.stringify(order));
    // save bar (owner 2026-11-18): read -> clean; an edit -> dirty with the field named; one save button
    const bar = () => byId('evdV3SaveBar');
    check('save bar present with the one save button', !!bar() && !!byId('evdV3SaveToBike'));

    advancedBtn.click();
    check('click Zaawansowany -> stored', storage.get('evdProfilesView') === 'advanced' && root.dataset.view === 'advanced');
    const carryCaption = () => byId('evdV3-0-carry').parent.all((n) => n.classList.contains('evd-v3-effective'))[0].textContent;
    check('old carry caption includes time and distance', /tryb: [\d.]+–[\d.]+ %/.test(carryCaption()) && carryCaption().includes('1,2 s'));
    panel._modelForTests.caps.carryV2 = true;
    panel.renderPanel();
    check('new carry caption has short range', carryCaption().includes('tryb: 10–40 %'));
    const carryLegend = byId('evdV3Legend').all((n) => n.tagName === 'DT' && n.textContent.includes('Dopych'))[0];
    check('new carry legend mentions 20 km/h', carryLegend.children[0].getAttribute('data-help').includes('20 km/h'));
    panel._modelForTests.caps.carryV2 = false;
    panel.renderPanel();
    // Carry slider text, note and legend with and without carryPush (bit 21).
    {
        const M = panel._modelForTests;
        const eco = { ...P.factoryLevels()[0], mode: 0 };
        const expected = {
            false: { 0: 'wył.', 50: 'siła 20 % · najwyżej 1,2 s lub 1,5 m', 60: 'siła 23 % · najwyżej 1,2 s lub 1,5 m', 100: 'siła 40 % · najwyżej 1,2 s lub 1,5 m' },
            true: { 0: 'wył.', 50: 'siła 20 % · najwyżej 1,2 s lub 1,5 m', 60: 'siła 23 % · najwyżej 1,6 s lub 2 m', 100: 'siła 40 % · najwyżej 3 s lub 5 m (poza EN 15194)' },
        };
        const pushNote = 'Tyle najwyżej silnik jeszcze pcha po zatrzymaniu korby. Lekkie pchnięcie daje ok. 1/3 tej długości, mocne całą. Kończy się na czasie albo drodze, co przyjdzie pierwsze.';
        const oldNote = 'Tyle najwyżej silnik jeszcze pcha po zatrzymaniu korby. Kończy się na czasie albo drodze, co przyjdzie pierwsze. Ten silnik może skrócić dopych do 2 m.';
        for (const push of [false, true]) {
            M.caps.carryPush = push;
            for (const v2 of [false, true]) {
                M.caps.carryV2 = v2;
                for (const c of [0, 50, 60, 100]) {
                    const got = panel.describeEffective({ ...eco, carry: c }, 'carry');
                    const want = push ? ({ 0: 'wył.', 50: 'najwyżej 1,5 m lub 1,2 s · siła 67 %', 60: 'najwyżej 2 m lub 1,6 s · siła 67 %', 100: 'najwyżej 5 m lub 3 s · siła 67 % (poza EN 15194)' })[c] : expected[v2][c];
                    check(`carry text v2=${v2} push=${push} slider=${c}`, got === want, `(got "${got}", want "${want}")`);
                }
            }
            panel.renderPanel();
            const row = () => byId('evdV3-0-carry').parent;
            const box = () => row().all((n) => n.classList.contains('evd-sl-number'))[0];
            const label = () => row().all((n) => n.tagName === 'LABEL')[0].textContent;
            check(`carry label push=${push}`, label() === (push ? 'Dopych (najwyżej, m)' : 'Dopych (siła, %)'));
            if (push) {
                const saved = M.levels[0].carry;
                for (const [c, value] of [[0, '0'], [50, '1.5'], [60, '2'], [100, '5']]) {
                    M.levels[0].carry = c; panel.renderPanel();
                    check(`carry metres box ${c}`, box().value === value);
                }
                check('carry 100 preserved on render', M.levels[0].carry === 100);
                check('carry axis metres', byId('evdV3-0-carry').min === '0' && byId('evdV3-0-carry').max === '5' && byId('evdV3-0-carry').step === '0.1');
                box().value = '2.0'; box().dispatch('change');
                check('carry typed 2 m', panel.describeEffective(M.levels[0], 'carry') === 'najwyżej 2 m lub 1,6 s · siła 67 %');
                check('carry no mode range', !carryCaption().includes('tryb:'));
                box().value = '6'; box().dispatch('change');
                check('carry above 5 selects 100', M.levels[0].carry === 100);
                M.levels[0].carry = saved; panel.renderPanel();
            } else check('carry short range', carryCaption().includes('tryb: 10–40 %'));
            const note = () => byId('evdV3Card-0').all((n) => n.classList.contains('evd-v3-carry-note'))[0]?.textContent;
            check(`carry note push=${push}`, note() === (push ? pushNote : oldNote), `(got "${note()}")`);
            const legend = () => byId('evdV3Legend').all((n) => n.tagName === 'DT' && n.textContent.includes('Dopych'))[0];
            const dl = legend().parent;
            const short = dl.children[dl.children.indexOf(legend()) + 1]?.textContent ?? '';
            const full = legend().children[0].getAttribute('data-help');
            check(`carry legend push=${push} explains % s m`,
                /% = jaka część wspomagania sprzed zatrzymania zostaje \((od silnika 0\.803 )?co najmniej ok\. 2\/3\)/.test(full)
                && /s i m = najdłuższy czas i droga/.test(full)
                && /^Po mocnym nacisku i zatrzymaniu korby/.test(short));
            if (push) check('carry legend with push: no km/h, press strength decides', !/km\/h/.test(short) && !/km\/h/.test(full)
                && /siła pchnięcia/.test(full) && /ok\. 1\/3/.test(full));
            else check('carry legend without push keeps 20/10 km/h wording', /km\/h/.test(short) && /km\/h/.test(full));
        }
        // Note is present before reading the bike (no caps yet) in the advanced view.
        const savedCaps = M.caps;
        M.caps = null;
        panel.setProfilesView('advanced');
        panel.renderPanel();
        check('carry note visible before read', byId('evdV3Card-0').all((n) => n.classList.contains('evd-v3-carry-note'))[0]?.textContent === oldNote);
        M.caps = savedCaps;
        M.caps.carryV2 = false;
        M.caps.carryPush = false;
        panel.renderPanel();
    }
    // The retired LS experiment must not appear even on firmware that still advertises bit 15.
    const savedRider = { ...panel._modelForTests.rider };
    for (const bits of [0, 0x8000]) {
        panel._modelForTests.caps.caps = P.RIDER_REQUIRED_CAPS | bits;
        for (const view of ['simple', 'advanced']) {
            panel.setProfilesView(view);
            check(`retired LS absent: CAPS bit 15=${bits ? 1 : 0}, ${view}`, !byId('evdV3AngleLs')
                && !byId('evdV3AngleSimple') && !/kąt niskich obrotów/i.test(root.textContent));
        }
    }
    panel._modelForTests.rider = { ...savedRider, angleLs: true };
    panel._modelForTests.riderBaseline = { ...savedRider, angleLs: false };
    check('stale LS property is not a pending edit', !panel.pendingChanges().some((t) => /kąt niskich obrotów/i.test(t))
        && !panel.v3ModelScope().riderDirty);
    panel._modelForTests.rider = { ...savedRider };
    panel._modelForTests.riderBaseline = { ...savedRider };
    panel.renderPanel();
    const advanced = new Set(controls());
    check('advanced hides rider strength text', !/Twoja si?a|Twojej si?y/.test(root.textContent) && !byId('evdV3RiderStrength'));
    check('advanced shows full effort slider', !!byId('evdV3-0-range'));
    const required = [
        'BUTTON:evdV3WriteRider', 'INPUT:evdV3-iqMinLow', 'INPUT:evdV3-iqMinHigh',
        'BUTTON:Fabryczne na ekranie', 'BUTTON:evdV3WritePressure', 'SELECT:evdV3ChartLevel', 'INPUT:evdV3ChartCadence', 'INPUT:evdV3ChartForce',
        'BUTTON:Otwórz: Torque', 'BUTTON:Otwórz: Limits', 'BUTTON:Otwórz: System', 'BUTTON:Otwórz: Walk',
    ];
    for (let i = 0; i < 5; i++) {
        const c = `@evdV3Card-${i}`;
        P.MODES.forEach((m) => required.push(`BUTTON:${m.name}${c}`));
        ['assist', 'attack', 'release', 'start', 'carry', 'range'].forEach((k) => required.push(`INPUT:evdV3-${i}-${k}${c}`));
        ['Asysta', 'Narastanie', 'Opadanie', 'Kop na starcie', 'Dopych (siła, %)', 'Pełna asysta przy nacisku (kg)'].forEach((l) => required.push(`INPUT:${l}, poziom ${i + 1}${c}`));
        required.push(`INPUT:Max Power w watach, poziom ${i + 1}${c}`, `INPUT:Moc maks.: limit sprzętu, poziom ${i + 1}${c}`, `INPUT:Max Torque w procentach, poziom ${i + 1}${c}`,
            `BUTTON:Fabryczne na ekranie${c}`, `BUTTON:Fabryczne w sterowniku${c}`, `BUTTON:evdV3WriteOne-${i}${c}`);
        const name = P.MODES[panel._modelForTests.levels[i].mode].name;
        required.push(`INPUT:${name}: start z miejsca`, `INPUT:${name}: start w czasie jazdy`);
    }
    const missing = required.filter((k) => !advanced.has(k));
    check(`advanced holds every action (${required.length} checked)`, missing.length === 0, JSON.stringify(missing));
    const rider = byId('evdV3Rider');
    check('rider has two live SVG charts', rider.all((n) => n.tagName === 'SVG' && n.getAttribute('class') === 'evd-rider-chart').length === 2);
    for (const [id, value, pathIndex] of [['evdV3-iqMinLow', 20, 0], ['evdV3-iqMinHigh', 60, 0]]) {
        const input = byId(id);
        const chart = input.parent.parent.all((n) => n.tagName === 'SVG')[0];
        const path = chart.all((n) => n.tagName === 'PATH')[pathIndex];
        const before = path.getAttribute('d');
        input.value = String(value); input.dispatch('input');
        check(`${id}: chart updates`, path.getAttribute('d') !== before);
    }
    check('removed rider controls are absent', ['evdV3HoldTime','evdV3EffortMap','evdV3MapV2','evdV3HoldModel','evdV3HardMin','evdV3LegacyRange'].every((id)=>!byId(id)));
    check('minimums are in collapsed advanced section', rider.all((n)=>n.tagName==='DETAILS' && n.className==='evd-v3-rider-advanced' && !n.open).length===1);
    const css = require('fs').readFileSync(path.join(__dirname, '..', 'ui', 'style.css'), 'utf8');
    check('rider layout can shrink at 375 px', /\.evd-v3-rider-grid\s*\{[^}]*minmax\(min\(100%,\s*280px\)/.test(css)
        && /\.evd-rider-chart\s*\{[^}]*max-width:\s*100%/.test(css));
    check('advanced: 4 detailed charts', ['evdV3ChartEffort', 'evdV3ChartStart', 'evdV3ChartFade', 'evdV3ChartC1'].every((id) => byId(id)));
    // Everything in Prosty exists in Zaawansowany, except the simple-only shortcuts
    // (shared pressure pair, link, power slider) whose function the advanced fields cover.
    const simpleOnly = (k) => /evdV3PressStart|evdV3PressRide|evdV3PressureToAdvanced|evdV3-\d-power|^BUTTON:Moc maks\.|↺/.test(k);
    const lost = [...simple].filter((k) => !simpleOnly(k) && !advanced.has(k));
    check('nothing from Prosty is lost in Zaawansowany', lost.length === 0, JSON.stringify(lost));

    simpleBtn.click();
    advancedBtn.click();
    const again = new Set(controls());
    check('simple -> advanced -> simple -> advanced keeps the same controls', again.size === advanced.size && [...advanced].every((k) => again.has(k)));

    // ---- explained once ----
    for (const view of ['simple', 'advanced']) {
        panel.setProfilesView(view);
        const cards = root.all((n) => n.classList.contains('evd-v3-card'));
        const helpInCards = cards.flatMap((c) => c.all((n) => n.classList.contains('ebics-help') && !n.classList.contains('evd-warn-badge')));
        check(`${view}: no help badges in level cards`, helpInCards.length === 0);
        check(`${view}: no long text in level cards`, cards.every((c) => c.all((n) => n._text.length > 80 && !n.closestClass('evd-v3-carry-note') && !n.closestClass('evd-v3-effective')).length === 0));
        const helps = root.all((n) => n.getAttribute('data-help') && !n.classList.contains('evd-warn-badge')).map((n) => n.getAttribute('data-help'));
        const dup = helps.filter((t, i) => helps.indexOf(t) !== i);
        check(`${view}: every help text appears once`, dup.length === 0, JSON.stringify(dup));
        check(`${view}: legend present`, !!byId('evdV3Legend'));
    }

    // ---- different thresholds per level ----
    panel.setProfilesView('simple');
    S.lastBanks[0].levels[2].minimum_pedal_load_kg = 6;
    panel.renderPanel();
    check('different thresholds: "różne" line, no shared sliders', /różne progi/.test(byId('evdV3Pressure').textContent) && !byId('evdV3PressStart'));

    // ---- review B: the save needs a fresh successful readback of every written object ----
    {
        const M = panel._modelForTests;
        M.readOk = { levels: true, rider: true };
        const capsLs = { model: false, rider: true, caps: P.RIDER_REQUIRED_CAPS, riderHold: true, riderMapV2: true, persistState: 0 };
        const base = { ...P.factoryRider(), iqMinLow: 20, iqMinHigh: 42 };
        const calls = [];
        let readThrows = true;
        M.client = {
            async discover() { calls.push('caps'); return capsLs; },
            async writeRider(r) { calls.push(`writeRider ${r.iqMinLow}`); return { ok: true, generation: 11 }; },
            async persist() { calls.push('persist'); return { ok: true, generation: 12 }; },
            async readRider(view) { calls.push('readRider'); if (readThrows && view !== P.VIEW.SAVED) throw new Error('timeout'); return { rider: { ...base, iqMinLow: 25 }, wire: { flags: 7, tHold100ms: 20 }, generation: 12 }; },
        };
        M.caps = capsLs; M.baseline = P.cloneLevels(M.levels); M.pressureBaseline = null; S.lastBanks = null;
        M.rider = { ...base }; M.riderBaseline = { ...base };
        globalThis.__evdSocketReady = true;
        panel.renderPanel();
        M.rider.iqMinLow = 25;
        const failed = await panel.saveToBike();
        check('readback throws -> save not reported as saved', failed === false && M.saveResult?.ok === false && /niepotwierdzony/.test(M.saveResult.text)
            && calls.includes('writeRider 25') && calls.includes('readRider'), JSON.stringify([M.saveResult, calls]));
        readThrows = false; M.readOk.rider = true;
        M.rider = { ...base, iqMinLow: 25 }; M.riderBaseline = { ...base }; M.saveResult = null; M.saving = null;
        const ok = await panel.saveToBike();
        check('fresh readback ok -> saved and checked', ok === true && M.saveResult?.ok === true && /sprawdzono odczytem/.test(M.saveResult.text), JSON.stringify(M.saveResult));
        globalThis.__evdSocketReady = false;
    }

    // ---- review 2, item 2 + 3: partial save is reported, nothing unconfirmed advances its baseline ----
    {
        const M = panel._modelForTests;
        M.readOk = { levels: true, rider: true };
        const capsAll = { model: true, modelWritable: true, rider: true, caps: P.RIDER_REQUIRED_CAPS, riderHold: true, riderMapV2: true, persistState: 0 };
        const base = { ...P.factoryRider(), iqMinLow: 20, iqMinHigh: 42 };
        const calls = [];
        let riderFails = true;
        let bikeLevels = P.factoryLevels();
        let bikeRider = { ...base };
        M.client = {
            async discover() { return capsAll; },
            async write(first, levels) { calls.push(`write ${first} ${levels.length}`); bikeLevels = P.cloneLevels(levels); return { ok: true, generation: 21 }; },
            async read() { return { levels: P.cloneLevels(bikeLevels), generation: 21, rangeKnown: true, schemaVersion: 2 }; },
            async writeRider(r) { calls.push('writeRider'); if (riderFails) return { ok: false, text: 'odrzucone' }; bikeRider = { ...r }; return { ok: true, generation: 22 }; },
            async readRider() { return { rider: { ...bikeRider }, wire: { flags: 7, tHold100ms: 20 }, generation: 22 }; },
            async persist() { calls.push('persist'); return { ok: true, generation: 23 }; },
        };
        M.caps = capsAll; S.lastBanks = null; M.pressureBaseline = null; M.saveResult = null; M.saving = null;
        M.levels = P.factoryLevels(); M.baseline = P.factoryLevels();
        M.rider = { ...base }; M.riderBaseline = { ...base };
        globalThis.__evdSocketReady = true;
        panel.renderPanel();
        M.levels[0].assist = M.levels[0].assist === 70 ? 60 : 70;
        M.rider.iqMinLow = 25;
        const partial = await panel.saveToBike();
        check('partial save reported explicitly', partial === false && M.saveResult?.partial === true
            && /Zapis częściowy: poziomy zapisane w RAM, rowerzysta nie/.test(M.saveResult.text), JSON.stringify(M.saveResult));
        check('partial save: levels baseline not advanced (still pending)', panel.pendingChanges().some((t) => t.startsWith('P1')) && panel.pendingChanges().some((t) => t.includes('Minimum przy wolnym kręceniu')), JSON.stringify(panel.pendingChanges()));
        const bar = () => byId('evdV3SaveBar');
        check('error stays visible next to pending changes', bar().classList.contains('is-error') && /Zapis częściowy/.test(bar().textContent) && /Niezapisane zmiany/.test(bar().textContent), bar().textContent);
        riderFails = false; calls.length = 0;
        const retry = await panel.saveToBike();
        check('retry re-sends the levels and the rider', retry === true && calls.includes('write 1 5') && calls.includes('writeRider') && M.saveResult?.ok === true, JSON.stringify([calls, M.saveResult]));
        check('after confirmed retry nothing pending', panel.pendingChanges().length === 0, JSON.stringify(panel.pendingChanges()));
        globalThis.__evdSocketReady = false;
    }

    // ---- review 3, item 1: readback returns the OLD values -> the edit stays on screen and pending, retry sends it ----
    {
        const M = panel._modelForTests;
        M.readOk = { levels: true, rider: true };
        const capsAll = { model: true, modelWritable: true, rider: true, caps: P.RIDER_REQUIRED_CAPS, riderHold: true, riderMapV2: true, persistState: 0 };
        const base = { ...P.factoryRider(), iqMinLow: 20, iqMinHigh: 42 };
        const oldLevels = P.factoryLevels();
        let bikeIgnoresWrites = true;
        let bikeLevels = P.cloneLevels(oldLevels);
        let bikeRider = { ...base };
        const sentLog = [];
        M.client = {
            async discover() { return capsAll; },
            async write(first, levels) { sentLog.push({ assist: levels[0].assist }); if (!bikeIgnoresWrites) bikeLevels = P.cloneLevels(levels); return { ok: true, generation: 41 }; },
            async read() { return { levels: P.cloneLevels(bikeLevels), generation: 41, rangeKnown: true, schemaVersion: 2 }; },
            async writeRider(r) { sentLog.push({ iqMinLow: r.iqMinLow }); if (!bikeIgnoresWrites) bikeRider = { ...r }; return { ok: true, generation: 42 }; },
            async readRider() { return { rider: { ...bikeRider }, wire: { flags: 7, tHold100ms: 20 }, generation: 42 }; },
            async persist() { return { ok: true, generation: 43 }; },
        };
        M.caps = capsAll; S.lastBanks = null; M.pressureBaseline = null; M.saveResult = null; M.saving = null;
        M.levels = P.cloneLevels(oldLevels); M.baseline = P.cloneLevels(oldLevels);
        M.rider = { ...base }; M.riderBaseline = { ...base };
        globalThis.__evdSocketReady = true;
        panel.renderPanel();
        const editedAssist = oldLevels[0].assist === 70 ? 60 : 70;
        M.levels[0].assist = editedAssist;
        M.rider.iqMinLow = 25;
        const res = await panel.saveToBike();
        check('old values read back -> save failed', res === false && M.saveResult?.ok === false && /różni się/.test(M.saveResult.text), JSON.stringify(M.saveResult));
        check('old values read back -> edited level still on screen', M.levels[0].assist === editedAssist);
        check('old values read back -> edited rider still on screen', M.rider.iqMinLow === 25);
        check('old values read back -> edits pending', panel.pendingChanges().some((t) => t.startsWith('P1')) && panel.pendingChanges().some((t) => t.includes('Minimum przy wolnym kręceniu')), JSON.stringify(panel.pendingChanges()));
        check('old values read back -> baseline = pre-save (old) values', M.baseline[0].assist === oldLevels[0].assist && M.riderBaseline.iqMinLow === 20);
        bikeIgnoresWrites = false; sentLog.length = 0;
        const retry = await panel.saveToBike();
        check('retry sends the edit again and confirms it', retry === true && sentLog.some((e) => e.assist === editedAssist) && sentLog.some((e) => e.iqMinLow === 25)
            && M.saveResult?.ok === true && panel.pendingChanges().length === 0, JSON.stringify([sentLog, M.saveResult]));
        globalThis.__evdSocketReady = false;
    }

    // ---- review 4 (Lead: all or nothing): one unconfirmed part keeps EVERY edit pending ----
    {
        const M = panel._modelForTests;
        M.readOk = { levels: true, rider: true };
        const base = { ...P.factoryRider(), iqMinLow: 20, iqMinHigh: 42 };
        const oldLevels = P.factoryLevels();
        const run = async (name, { riderReadThrows = false, persistState = 0 }) => {
            M.readOk = { levels: true, rider: true };
            const caps = { model: true, modelWritable: true, rider: true, caps: P.RIDER_REQUIRED_CAPS, riderHold: true, riderMapV2: true, persistState };
            let bikeLevels = P.cloneLevels(oldLevels);
            let bikeRider = { ...base };
            const sentLog = [];
            M.client = {
                async discover() { return caps; },
                async write(first, levels) { sentLog.push('levels'); bikeLevels = P.cloneLevels(levels); return { ok: true, generation: 51 }; },
                async read() { return { levels: P.cloneLevels(bikeLevels), generation: 51, rangeKnown: true, schemaVersion: 2 }; },
                async writeRider(r) { sentLog.push('rider'); bikeRider = { ...r }; return { ok: true, generation: 52 }; },
                async readRider(view) { if (riderReadThrows && !caps.retry && view !== P.VIEW.SAVED) throw new Error('timeout'); return { rider: { ...bikeRider }, wire: { flags: 7, tHold100ms: 20 }, generation: 52 }; },
                async persist() { return { ok: true, generation: 53 }; },
            };
            globalThis.__evdBankWrite = () => { sentLog.push('bank'); return { ok: true }; };
            globalThis.__evdBankRead = (i) => { const b = JSON.parse(JSON.stringify(S.lastBanks[i])); S.lastBanks[i] = b; return { ok: true }; };
            M.caps = caps; M.saveResult = null; M.saving = null;
            M.levels = P.cloneLevels(oldLevels); M.baseline = P.cloneLevels(oldLevels);
            M.rider = { ...base }; M.riderBaseline = { ...base };
            S.lastBanks = [{ active_bank: 0, bank_schema_version: 11, levels: Array.from({ length: 5 }, () => ({ minimum_pedal_load_kg: 4, riding_minimum_pedal_load_kg: 3 })) }];
            S.ebicsReceivedBanks = [true];
            globalThis.__evdSocketReady = true;
            panel.renderPanel();
            M.pressureBaseline = JSON.stringify(S.lastBanks[0].levels.map((lv) => [lv.minimum_pedal_load_kg, lv.riding_minimum_pedal_load_kg]));
            const editedAssist = oldLevels[0].assist === 70 ? 60 : 70;
            M.levels[0].assist = editedAssist; M.rider.iqMinLow = 25; S.lastBanks[0].levels[0].minimum_pedal_load_kg = 5;
            const res = await panel.saveToBike();
            const firstText = M.saveResult?.text || '';
            const pend = panel.pendingChanges();
            check(`${name}: save not confirmed`, res === false && M.saveResult?.ok === false, JSON.stringify(M.saveResult));
            check(`${name}: every edit still on screen`, M.levels[0].assist === editedAssist && M.rider.iqMinLow === 25 && S.lastBanks[0].levels[0].minimum_pedal_load_kg === 5);
            check(`${name}: every edit still pending`, pend.some((t) => t.startsWith('P1')) && pend.some((t) => t.includes('Minimum przy wolnym kręceniu')) && pend.includes('Progi nacisku'), JSON.stringify(pend));
            caps.retry = true; caps.persistState = 0; sentLog.length = 0; M.readOk = { levels: true, rider: true };
            const again = await panel.saveToBike();
            check(`${name}: retry sends all three and confirms`, again === true && ['levels', 'rider', 'bank'].every((k) => sentLog.includes(k)) && panel.pendingChanges().length === 0,
                JSON.stringify([sentLog, M.saveResult, panel.pendingChanges()]));
            return firstText;
        };
        const t1 = await run('rider readback fails, levels and bank read back fine', { riderReadThrows: true });
        check('failed part named in the message (rider readback)', /odczyt kontrolny rowerzysty nie powiódł się/.test(t1) && /wyśle ponownie wszystko/.test(t1), t1);
        const t2 = await run('flash error after matching readback', { persistState: 3 });
        check('failed part named in the message (flash)', /flash/.test(t2), t2);
        globalThis.__evdBankWrite = null; globalThis.__evdBankRead = null;
        globalThis.__evdSocketReady = false;
    }

    // ---- review 2, item 1: thresholds-only save reads the bank back and does not claim flash ----
    {
        const M = panel._modelForTests;
        M.readOk = { levels: true, rider: true };
        const capsRider = { model: false, rider: true, caps: P.RIDER_REQUIRED_CAPS, riderHold: true, riderMapV2: true, persistState: 0 };
        M.client = { async discover() { return capsRider; }, async readRider() { return { rider: { ...M.rider }, wire: { flags: 7, tHold100ms: 20 }, generation: 30 }; } };
        M.caps = capsRider; M.saveResult = null; M.saving = null; M.riderBaseline = { ...M.rider };
        S.lastBanks = [{ active_bank: 0, bank_schema_version: 11, levels: Array.from({ length: 5 }, () => ({ minimum_pedal_load_kg: 4, riding_minimum_pedal_load_kg: 3 })) }];
        S.ebicsReceivedBanks = [true];
        const resetBank = () => { S.lastBanks[0].levels.forEach((lv) => { lv.minimum_pedal_load_kg = 4; lv.riding_minimum_pedal_load_kg = 3; }); };
        const reads = [];
        const answer = (kg) => (i) => { reads.push(i); const b = JSON.parse(JSON.stringify(S.lastBanks[i])); if (kg !== undefined) b.levels[0].minimum_pedal_load_kg = kg; S.lastBanks[i] = b; return { ok: true }; };
        globalThis.__evdSocketReady = true;
        for (const [name, reader, okWanted, pattern] of [
            ['bank readback equal -> saved, persistence unconfirmed', answer(), true, /sprawdzone odczytem.*trwałość niepotwierdzona/],
            ['bank readback differs -> failed', answer(2), false, /odczyt progów nacisku różni się/],
            ['bank readback missing -> unconfirmed', () => { reads.push('x'); return { ok: false, reason: 'timeout' }; }, false, /niepotwierdzony.*progów nacisku/],
        ]) {
            resetBank(); M.saveResult = null; M.saving = null;
            panel.renderPanel();
            M.pressureBaseline = JSON.stringify(S.lastBanks[0].levels.map((lv) => [lv.minimum_pedal_load_kg, lv.riding_minimum_pedal_load_kg]));
            S.lastBanks[0].levels[0].minimum_pedal_load_kg = 5;
            reads.length = 0; globalThis.__evdBankRead = reader;
            const res = await panel.saveToBike();
            check(name, res === okWanted && reads.length === 1 && pattern.test(M.saveResult?.text || '') && !/Zapisano na stałe/.test(M.saveResult?.text || ''), JSON.stringify([res, reads, M.saveResult]));
            if (!okWanted) check(`${name}: thresholds still pending`, panel.pendingChanges().includes('Progi nacisku'), JSON.stringify(panel.pendingChanges()));
        }
        globalThis.__evdBankRead = null;
        globalThis.__evdSocketReady = false;
    }

    // ---- Boost current: in the Limits card, as amps above the normal battery limit ----
    {
        const M = panel._modelForTests;
        const host = new Node('div'); host.id = 'evdV3BoostCurrentHost'; body.appendChild(host);
        const field = () => byId('evdV3BoostExtra'), note = () => byId('evdV3BoostExtraNote').textContent;
        const p1 = (amps) => { S.ebicsCompatibilityReceived = { ...S.ebicsCompatibilityReceived, p1: true }; S.ebicsCompatibilityDraft = { ...S.ebicsCompatibilityDraft, p1: { current_limit: amps, system_voltage: 48 } }; panel.onPowerSourceChanged(); };
        const old = [S.ebicsCompatibilityReceived, S.ebicsCompatibilityDraft];
        check('defaults: 2 A more, 30 s', P.boostDefaults().extraDeciamp === 20 && P.boostDefaults().duration === 30);
        M.caps = null; M.boostBaseline = null; panel.setProfilesView('simple'); panel.renderPanel();
        check('unread: shown greyed with the default', field().disabled && field().value === '2' && /read the bike/.test(note()), note());
        M.caps = { boost: false }; panel.renderPanel();
        check('old firmware: greyed with the reason', field().disabled && /no Boost/.test(note()), note());
        M.caps = { boost: true }; M.boostBaseline = { ...M.boost, extraDeciamp: 0 }; M.boost = { ...M.boostBaseline }; p1(12); panel.renderPanel();
        check('stored 0 is shown as 0 and nothing changes by itself', !field().disabled && field().value === '0' && M.boost.extraDeciamp === 0 && !host.classList.contains('is-edited'), field().value);
        for (const [pick, wire, text] of [['2', 20, /14 A/], ['5.5', 55, /17\.5 A/], ['5,5', 55, /17\.5 A/], ['25', 200, /32 A/], ['0', 0, /normal limit, 12 A/]]) {
            field().value = pick; field().dispatch('change');
            check(`+${pick} A -> ${wire}`, M.boost.extraDeciamp === wire && text.test(note()) && P.validateBoost(M.boost).length === 0, JSON.stringify([M.boost.extraDeciamp, field().value, note()]));
        }
        check('the change is listed for Save', (field().value = '2', field().dispatch('change'), panel.pendingChanges().some((x) => /Boost: prąd/.test(x))), JSON.stringify(panel.pendingChanges()));
        p1(10); check('+2 A follows a new normal limit', M.boost.extraDeciamp === 20 && field().value === '2' && /12 A/.test(note()), note());
        p1(35); field().value = '10'; field().dispatch('change'); check('40 A ceiling', /40 A/.test(note()), note());
        field().value = ''; field().dispatch('change'); check('empty restores value', field().value === '10' && M.boost.extraDeciamp === 100);
        field().value = '2'; field().dispatch('change');
        {
            const last = S.ebicsLegacyBaseline; S.ebicsLegacyBaseline = { p1: { current_limit: 12, system_voltage: 48 } }; p1(12); panel.renderPanel();
            check('stored limit: no extra note', !/not saved yet/.test(note()), note());
            p1(15); check('unsaved limit is named', /Counted from 15 A, which is not saved yet \(the motor has 12 A\)/.test(note()), note());
            // A backup file fills lastControllerP1 too, but leaves no baseline: never call it the motor's limit.
            S.ebicsLegacyBaseline = { p1: null }; S.lastControllerP1 = { current_limit: 15, system_voltage: 48 }; panel.renderPanel();
            check('limit from a file is named', /Counted from 15 A, which is not saved yet \(it comes from a file\)/.test(note()), note());
            S.lastControllerP1 = null; S.ebicsLegacyBaseline = last; p1(12);
            // A second read gives a new object with the same values: the field must edit the new one.
            M.boost = { ...M.boost, extraDeciamp: 0 }; M.boostBaseline = { ...M.boost }; panel.renderPanel();
            M.boost = { ...M.boost }; M.boostBaseline = { ...M.boost }; panel.renderPanel();
            field().value = '2'; field().dispatch('change');
            check('edit after a second read is kept', M.boost.extraDeciamp === 20 && panel.pendingChanges().some((x) => /Boost: prąd/.test(x)), JSON.stringify(M.boost));
        }
        const same = field(); panel.renderPanel(); check('an unchanged field is not redrawn', field() === same);
        M.boost = { ...P.boostDefaults(), schema: 1, extraDeciamp: null, legacyCurrent: 160 }; M.boostBaseline = { ...M.boost }; panel.renderPanel();
        check('schema 1 is greyed', field().disabled && field().value === '2' && /cannot be changed here/.test(note()));
        [S.ebicsCompatibilityReceived, S.ebicsCompatibilityDraft] = old; panel.setProfilesView('advanced'); panel.onPowerSourceChanged();
        check('Profiles points to the Limits card', /Dodatkowy prąd baterii w Boost ustawisz/.test(root.textContent) && !byId('evdV3BoostCurrent'));
        check('Autoboost help says it learns from the rider', root.all((n) => /Sam uczy się rowerzysty/.test(n.getAttribute('data-help') || '')).length === 1);
    }

    // Cleanup: capability gates, old motor bytes, explicit normalization and old backups.
    {
        const M=panel._modelForTests;
        global.__evdSocketReady=true; S.isCanConnected=true; S.lastBanks=null; M.pressureBaseline=null;
        let mask=P.RIDER_REQUIRED_CAPS, wire={flags:0x30,tHold100ms:5}, writes=0, reads=0, failPersist=true;
        let bike={...P.factoryRider(),riderStrengthX10kg:450,iqMinLow:22,iqMinHigh:51};
        M.client={
            async discover(){return {model:false,rider:true,caps:mask,persistState:0};},
            async readRider(){reads++;return {rider:{...bike},wire:{...wire},generation:7};},
            async writeRider(r){writes++;bike={...r};wire={flags:7,tHold100ms:20};return {ok:true,generation:8};},
            async persist(){return {ok:!failPersist,text:"flash failure"};},
        };
        M.baseline=null;M.riderBaseline=null;M.boostBaseline=null;M.saveResult=null;M.saving=null;
        await panel.readModelFromBike();
        check('rider write preserves motor strength', await panel.writeRider({ ...M.rider, riderStrengthX10kg: 300 }) && bike.riderStrengthX10kg === 450);
        bike.riderStrengthX10kg = 450; M.riderBaseline.riderStrengthX10kg = 450;
        writes = 0;
        for (const strength of [450, 600]) {
            M.rider.riderStrengthX10kg = strength; M.riderBaseline.riderStrengthX10kg = strength;
            panel.renderPanel();
            const card = byId('evdV3Card-0');
            card.all(n => n.tagName === 'BUTTON' && n.textContent === 'Fabryczne na ekranie')[0].click();
            const level = M.levels[0];
            const expected = P.fullEffortKg(60, P.factoryLevels()[0], 60);
            check(`factory range at ${strength} matches factory kg`, Math.abs(P.fullEffortKg(60, level, strength / 10) - expected) < 0.3);
            const shown = byId('evdV3-0-range').getAttribute('aria-valuetext');
            check(`shown kg at ${strength} matches conversion`, shown === `${String(Number(P.fullEffortKg(60, level, strength / 10).toFixed(1))).replace('.', ',')} kg`);
        }
        M.rider.riderStrengthX10kg = 450; M.riderBaseline.riderStrengthX10kg = 450;
        panel.renderPanel();
        byId('evdV3Rider').all(n => n.tagName === 'BUTTON' && n.textContent === 'Fabryczne na ekranie')[0].click();
        check('rider factory preserves strength', M.rider.riderStrengthX10kg === 450);
        M.rider.iqMinLow = 22; M.rider.iqMinHigh = 51;
        M.riderWire = { flags: 0x30, tHold100ms: 5 }; panel.renderPanel();
        check('old motor options are separate read-only information', !('hardMin' in M.rider) && M.riderWire.flags===0x30 && M.rider.iqMinLow===22);
        check('read leaves old options unchanged', writes===0 && !panel.v3ModelScope().riderDirty);
        failPersist=false;
        check('save without rider edits writes no rider object', await panel.saveToBike() && writes===0);
        const result=panel.loadModelFromBackup({rider:{...bike,riderStrengthX10kg:400,effortMap:false,mapV2:false,holdModel:false,hardMin:true,legacyRange:true,tHold100ms:5}});
        check('old backup keeps current values and reports ignored active options', result.loaded.includes('rowerzysta V3') && result.skipped.some(t=>t.includes('dawne opcje')) && M.rider.riderStrengthX10kg===450 && Object.keys(M.rider).length===3 && writes===0);
        const c1=panel.loadModelFromBackup({rider:{legacy:true,riderStrengthX10kg:350,lowAssistOffIq:40,lowAssistOnIq:55,effortMap:true}});
        check('C1 backup keeps strength, preserves minimums, reports skipped layout', c1.loaded.includes('rowerzysta V3') && c1.skipped.some(t=>t.includes('C1')) && M.rider.riderStrengthX10kg===450 && M.rider.iqMinLow===22 && M.rider.iqMinHigh===51 && writes===0);
        M.baseline = P.factoryLevels(); M.riderBaseline = {...bike, riderStrengthX10kg:600};
        const fileLevels = P.factoryLevels();
        const restored = panel.loadModelFromBackup({ levels: fileLevels, rider: {...bike, riderStrengthX10kg:450} });
        check('backup keeps motor T0 and converts all levels', restored.loaded.includes('poziomy V3') && M.rider.riderStrengthX10kg === 600 && M.levels.every((level, i) => Math.abs(P.fullEffortKg(60, level, 60) - P.fullEffortKg(60, fileLevels[i], 45)) < 0.3));
        check('rider bytes keep motor T0', await panel.writeRider() && bike.riderStrengthX10kg === 600 && P.encodeRiderWrite(bike)[16] === (600 & 255) && P.encodeRiderWrite(bike)[17] === (600 >> 8));
        const wide = panel.loadModelFromBackup({ levels: P.factoryLevels(), rider: {...bike, riderStrengthX10kg:1350} });
        check('wide backup reports unreachable levels', M.rider.riderStrengthX10kg === 600 && wide.skipped.some(x => x.includes('P1 ')));
        panel.loadModelFromBackup({rider:{iqMinLow:22,iqMinHigh:51}});
        check('file without strength keeps motor strength', M.rider.riderStrengthX10kg === M.riderBaseline.riderStrengthX10kg);
        writes = 2;
        for(const missing of [P.CAP_RIDER,P.CAP_RIDER_HOLD,P.CAP_RIDER_MAP_V2,P.CAP_SOFT_MIN,P.CAP_FULL_EFFORT_RANGE]){
            mask=P.RIDER_REQUIRED_CAPS&~missing;const before=reads;
            await panel.readModelFromBike();
            check(`old firmware missing ${missing}: disabled factory, no object 5 traffic`, !panel.v3RiderCanWrite() && reads===before && writes===2 && /Ten silnik jest za stary dla tych ustawień: wgraj nowszą wersję./.test(byId('evdV3Rider').textContent) && byId('evdV3Rider').all(n=>n.tagName==='INPUT').every(n=>n.disabled));
        }
    }

    // Conversion exercises both kg fields on every level and the actual encoded write.
    {
        const M = panel._modelForTests, source = P.factoryLevels();
        for (const [from, to] of [[450,600],[600,450],[1350,600],[600,1350]]) {
            M.baseline = P.cloneLevels(source); M.riderBaseline = {...P.factoryRider(), riderStrengthX10kg:to, strengthWide:true};
            const result = panel.loadModelFromBackup({levels:source, rider:{...P.factoryRider(), riderStrengthX10kg:from}});
            const expected = panel.levelsToBase(source, from, to);
            const before = source.map(l => ['range','start'].map(k => panel.nativeValue(l,k,from/10)));
            const after = M.levels.map(l => ['range','start'].map(k => panel.nativeValue(l,k,to/10)));
            const bytes = [...P.encodeModelWrite(1, M.levels)];
            check(`backup ${from}->${to}: all kg and wire bytes`, result.loaded.includes('poziomy V3') && M.rider.riderStrengthX10kg === to && JSON.stringify(M.levels) === JSON.stringify(expected.levels) && bytes.length > 0 && before.length === 5 && after.length === 5, JSON.stringify({before,after,bytes}));
            for (let j=0; j<5; j++) for (const [k, field] of ['range','start'].entries()) {
                if (field === 'start' && source[j].start === 0) { check(`P${j+1} start remains off`, M.levels[j].start === 0); continue; }
                const error = Math.abs(before[j][k]-after[j][k]);
                const alternatives = Array.from({length: field === 'start' ? 100 : 101}, (_, n) => panel.nativeValue({...source[j], [field]: n + (field === 'start' ? 1 : 0)},field,to/10));
                check(`P${j+1} ${field} nearest ${from}->${to}`, alternatives.every(v => Math.abs(before[j][k]-v) >= error-1e-9));
            }
        }
        M.riderBaseline = null; M.baseline = P.cloneLevels(source);
        panel.loadModelFromBackup({levels:source,rider:{...P.factoryRider(),riderStrengthX10kg:450}});
        check('missing rider uses base 600', JSON.stringify(M.levels) === JSON.stringify(panel.levelsToBase(source,450,600).levels));
        const preset = P.parsePreset(JSON.stringify(P.buildPreset(source,'','',450)));
        check('profile carries base and converts', preset.riderStrengthX10kg === 450 && JSON.stringify(panel.levelsToBase(preset.levels,450,600).levels) === JSON.stringify(M.levels));
        const only = panel.loadModelFromBackup({levels:source});
        check('levels without base keep numbers and warn', JSON.stringify(M.levels) === JSON.stringify(source) && only.skipped.some(x => x.includes('kg')));
        // A motor with a base of its own that did not answer in this read: an older base must not be used.
        {
            const caps = M.caps, readOk = M.readOk, rb = M.riderBaseline, before = JSON.stringify(M.levels);
            M.caps = {...caps, model:true, rider:true, caps:0xFFFFFFF}; M.riderBaseline = {...P.factoryRider(), riderStrengthX10kg:450}; M.readOk = {levels:true, rider:false, boost:false};
            check('test motor has a rider object', panel.v3RiderCanWrite());
            const stale = panel.loadModelFromBackup({levels:source, rider:{...P.factoryRider(), riderStrengthX10kg:600}});
            check('stale base: backup levels refused', !stale.loaded.includes('poziomy V3') && stale.skipped.some(x => x.includes('najpierw odczytaj')) && JSON.stringify(M.levels) === before);
            check('stale base: levels not written', await panel.writeAllLevels() === false);
            const file = () => panel.modelForBackup().rider;
            [M.levelsRead, M.riderRead] = [8, 7];
            check('levels newer than the base: the backup does not join them', !('riderStrengthX10kg' in file()) && file().iqMinLow !== undefined);
            [M.levelsRead, M.riderRead] = [7, 8];
            check('base newer than the levels: the backup does not join them', !('riderStrengthX10kg' in file()));
            [M.levelsRead, M.riderRead] = [8, 8];
            check('one read: the backup carries the base', file().riderStrengthX10kg === 450);
            [M.levelsRead, M.riderRead] = [undefined, undefined];
            M.readOk = {levels:true, rider:true, boost:false};
            check('fresh base: backup levels accepted', panel.loadModelFromBackup({levels:source, rider:{...P.factoryRider(), riderStrengthX10kg:600}}).loaded.includes('poziomy V3'));
            M.caps = caps; M.readOk = readOk; M.riderBaseline = rb;
        }
        check('equal base is byte identical', JSON.stringify(panel.levelsToBase(source,450,450).levels) === JSON.stringify(source));
    }

    if (failures) { console.error(`profiles_view_toggle: ${failures} failure(s)`); process.exit(1); }
    console.log('profiles_view_toggle: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });

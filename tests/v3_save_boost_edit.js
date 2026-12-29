// Boost edited while a save writes it (field audit F3): the fields are locked, an edit that still
// gets through stays on screen as unsaved. And the "20 s" waits for the controller's flash are
// 20 real seconds, whatever the reads take (F5).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const mod = require('node:module');

// ---- minimal DOM (as in profiles_view_toggle.js) -------------------------------------------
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
global.document = { body, createElement: (tag) => new Node(tag), createElementNS: (_ns, tag) => new Node(tag),
    getElementById: byId, querySelector: () => null, querySelectorAll: () => [] };
global.window = { addEventListener() {}, dispatchEvent() {}, devicePixelRatio: 1 };
global.Option = class extends Node { constructor(text, value) { super('option'); this._text = text; this.value = value; } };
global.localStorage = { getItem: () => null, setItem() {} };

const logs = [];
const listeners = [];
const socket = { readyState: 1, addEventListener(type, fn) { if (type === 'message') listeners.push(fn); }, send() {} };
global.__boost = { state: { isCanConnected: true }, socket, logs };
const server = (data) => listeners.forEach((fn) => fn({ data }));
const unplug = () => { global.__boost.state.isCanConnected = false; server('CAN_DEVICE_STATUS:DISCONNECTED'); };
const replug = () => { global.__boost.state.isCanConnected = true; server('CAN_DEVICE_STATUS:CONNECTED'); };
const stub = (text) => `data:text/javascript,${encodeURIComponent(text)}`;
const STUBS = {
    '../shared.js': `export const socket = globalThis.__boost.socket, state = globalThis.__boost.state;
        export const addLog = (...v) => globalThis.__boost.logs.push(v); export const syncAllDeviceInfo = () => {};
        export function helpBadge() { return document.createElement('button'); }`,
    './common.js': `export const el = (id) => document.getElementById(id), socketReady = () => true, markReadNeeded = () => {};
        export const writeBankAndWait = async () => ({ ok: true }), writeTuningAndWait = async () => ({ ok: true });
        export const saveToFlashAndWait = async () => { globalThis.__boost.flash?.(); return { ok: true }; }, readBankAndWait = async () => ({ ok: true });`,
    './legacy-params.js': 'export const syncAllCompatibilityData = async () => {}, writeLegacyBlocks = async () => ({ ok: true, written: [], uncertain: [] }), pendingLegacyChanges = () => [], restoreLegacyDraft = () => {}, LONG_WRITE_GAP_MS = 0;',
    './dynamics.js': 'export const restoreTuningFromRead = () => {};',
    './limits.js': 'export const writeSocFullThreshold = () => null, pendingSocFullVolts = () => null;',
};
mod.registerHooks({
    resolve(specifier, context, next) {
        if (STUBS[specifier] && context.parentURL?.includes('/evistdrive/')) return { url: stub(STUBS[specifier]), shortCircuit: true };
        return next(specifier, context);
    },
    load(url, context, next) {
        const result = next(url, context);
        if (url.endsWith('/v3-model-panel.js')) return { ...result, source: fs.readFileSync(new URL(url), 'utf8').replace('P.createModelClient(P.createSocketTransport(socket))', 'globalThis.__boost.client') + '\nexport { model as testModel };' };
        if (url.endsWith('/global-actions.js')) return { ...result, source: fs.readFileSync(new URL(url), 'utf8') + '\nexport { performSave, unsavedInRam };' };
        return result;
    },
});

(async () => {
    const dir = path.join(__dirname, '..', 'ui', 'js', 'evistdrive');
    const load = (name) => import(pathToFileURL(path.join(dir, name)).href);
    const P = await load('v3-model-protocol.js');
    const root = new Node('div'); root.id = 'evdV3Panel'; body.appendChild(root);
    const host = new Node('div'); host.id = 'evdV3BoostCurrentHost'; body.appendChild(host);
    const panel = await load('v3-model-panel.js');
    const actions = await load('global-actions.js');
    const m = panel.testModel;

    let bikeRider, wire;
    let stored, saved, levels = P.factoryLevels(), hooks = {}, caps;
    const hook = async (name) => { const fn = hooks[name]; if (fn) await fn(); };
    const client = () => ({
        discover: async () => { await hook('discover'); return caps; },
        read: async () => ({ levels: P.cloneLevels(levels), generation: 1, rangeKnown: true }),
        readRider: async () => ({ rider: { ...bikeRider }, wire: { ...wire }, generation: 1 }),
        readBoost: async () => { await hook('readBoost'); return { ...stored, saved }; },
        write: async (first, data) => { await hook('write'); levels.splice(first - 1, data.length, ...P.cloneLevels(data)); return { ok: true, generation: 1 }; },
        writeRider: async (value) => { await hook('writeRider'); bikeRider = { ...value }; wire = { flags: 7, tHold100ms: 20 }; return { ok: true, generation: 1 }; },
        writeBoost: async (value) => { stored = { ...value }; await hook('writeBoost'); return { ok: true, saved }; },
        persist: async () => { await hook('persist'); return { ok: !hooks.refusePersist, text: 'odmowa' }; },
    });
    const reset = async () => {
        stored = P.boostDefaults(); saved = true; levels = P.factoryLevels(); bikeRider = P.factoryRider(); wire = { flags: 7, tHold100ms: 20 }; hooks = {};
        replug(); panel.setProfilesView('advanced');
        caps = { model: true, modelWritable: true, rider: true, caps: P.RIDER_REQUIRED_CAPS, persistState: 0, carryV2: true, boost: true };
        global.__boost.client = m.client = client();
        await panel.readModelFromBike();
        m.saveResult = null; logs.length = 0;
    };
    const strength = () => byId('evdV3BoostStrength');
    const fields = () => ['evdV3BoostStrength', 'evdV3BoostEnabled', 'evdV3BoostDuration', 'evdV3BoostModes', 'evdV3BoostFactory'].map(byId);
    // The second line of defence: an input event that arrives although the field is locked.
    const move = (value) => { const input = strength(); input.value = String(value); input.dispatch('input'); };
    const unsavedBoost = () => panel.pendingChanges().some((x) => x.startsWith('Boost'));

    // Captions in the advanced view are real numbers.
    await reset();
    assert.match(root.textContent, /do 100 % ok\. \d+,\d s/);
    assert.ok(!/NaN|undefined|Infinity/.test(root.textContent), 'no broken number on the page');

    // Old rider options in the motor: one save turns them off; a failed save keeps that pending,
    // also when the rider was edited meanwhile and the edit is then undone.
    const oldOptions = () => panel.pendingChanges().some((x) => x.includes('dawnych opcji'));
    await reset(); wire = { flags: 0x30, tHold100ms: 5 }; await panel.readModelFromBike();
    assert.ok(oldOptions());
    assert.equal(await panel.saveToBike(), true);
    assert.ok(!oldOptions() && panel.pendingChanges().length === 0);
    await reset(); wire = { flags: 0x30, tHold100ms: 5 }; await panel.readModelFromBike();
    const lowBefore = m.rider.iqMinLow;
    hooks.refusePersist = true;
    hooks.persist = () => { m.rider.iqMinLow = lowBefore + 1; m.revision.rider++; };
    assert.equal(await panel.saveToBike(), false);
    assert.equal(m.rider.iqMinLow, lowBefore + 1, 'the later edit stays on screen');
    m.rider.iqMinLow = lowBefore;
    assert.ok(oldOptions(), 'an unconfirmed switch-off stays pending');

    // One unanswered CAPS read is not a motor that is too old: the rider edit and its baseline stay.
    const edit = (value) => { m.rider.riderStrengthX10kg = value; m.revision.rider++; };
    const lostCaps = (nth) => { const good = { ...caps }; let n = 0; hooks.discover = () => { caps = ++n === nth ? null : { ...good }; }; return () => { caps = good; hooks = {}; return n; }; };
    await reset(); edit(350);
    const shown = () => byId('evdV3RiderStrength');
    const kg = (value) => Math.round(P.ctrlKgToKg(value / 10) * 2) / 2;
    let restoreCaps = lostCaps(1); await panel.readModelFromBike(); restoreCaps(); panel.renderPanel();
    assert.ok(Number(shown().value) === kg(350) && shown().disabled, 'the locked slider still shows the edit');
    assert.equal(m.rider.riderStrengthX10kg, 350, 'the unsaved edit survives');
    assert.ok(m.riderBaseline && panel.pendingChanges().length > 0, 'and is still pending');
    let polls = 0, resaved = 0;
    for (let nth = 1; nth <= 4; nth++) {
        await reset(); edit(350);
        restoreCaps = lostCaps(nth); await panel.saveToBike(); polls = Math.max(polls, restoreCaps());
        assert.equal(m.rider.riderStrengthX10kg, 350, `the screen keeps the saved value, lost reply ${nth}`);
        assert.ok(m.riderBaseline && panel.modelForBackup().rider, `the rider stays readable, lost reply ${nth}`);
        await reset(); edit(350);
        restoreCaps = lostCaps(nth); hooks.persist = () => edit(400);
        await panel.saveToBike(); restoreCaps();
        assert.equal(m.rider.riderStrengthX10kg, 400, `an edit made during the save stays, lost reply ${nth}`);
        // After an unread rider the next save is refused until a new read; it never sends other values.
        if (await panel.saveToBike()) { resaved++; assert.equal(bikeRider.riderStrengthX10kg, 400, `the next save writes it, lost reply ${nth}`); }
        else assert.ok(m.rider.riderStrengthX10kg === 400 && bikeRider.riderStrengthX10kg === 350 && panel.pendingChanges().length > 0, `refused, the edit is still pending, lost reply ${nth}`);
    }
    assert.ok(resaved >= 2, 'the next save normally works');
    assert.ok(polls >= 2, 'the lost replies really hit the save');
    // An answer without the rider bits does mean too old: preview values, nothing pending.
    await reset(); edit(350); caps = { ...caps, caps: 0 }; await panel.readModelFromBike();
    assert.ok(m.riderBaseline === null && m.rider.riderStrengthX10kg === P.factoryRider().riderStrengthX10kg);
    panel.renderPanel();
    assert.equal(Number(shown().value), kg(P.factoryRider().riderStrengthX10kg), 'a motor that is too old gets the factory preview');

    // ---- panel save -----------------------------------------------------------------------
    await reset(); move(25);
    let locked;
    hooks.writeBoost = () => { locked = fields().map((x) => !!x && x.disabled); };
    assert.equal(await panel.saveToBike(), true);
    assert.deepEqual(locked, [true, true, true, true, true], 'Boost fields visible and disabled while written');
    assert.ok(fields().every((x) => !x.disabled), 'and enabled again');

    await reset(); move(25);
    hooks.writeBoost = () => move(30);
    let ok = await panel.saveToBike();
    assert.equal(stored.strength, 25, 'the values sent are those of the moment Save was pressed');
    assert.equal(m.boost.strength, 30, 'the later edit stays on screen');
    assert.equal(m.boostBaseline.strength, 25);
    assert.ok(!ok && !m.saveResult.ok && unsavedBoost(), 'and is not reported as saved');
    assert.match(m.saveResult.text, /w trakcie zapisu nie została wysłana/);

    // Boost not part of this save: the read-back must not take the edit away.
    await reset(); m.levels[0].carry += 1;
    hooks.write = () => move(30);
    ok = await panel.saveToBike();
    assert.ok(m.boost.strength === 30 && !ok && unsavedBoost(), 'edit during a levels-only save');

    // Edit, then the save fails: giving up must not put the older value back.
    await reset(); m.levels[0].carry += 1; move(25);
    hooks.writeBoost = () => move(30);
    hooks.readBoost = () => { if (stored.strength === 25) throw new Error('timeout'); };
    assert.equal(await panel.saveToBike(), false);
    assert.ok(m.boost.strength === 30 && unsavedBoost(), 'edit kept after a failed read-back');
    await reset(); m.levels[0].carry += 1; move(25);
    hooks.persist = () => move(30);
    hooks.refusePersist = true;
    assert.equal(await panel.saveToBike(), false);
    assert.ok(m.boost.strength === 30 && unsavedBoost(), 'edit kept after a refused persist');

    // A backup file loaded meanwhile does not slip in either.
    await reset(); move(25);
    let loaded;
    hooks.writeBoost = () => { loaded = panel.loadModelFromBackup({ boost: { ...P.boostDefaults(), strength: 10 } }); };
    await panel.saveToBike();
    assert.ok(loaded.skipped.some((x) => /trwa zapis/.test(x)) && m.boost.strength === 25);

    // ---- global save ------------------------------------------------------------------------
    await reset(); move(25);
    hooks.writeBoost = () => { locked = fields().map((x) => !!x && x.disabled); move(30); };
    await actions.performSave('permanent');
    assert.deepEqual(locked, [true, true, true, true, true], 'global save locks the fields too');
    assert.equal(stored.strength, 25);
    assert.ok(m.boost.strength === 30 && unsavedBoost() && actions.unsavedInRam, 'global: edit kept and unsaved');
    assert.ok(!logs.some((x) => /Accepted as permanent/.test(x[1])), 'global: not claimed');
    assert.ok(logs.some((x) => /nie została wysłana/.test(x[1])));
    assert.ok(fields().every((x) => !x.disabled));
    // An edit made before the Boost write, during the ride settings, is not sent with it.
    await reset(); move(25); m.levels[0].carry += 1;
    hooks.write = () => move(30);
    await actions.performSave('permanent');
    assert.ok(stored.strength === 25 && m.boost.strength === 30 && actions.unsavedInRam, 'snapshot at Send');

    // ---- every Boost field: greyed while written, and its edit survives the read-back --------
    const control = (id, value, type = 'change') => {
        const x = byId(id);
        if (typeof value === 'boolean') x.checked = value; else x.value = String(value);
        x.dispatch(type);
    };
    for (const [id, value, key, expected] of [['evdV3BoostDuration', 40, 'duration', 40], ['evdV3BoostModes', 'b', 'allModes', false],
        ['evdV3BoostExtra', 2, 'currentDeciamp', 160], ['evdV3BoostExtra', 0, 'currentDeciamp', 0]]) {
        await reset(); m.boost.currentDeciamp = 100; m.boostBaseline.currentDeciamp = 100; stored.currentDeciamp = 100; panel.renderPanel(); move(25);
        let disabled;
        hooks.writeBoost = () => {
            disabled = ['evdV3BoostExtra', 'evdV3BoostStrength', 'evdV3BoostAuto', id].map((x) => byId(x).disabled);
            control(id, value);
        };
        assert.equal(await panel.saveToBike(), false, id);
        assert.deepEqual(disabled, [true, true, true, true], `${id}: greyed`);
        if (expected !== null) assert.equal(m.boost[key], expected, `${id}: edit kept`);
        else assert.notEqual(m.boost[key], 100, `${id}: edit kept`);
        assert.ok(unsavedBoost(), id);
    }

    // ---- levels and rider edited during a save (they stay editable) ---------------------------
    const assist = () => control('evdV3-0-assist', 110, 'input');
    const effort = () => control('evdV3RiderStrength', 20, 'input');
    const screen = () => [m.levels[0].assist, m.rider.riderStrengthX10kg];
    const pending = () => panel.pendingChanges().join(' ');
    const edits = async (during) => { await reset(); hooks[during] = () => { assist(); effort(); }; };
    await reset(); const [wasAssist, wasEffort] = screen(); assist(); effort(); const wanted = screen();
    assert.ok(wanted[0] !== wasAssist && wanted[1] !== wasEffort, 'the controls edit the model');
    const stillPending = (name) => {
        assert.deepEqual(screen(), wanted, `${name}: on screen`);
        assert.match(pending(), /P1:/, name);
        assert.match(pending(), /Twoja siła/, name);
    };
    // Boost-only save.
    await edits('writeBoost'); move(25);
    assert.equal(await panel.saveToBike(), false);
    stillPending('Boost-only save');
    assert.match(m.saveResult.text, /nie została wysłana \(poziomy, rowerzysta\)/);
    // Levels and rider in the save: sent as pressed, the later edit is not taken for stored.
    for (const during of ['write', 'writeRider', 'persist']) {
        await edits(during); m.levels[0].carry += 1; m.rider.iqMinLow += 1;
        assert.equal(await panel.saveToBike(), false, during);
        stillPending(`levels and rider, edit during ${during}`);
        // The bike got what was pressed, so this is not a failed save.
        assert.match(m.saveResult.text, /nie została wysłana \(poziomy, rowerzysta\)/, during);
        assert.equal(levels[0].assist, wasAssist, `${during}: not sent`);
        assert.equal(m.baseline[0].assist, wasAssist, `${during}: baseline is the bike`);
        assert.equal(m.riderBaseline.riderStrengthX10kg, wasEffort, during);
    }
    // ... and when that save fails.
    await edits('writeBoost'); m.levels[0].carry += 1; m.rider.iqMinLow += 1; move(25);
    hooks.readBoost = () => { if (stored.strength === 25) throw new Error('timeout'); };
    assert.equal(await panel.saveToBike(), false);
    stillPending('failed save');

    // Global save: edits of parts that were clean when Send was pressed.
    const claimed = () => logs.some((x) => /Accepted as permanent/.test(x[1]));
    for (const [name, during, prepare] of [['levels-only, Boost edited', 'write', () => { m.levels[1].carry += 1; }],
        ['Boost only, levels and rider edited', 'writeBoost', () => move(25)]]) {
        await reset(); prepare();
        hooks[during] = () => { if (during === 'write') move(30); else { assist(); effort(); } };
        await actions.performSave('permanent');
        assert.ok(!claimed() && actions.unsavedInRam && panel.pendingChanges().length > 0, name);
        assert.ok(logs.some((x) => /nie została wysłana/.test(x[1])), name);
    }

    // Levels that were never read stay editable; an edit during a save is not reported as stored.
    for (const globalSave of [false, true]) {
        await reset(); caps.model = caps.modelWritable = caps.rider = false; // read by the client on every save
        m.baseline = m.riderBaseline = null; m.readOk.levels = m.readOk.rider = false; panel.renderPanel(); move(25);
        hooks.writeBoost = () => { const x = byId('evdV3-0-assist'); assert.equal(x.disabled, false); x.value = '110'; x.dispatch('input'); };
        if (globalSave) await actions.performSave('permanent'); else await panel.saveToBike();
        const text = globalSave ? logs.map((l) => l.join(' ')).join('\n') : m.saveResult.text;
        assert.match(text, /nie została wysłana \(poziomy\)/);
        if (globalSave) assert.doesNotMatch(text, /Accepted as permanent/); else assert.equal(m.saveResult.ok, false);
    }

    // ... unless the control is back where it was when the save started.
    await reset(); caps.model = caps.modelWritable = caps.rider = false;
    m.baseline = m.riderBaseline = null; m.readOk.levels = m.readOk.rider = false; panel.renderPanel(); move(25);
    hooks.writeBoost = () => { const was = m.levels[0].assist; m.revision.levels++; assert.equal(m.levels[0].assist, was); };
    await panel.saveToBike();
    assert.doesNotMatch(m.saveResult.text, /nie została wysłana/);

    // A value the check refuses ends with the text, not with an exception.
    await reset(); move(25); m.rider.iqMinLow = 120; m.rider.iqMinHigh = 0;
    assert.equal(await panel.saveToBike(), false);
    assert.match(m.saveResult.text, /popraw /); assert.equal(m.save, null);
    assert.equal(m.rider.iqMinLow, 120); assert.ok(unsavedBoost());

    // ---- an answer of the old connection confirms nothing -----------------------------------
    for (const back of [false, true]) {
        const drop = () => { unplug(); if (back) replug(); };
        await reset(); saved = false; await panel.readModelFromBike();
        hooks.readBoost = () => { saved = true; drop(); };
        assert.equal(await panel.awaitBoostStored(), false);
        assert.equal(m.boostSaved, false, 'late answer ignored');
        for (const during of ['writeBoost', 'write', 'writeRider']) {
            await reset(); move(25); m.levels[0].carry += 1; m.rider.iqMinLow += 1;
            hooks[during] = drop;
            await actions.performSave('permanent');
            assert.ok(!claimed() && actions.unsavedInRam, `global, lost during ${during}`);
        }
        await reset(); m.levels[0].carry += 1;
        hooks.persist = () => { hooks.discover = drop; };
        assert.equal(await panel.saveToBike(), false, 'lost during the flash wait');
    }
    // Lost at the last step of the global save, after every write was confirmed.
    await reset(); m.levels[0].carry += 1;
    global.__boost.flash = unplug;
    await actions.performSave('permanent');
    global.__boost.flash = null;
    assert.ok(!claimed() && actions.unsavedInRam, 'global, lost at the flash request');
    // Lost before the read: nothing is asked any more.
    await reset(); saved = false; await panel.readModelFromBike();
    let asked = 0;
    hooks.readBoost = () => { asked++; };
    const waiting = panel.awaitBoostStored();
    unplug(); replug();
    assert.equal(await waiting, false);
    assert.equal(asked, 0, 'no read for a connection that is gone');

    // The transport drops what still waits when the adapter goes.
    const dropped = P.createSocketTransport(socket);
    const write = dropped.boostWrite(new Uint8Array(8));
    const read = dropped.boostRead();
    unplug(); replug();
    assert.equal((await write).ok, false);
    await assert.rejects(read, /przerwane/);
    assert.equal(P.v3AnswerPending(), false);

    // ---- F5: one real-time limit ----------------------------------------------------------
    const realTimeout = global.setTimeout, realClear = global.clearTimeout, realNow = performance.now.bind(performance);
    let now = 0;
    let timers = [];
    global.setTimeout = (fn, ms = 0) => { const t = { at: now + ms, fn }; timers.push(t); return t; };
    global.clearTimeout = (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); };
    performance.now = () => now;
    const late = (ms) => new Promise((resolve) => global.setTimeout(resolve, ms));
    const elapsed = async (work) => {
        const from = now;
        let done = false, value;
        work().then((v) => { done = true; value = v; });
        for (let i = 0; i < 5000 && !done; i++) {
            await new Promise((resolve) => setImmediate(resolve));
            if (!done && timers.length) { timers.sort((a, b) => a.at - b.at); const next = timers.shift(); now = next.at; next.fn(); }
        }
        assert.ok(done, 'the wait never ended');
        return { value, ms: now - from };
    };
    const unanswered = () => new Promise(() => {});
    try {
        for (const [name, answer] of [['never answers', unanswered], ['answers after 3 s', () => late(3000)]]) {
            await reset(); saved = false; await panel.readModelFromBike();
            const ticks = [];
            hooks.readBoost = answer;
            const boost = await elapsed(() => panel.awaitBoostStored((left) => ticks.push({ left, at: now })));
            assert.equal(boost.value, false);
            assert.equal(boost.ms, 20000, `Boost wait, ${name}`);
            assert.ok(ticks.every((t) => t.left === Math.ceil((ticks[0].at + 20000 - t.at) / 1000)), `real seconds, ${name}`);

            await reset(); caps = { ...caps, persistState: 2 };
            hooks.discover = answer;
            const persist = await elapsed(() => panel.persistModel());
            assert.equal(persist.value, false);
            assert.equal(persist.ms, 20000, `persist wait, ${name}`);

            await reset(); m.levels[0].carry += 1;
            let start = null;
            hooks.persist = () => { caps = { ...caps, persistState: 0 }; };
            // persistModel() is confirmed at once; after the save's read-back the flash is busy again.
            hooks.readBoost = () => { caps = { ...caps, persistState: 2 }; };
            hooks.discover = () => {
                if (caps.persistState !== 2) return undefined;
                start ??= now;
                return answer();
            };
            const save = await elapsed(() => panel.saveToBike());
            assert.equal(save.value, false);
            assert.match(m.saveResult.text, /niepotwierdzony w 20 s|wyznaczonym czasie/);
            assert.ok(typeof start === 'number' && now - start === 20000, `save wait, ${name}: ${now - start}`);
        }
    } finally {
        global.setTimeout = realTimeout; global.clearTimeout = realClear; performance.now = realNow;
    }
    console.log('Boost edit during save and flash wait tests passed');
})().catch((error) => { console.error(error); process.exitCode = 1; });

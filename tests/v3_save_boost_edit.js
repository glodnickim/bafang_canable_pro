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
global.__boost = { state: { isCanConnected: true }, socket: { readyState: 1, addEventListener() {} }, logs };
const stub = (text) => `data:text/javascript,${encodeURIComponent(text)}`;
const STUBS = {
    '../shared.js': `export const socket = globalThis.__boost.socket, state = globalThis.__boost.state;
        export const addLog = (...v) => globalThis.__boost.logs.push(v); export const syncAllDeviceInfo = () => {};
        export function helpBadge() { return document.createElement('button'); }`,
    './common.js': `export const el = (id) => document.getElementById(id), socketReady = () => true, markReadNeeded = () => {};
        export const writeBankAndWait = async () => ({ ok: true }), writeTuningAndWait = async () => ({ ok: true });
        export const saveToFlashAndWait = async () => ({ ok: true }), readBankAndWait = async () => ({ ok: true });`,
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
    const panel = await load('v3-model-panel.js');
    const actions = await load('global-actions.js');
    const m = panel.testModel;

    let stored, saved, levels = P.factoryLevels(), hooks = {}, caps;
    const hook = async (name) => { const fn = hooks[name]; if (fn) await fn(); };
    const client = () => ({
        discover: async () => { await hook('discover'); return caps; },
        read: async () => ({ levels: P.cloneLevels(levels), generation: 1, rangeKnown: true }),
        readRider: async () => ({ rider: P.factoryRider(), generation: 1 }),
        readBoost: async () => { await hook('readBoost'); return { ...stored, saved }; },
        write: async (first, data) => { await hook('write'); levels.splice(first - 1, data.length, ...P.cloneLevels(data)); return { ok: true, generation: 1 }; },
        writeRider: async () => ({ ok: true, generation: 1 }),
        writeBoost: async (value) => { stored = { ...value }; await hook('writeBoost'); return { ok: true, saved }; },
        persist: async () => { await hook('persist'); return { ok: !hooks.refusePersist, text: 'odmowa' }; },
    });
    const reset = async () => {
        stored = P.boostDefaults(); saved = true; levels = P.factoryLevels(); hooks = {};
        caps = { model: true, modelWritable: true, rider: true, persistState: 0, carryV2: true, boost: true };
        global.__boost.client = m.client = client();
        await panel.readModelFromBike();
        m.saveResult = null; logs.length = 0;
    };
    const strength = () => byId('evdV3BoostStrength');
    const fields = () => ['evdV3BoostStrength', 'evdV3BoostEnabled', 'evdV3BoostDuration', 'evdV3BoostModes', 'evdV3BoostFactory'].map(byId);
    // The second line of defence: an input event that arrives although the field is locked.
    const move = (value) => { const input = strength(); input.value = String(value); input.dispatch('input'); };
    const unsavedBoost = () => panel.pendingChanges().some((x) => x.startsWith('Boost'));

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

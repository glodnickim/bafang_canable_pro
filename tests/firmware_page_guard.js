// The page asks before it is closed or reloaded while a firmware update runs, and only then.
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const mod = require('node:module');

const guards = new Set();
global.window = { addEventListener: (type, fn) => { if (type === 'beforeunload') guards.add(fn); },
    removeEventListener: (type, fn) => { if (type === 'beforeunload') guards.delete(fn); } };
const listeners = {};
const element = () => ({ files: [{}], value: '', disabled: false, innerHTML: '' });
global.__fw = {
    socket: { addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); }, send() {} },
    state: { isCanConnected: true },
    elements: { fileInput: element(), startButton: element(), clearButton: element(), logArea: element(), modeSelect: element(), windowInput: element() },
};
global.FileReader = class { readAsDataURL() { this.onload({ target: { result: 'data:,AAAA' } }); } };
const shared = `export const socket = globalThis.__fw.socket, state = globalThis.__fw.state, fwUpdateElements = globalThis.__fw.elements;
    export const tabButtons = [], connectCanButton = {}, safeSetText = () => {}, addLog = () => {}, updateWriteControlsGating = () => {};`;
mod.registerHooks({
    resolve(specifier, context, next) {
        if (specifier === './shared.js') return { url: `data:text/javascript,${encodeURIComponent(shared)}`, shortCircuit: true };
        return next(specifier, context);
    },
});

(async () => {
    await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'js', 'tab-firmware.js')).href);
    const emit = (type, data) => (listeners[type] || []).forEach((fn) => fn({ data }));
    const start = () => global.__fw.elements.startButton.onclick();
    assert.equal(guards.size, 0);
    for (const end of [() => emit('message', 'FW_UPDATE_END:OK'), () => emit('message', 'FW_UPDATE_END:FAILED:x'), () => emit('close')]) {
        start();
        assert.equal(guards.size, 1, 'guarded while the update runs');
        const event = { prevented: false, preventDefault() { this.prevented = true; } };
        [...guards][0](event);
        assert.ok(event.prevented && event.returnValue === '');
        emit('message', 'FW_UPDATE_PROGRESS:50');
        assert.equal(guards.size, 1);
        end();
        assert.equal(guards.size, 0, 'removed when the update ends');
    }
    console.log('Firmware page guard tests passed');
})().catch((error) => { console.error(error); process.exitCode = 1; });

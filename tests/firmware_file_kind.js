// The firmware tab recognises a motor or display file, and the updater refuses the wrong one.
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const mod = require('node:module');
const FwUpdater = require('../fw-updater');

// First 16 bytes of real files.
const HEADERS = {
    'eVistDrive motor 0.795': ['0145824040000000000000000000' + '3b08', 'motor'],
    'stock M820 CRX30PC3615E102002.5': ['0145824040000000000000000000' + '6bec', 'motor'],
    'stock M510 MMG522C3619F802008.1': ['71428200400000000000000000000000', 'motor'],
    'stock M420 CRX10VC3615h102005.5': ['2068820140000000000000000000c800', 'motor'],
    'stock DPC245CF80201.0': ['0842830040000000000000000006f6b0', 'hmi'],
    'stock DPC030CF80101.0': ['0f428300400000000000000000083c7e', 'hmi'],
    'old M420 CRX10V3614E101002.0 (does not say)': ['53450100000000000000000000000000', null],
};
const MODES = ['CONTROLER', 'CONTROLER_OLD', 'CONTROLER_HUB', 'HMI', 'DPC18', 'DPE160'];

const element = () => ({ files: [], value: '', disabled: false, innerHTML: '', textContent: '', style: {} });
global.window = { addEventListener() {}, removeEventListener() {} };
const elements = { fileInput: element(), startButton: element(), clearButton: element(), logArea: element(), modeSelect: element(), windowInput: element(), fileInfo: element() };
global.__fw = { socket: { addEventListener() {}, send() {} }, state: { isCanConnected: true }, elements };
const shared = `export const socket = globalThis.__fw.socket, state = globalThis.__fw.state, fwUpdateElements = globalThis.__fw.elements;
    export const tabButtons = [], connectCanButton = {}, safeSetText = () => {}, addLog = () => {}, updateWriteControlsGating = () => {};`;
mod.registerHooks({
    resolve(specifier, context, next) {
        if (specifier === './shared.js') return { url: `data:text/javascript,${encodeURIComponent(shared)}`, shortCircuit: true };
        return next(specifier, context);
    },
});

(async () => {
    const load = (name) => import(pathToFileURL(path.join(__dirname, '..', 'ui', 'js', name)).href);
    const F = await load('firmware-file.js');
    await load('tab-firmware.js');
    const bytes = (hex) => Uint8Array.from(Buffer.from(hex, 'hex'));

    for (const [name, [hex, kind]] of Object.entries(HEADERS)) {
        assert.equal(hex.length, 32, name);
        assert.equal(F.firmwareFileKind(bytes(hex)), kind, name);
        for (const mode of MODES) {
            const refused = FwUpdater.wrongDeviceFile(Buffer.from(hex, 'hex'), mode);
            assert.equal(!!refused, !!kind && F.modeKind(mode) !== kind, `page and updater agree: ${name} in ${mode}`);
        }
    }
    for (const short of [null, new Uint8Array(0), bytes(HEADERS['stock DPC245CF80201.0'][0]).slice(0, 15)]) {
        assert.equal(F.firmwareFileKind(short), null);
        assert.equal(FwUpdater.wrongDeviceFile(short, 'CONTROLER'), null);
    }

    // Choosing a file sets the mode; a mode chosen by hand for the same device stays.
    const file = (hex, wait) => ({ slice: (a, b) => ({ arrayBuffer: async () => { await wait; return bytes(hex).slice(a, b).buffer; } }) });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
    const choose = async (hex, mode) => { elements.modeSelect.value = mode; elements.fileInput.files = [file(hex)]; elements.fileInput.onchange(); await settle(); };
    const motor = HEADERS['eVistDrive motor 0.795'][0], hmi = HEADERS['stock DPC245CF80201.0'][0], old = HEADERS['old M420 CRX10V3614E101002.0 (does not say)'][0];
    await choose(hmi, 'CONTROLER');
    assert.equal(elements.modeSelect.value, 'HMI');
    assert.match(elements.fileInfo.textContent, /Recognised: display/);
    await choose(motor, 'HMI');
    assert.equal(elements.modeSelect.value, 'CONTROLER');
    assert.match(elements.fileInfo.textContent, /Recognised: motor/);
    await choose(hmi, 'DPC18');
    assert.equal(elements.modeSelect.value, 'DPC18');
    assert.match(elements.fileInfo.textContent, /special mode chosen above was kept/);
    assert.doesNotMatch(elements.fileInfo.textContent, /mode was set/);
    await choose(old, 'CONTROLER_OLD');
    assert.equal(elements.modeSelect.value, 'CONTROLER_OLD');
    assert.match(elements.fileInfo.textContent, /does not say/);
    await choose(motor, 'CONTROLER');
    elements.modeSelect.value = 'HMI'; elements.modeSelect.onchange();
    assert.match(elements.fileInfo.textContent, /will be refused/);

    // Two files chosen quickly: the slower first one must not win.
    let release; const slow = new Promise((resolve) => { release = resolve; });
    elements.modeSelect.value = 'CONTROLER';
    elements.fileInput.files = [file(motor, slow)]; elements.fileInput.onchange();
    elements.fileInput.files = [file(hmi)]; elements.fileInput.onchange();
    await settle(); release(); await settle();
    assert.equal(elements.modeSelect.value, 'HMI');

    // The updater stops before the adapter is asked for anything.
    const sent = [];
    const touch = (name) => () => { sent.push(name); return true; };
    const canbus = { isConnected: touch('isConnected'), checkAlive: touch('checkAlive'), sendFrame: touch('sendFrame'), on: touch('on'), removeListener() {}, once: touch('once') };
    const lines = [];
    const updater = new FwUpdater(canbus, { send: (text) => lines.push(text) });
    const realLog = console.log; console.log = () => {};
    try { await updater.startUpdateProcedure(Buffer.concat([Buffer.from(motor, 'hex'), Buffer.alloc(64)]), 'HMI').catch(() => {}); } finally { console.log = realLog; }
    assert.ok(!sent.includes('sendFrame') && !sent.includes('checkAlive'), `nothing sent: ${sent}`);
    assert.ok(lines.some((x) => /for the motor controller, but the mode is for the display/.test(x)), lines.join('\n'));
    assert.ok(lines.some((x) => x.startsWith('FW_UPDATE_END:FAILED')), lines.join('\n'));
    console.log('Firmware file kind tests passed');
    process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });

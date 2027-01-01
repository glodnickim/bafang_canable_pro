// Every frame of an update has a limit for the USB write (field audit F4). A write that never
// finishes stops the attempt, sends nothing more, fences the adapter and asks to re-plug it.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const utils = require('../utils');
const source = fs.readFileSync(require.resolve('../fw-updater'), 'utf8');

function rig({ mode = 'CONTROLER', reset = true, throttle = 0 } = {}) {
    let now = 1000;
    const timers = [];
    const schedule = (ms, fn) => { const timer = { at: now + ms, fn }; timers.push(timer); return timer; };
    const late = (ms, fn) => schedule(Math.max(ms, throttle), fn); // a throttled page
    const context = {
        module: { exports: {} }, process, Buffer, DataView, ArrayBuffer, console, setImmediate,
        performance: { now: () => now }, Date: class extends Date { static now() { return now; } },
        setTimeout: (fn, ms) => late(ms, fn),
        clearTimeout: timer => { const i = timers.indexOf(timer); if (i >= 0) timers.splice(i, 1); },
        require: name => name === './utils' ? {
            ...utils, setupLogger: async () => () => {},
            delay: ms => new Promise(resolve => schedule(ms, resolve)),
            delayu: () => new Promise(resolve => setImmediate(resolve)),
        } : require(name),
    };
    vm.runInNewContext(source, context);
    const bus = new EventEmitter();
    const hmi = mode === 'HMI';
    const state = { connected: true, resets: 0, closes: 0, sent: [], logs: [], ws: [], hang: null, hung: null, slow: 0, readyDelay: 0, refuse: false };
    bus.isConnected = () => state.connected;
    bus.emergencyResetAdapter = async () => { state.resets++; state.connected = false; return { ok: reset }; };
    bus.close = async () => { state.closes++; return true; };
    const receive = (id, bytes = []) => bus.emit('raw_frame_received', { can_id: parseInt(id, 16), can_dlc: bytes.length,
        data: new DataView(Uint8Array.from(bytes).buffer) });
    const chunks = 8;
    const device = hmi ? '832A' : '822A';
    const answer = (id) => {
        const command = id.slice(1);
        if (/^51(14|94)000$/.test(command)) {
            if (state.readyDelay) schedule(state.readyDelay, () => receive(`${device}4000`));
            else receive(`${device}4000`);
        }
        if (/^51(16|96)008$/.test(command)) receive(state.refuse ? `${device[0]}22B0000` : `${device}6008`);
        if (/^51(04|84)001$/.test(command)) receive(`${device}4001`);
        if (/^51[4C]0000$/.test(command)) receive(`${device}0002`);
        if (/^51[6E]/.test(command)) receive(`${device}000${chunks}`, [0, 0, 0, 0]);
    };
    bus.sendRawFrame = (rawId, data) => {
        const id = rawId.toUpperCase();
        const frame = { id, data, at: now };
        state.sent.push(frame);
        const complete = () => { bus.emit('raw_frame_sent', { can_id: parseInt(id, 16) }); answer(id); return true; };
        if (!state.hung && state.hang && state.hang(id, data)) {
            state.hung = frame;
            return new Promise(resolve => { state.release = () => resolve(complete()); });
        }
        if (state.slow && /^8519|^8511|^8510/.test(id)) return new Promise(resolve => schedule(state.slow, () => resolve(complete())));
        return Promise.resolve(complete());
    };
    const create = () => {
        const updater = new context.module.exports(bus);
        updater.logMessage = message => state.logs.push({ message: String(message), at: now });
        updater.emitProgress = async () => {};
        updater.raisePriority = () => {};
        updater.restorePriority = () => {};
        updater.dumpFrameTrace = () => {};
        updater.ws = { send: message => state.ws.push(message) };
        return updater;
    };
    const run = async (updater = create()) => {
        let done = false, result;
        const operation = updater.startUpdateProcedure(Buffer.alloc(16 + chunks * 8), mode).then(value => { result = value; done = true; });
        for (let i = 0; i < 20000 && !done; i++) {
            await new Promise(resolve => setImmediate(resolve));
            if (!done && timers.length) { timers.sort((a, b) => a.at - b.at); const next = timers.shift(); now = next.at; next.fn(); }
        }
        assert.ok(done, `update did not end (${state.hung ? `hung ${state.hung.id}` : 'nothing hung'})`);
        await operation;
        return { result, updater };
    };
    return { state, create, run, bus, now: () => now };
}

const unplug = /Unplug the CANable adapter from USB, plug it in again, then start the update again/;
const hmiAdvice = /Najpierw odłącz CANable od USB.*First unplug CANable from USB, then power the bike off and on/;
// One advice after a failed display update, whatever failed and whether the USB reset worked.
function oneHmiAdvice(r, name) {
    const lines = [...r.state.logs.map(x => x.message), r.state.ws.at(-1)];
    assert.match(r.state.ws.at(-1), hmiAdvice, `${name}: the result carries the advice`);
    const other = lines.filter(x => /unplug|re-plug|switched on|restart the display|odłącz/i.test(x.replace(/Najpierw odłącz CANable.*retry the update\./g, '')));
    assert.deepEqual(other, [], `${name}: no second advice`);
    assert.ok(r.state.logs.filter(x => hmiAdvice.test(x.message)).length === 1, `${name}: told once`);
}
const settle = () => new Promise(resolve => setImmediate(resolve));

async function stuck(name, mode, hang, readyDelay = 0) {
    const r = rig({ mode });
    r.state.hang = hang;
    r.state.readyDelay = readyDelay;
    const { result } = await r.run();
    assert.ok(r.state.hung, `${name}: the frame was never sent`);
    assert.equal(result, false, `${name}: reported as failed`);
    const told = r.state.logs.find(x => (mode === 'HMI' ? hmiAdvice : unplug).test(x.message));
    assert.ok(told, `${name}: told to re-plug`);
    const waited = told.at - r.state.hung.at;
    assert.ok(waited >= 5000 && waited <= 5600, `${name}: after about 5 s, was ${waited}`);
    assert.match(r.state.ws.at(-1), /^FW_UPDATE_END:FAILED:.*unplug (the )?CANable/i, name);
    if (mode === 'HMI') oneHmiAdvice(r, name);
    assert.equal(r.state.resets, 1, `${name}: adapter reset`);
    assert.equal(r.state.closes, 1, `${name}: adapter closed`);
    assert.ok(!r.state.sent.some(f => f.at > told.at), `${name}: nothing sent after the timeout`);
    // The old write finishes late: still nothing, and the next update is a clean one.
    const before = r.state.sent.length;
    r.state.release();
    await settle();
    assert.equal(r.state.sent.length, before, `${name}: late completion sends nothing`);
    r.state.connected = true;
    r.state.hang = null;
    r.state.readyDelay = 0;
    const again = await r.run(); // a new updater each time, as in server.js
    assert.equal(again.result, true, `${name}: the next update works: ${r.state.ws.at(-1)}`);
}

async function main() {
    const interrupted = rig({ mode: 'HMI' });
    interrupted.state.refuse = true;
    assert.equal((await interrupted.run()).result, false);
    assert.equal(interrupted.state.resets, 1, 'failure fences queued adapter frames');
    const advice = interrupted.state.logs.find(x => x.message.includes('Najpierw odłącz CANable od USB'));
    assert.ok(advice, 'recovery advice is shown');
    assert.ok(!interrupted.state.logs.some(x => /Restart the display before trying again/.test(x.message)), 'no stale display advice');
    assert.doesNotMatch(source, /[A-Za-z\u00c0-\u017f]\?+[A-Za-z\u00c0-\u017f]/u, 'corrupted Polish word');
    assert.ok(!interrupted.state.sent.some(f => f.at > advice.at && f.id === '85FF3005' && f.data === '00'), 'no #00 after error');
    oneHmiAdvice(interrupted, 'refused');
    for (const mode of ['HMI', 'DPC18', 'DPE160']) {
        const silentHmi = rig({ mode });
        silentHmi.state.readyDelay = 1e9;
        assert.equal((await silentHmi.run()).result, false);
        oneHmiAdvice(silentHmi, `${mode} never ready`);
    }
    const clean = rig();
    assert.equal((await clean.run()).result, true, 'the model device accepts a motor update');
    const cleanHmi = rig({ mode: 'HMI' });
    assert.equal((await cleanHmi.run()).result, true, 'the model device accepts a display update');

    for (const mode of ['CONTROLER', 'HMI']) {
        const hmi = mode === 'HMI';
        const is = pattern => id => pattern.test(id.slice(1));
        // The bike answers late, so the announce loop is still the only thing that can tell.
        await stuck(`${mode} host ready`, mode, is(/^5FF3005$/), 8000);
        await stuck(`${mode} ready request`, mode, is(/^51(14|94)000$/));
        await stuck(`${mode} 6008`, mode, is(/^51(16|96)008$/));
        await stuck(`${mode} first package`, mode, is(/^51(04|84)001$/));
        await stuck(`${mode} first chunk`, mode, is(hmi ? /^51C0000$/ : /^5140000$/));
        await stuck(`${mode} data chunk`, mode, is(hmi ? /^51D0004$/ : /^5150004$/));
        await stuck(`${mode} last package`, mode, is(hmi ? /^51E/ : /^516/));
    }
    await stuck('motor closing 3005#01', 'CONTROLER', (id, data) => id.endsWith('5FF3005') && data === '01');

    // The display already has the whole image: a stuck closing frame is not a failed update.
    const ending = rig({ mode: 'HMI' });
    ending.state.hang = (id, data) => id.endsWith('5FF3005') && data === '01';
    assert.equal((await ending.run()).result, true);
    assert.equal(ending.state.resets, 1);
    assert.ok(!ending.state.sent.some(f => f.at > ending.state.hung.at), 'nothing sent after the stuck closing frame');
    assert.ok(ending.state.logs.some(x => /Leave the adapter unplugged/.test(x.message)));
    assert.ok(!ending.state.logs.some(x => /start the update again/.test(x.message)));

    // The attempt fails for another reason first: it still does not leave a frame behind in USB.
    const other = rig();
    other.state.hang = id => id.endsWith('5FF3005');
    other.state.refuse = true;
    assert.equal((await other.run()).result, false);
    assert.ok(other.state.logs.some(x => /Device reported an error/.test(x.message)), 'the other failure came first');
    assert.match(other.state.ws.at(-1), /Unplug the CANable/);
    assert.equal(other.state.resets, 1);

    // The 5 s are clock time: a late timer acts on its first run, not after eleven of them.
    for (const throttle of [3000, 60000]) {
        const r = rig({ throttle });
        r.state.hang = id => id.endsWith('5116008');
        assert.equal((await r.run()).result, false);
        const waited = r.state.logs.find(x => unplug.test(x.message)).at - r.state.hung.at;
        assert.ok(waited >= 5000 && waited <= Math.max(9000, throttle + 1000), `timers every ${throttle} ms: ${waited}`);
    }

    // With retries enabled, no new attempt starts behind a frame that still hangs.
    for (const reset of [true, false]) {
        const r = rig({ reset });
        r.state.hang = id => id.endsWith('5FF3005');
        r.state.refuse = true;
        const updater = r.create();
        updater.maxUpdateAttempts = 2;
        assert.equal((await r.run(updater)).result, false);
        assert.equal(r.state.resets, 1);
        assert.ok(!r.state.logs.some(x => /Retrying whole update/.test(x.message)), 'no second attempt');
        assert.match(r.state.ws.at(-1), /Unplug the CANable/);
    }

    // Slow but finishing writes are not a fault.
    const slow = rig();
    slow.state.slow = 4000;
    assert.equal((await slow.run()).result, true, 'a 4 s write is still accepted');
    assert.equal(slow.state.resets, 0);

    // The reset did not work: no new update while the old frame can still leave.
    const failed = rig({ reset: false });
    failed.state.hang = id => id.endsWith('5116008');
    await failed.run();
    failed.state.connected = true;
    failed.state.hang = null;
    const sent = failed.state.sent.length;
    assert.equal((await failed.run()).result, false);
    assert.equal(failed.state.sent.length, sent, 'refused before the first frame');
    assert.match(failed.state.ws.at(-1), /still holds a frame/);
    failed.state.release(); // re-plugging ends the old transfer
    await settle();
    assert.equal((await failed.run()).result, true, 'allowed once USB has let the frame go');

    // A write that finishes after its link was closed must not touch the new link.
    const CanBusService = require('../canbus').constructor;
    for (const outcome of ['fatal error', 'ok']) {
        const service = new CanBusService();
        let finish;
        let handled = 0;
        service._handleCanError = () => { handled++; };
        service.canDevice = { writeCANFrame: () => new Promise((resolve, reject) => { finish = { resolve, reject }; }) };
        service.isStarted = true;
        service.lastTxOkAt = 0;
        const write = service.sendRawFrame('85FF3005', '00');
        service.isStarted = false;
        service.canDevice = { writeCANFrame: async () => true };
        service.isStarted = true;
        const error = console.error;
        console.error = () => {};
        try {
            if (outcome === 'ok') {
                finish.resolve(true);
                assert.equal(await write, true);
            } else {
                finish.reject(new Error('LIBUSB_ERROR_NO_DEVICE: device disconnected'));
                await assert.rejects(write);
            }
        } finally { console.error = error; }
        assert.equal(handled, 0, `${outcome}: new link left alone`);
        assert.equal(service.lastTxOkAt, 0, `${outcome}: no proof of life from the old link`);
    }
    console.log('Stuck USB write tests passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

// After a display upload the bike is switched off and on while CANable still sends
// xxFF3005#00 (logs 2026-12-21 and 2026-12-22). The model below follows the M820
// bootloader CRBE03.0: 0x08001778 (#00 holds, other releases), 0x0800163e (start the
// application at 500 ms), 0x08001724 (after 1550 ms forget the valid application).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const utils = require('../utils');
const ADAPTER_QUEUE = 60; // about 56 seen in the log of 2026-12-21

class Bootloader {
    constructor() { this.t = 0; this.hold = false; this.appValid = true; this.started = false; }
    frame(data) { this.hold = data === '00'; }
    ms() {
        if (this.started) return;
        this.t++;
        if (this.t >= 500 && !this.hold) {
            if (this.appValid) this.started = true;
            else this.t = 0;
        } else if (this.t > 1550) { this.t = 0; this.appValid = false; this.hold = false; }
    }
}

// motor: 'evd' always sends; 'factory' is silent while it hears #00; 'none'; 'dead' stopped before this phase.
async function scenario({ offAt = null, offMs = 2500, resetOnly = false, motor = 'evd', gap = null, echoStall = null, holdMs = 34000, throwAt = null, unplugAt = null, never = false, pause = null, entryLost = false, returnedDuringTransfer = false }) {
    let now = 100000;
    const start = now;
    let connected = true;
    const bus = new EventEmitter();
    bus.isConnected = () => connected;
    const queue = [], wire = [];
    let paused = false;
    let powered = true, boot = null, hmiAt = null, blocked = null, heard = null, lateEcho = false;
    const receive = (id, dlc) => bus.emit('raw_frame_received', { can_id: id, can_dlc: dlc, data: new DataView(new ArrayBuffer(dlc)) });
    const deliver = data => {
        wire.push({ data, at: now - start });
        if (boot && !boot.started) boot.frame(data);
        heard = data;
        if (echoStall && now - start >= echoStall[0] && now - start < echoStall[1]) lateEcho = true;
        else bus.emit('raw_frame_sent', { can_id: 0x85FF3005 });
    };
    const step = () => {
        now++;
        const t = now - start;
        if (t === unplugAt) connected = false;
        if (t === offAt) { powered = resetOnly; boot = resetOnly ? new Bootloader() : null; heard = null; }
        if (offAt !== null && !resetOnly && !never && t === offAt + offMs) {
            powered = true; boot = new Bootloader(); hmiAt = t + 2800;
            while (queue.length) deliver(queue.shift());
            if (blocked) { const go = blocked; blocked = null; deliver(go.data); go.resolve(true); }
        }
        if (lateEcho && t === echoStall[1]) { lateEcho = false; bus.emit('raw_frame_sent', { can_id: 0x85FF3005 }); }
        if (boot) boot.ms();
        const inGap = gap && t >= gap[0] && t < gap[1];
        const sending = motor === 'evd' || (motor === 'factory' && boot && heard !== '00') /* quiet until its restart */;
        if (sending && powered && !inGap && (!boot || boot.started) && t % 100 === 0) receive(0x82F83202, 1);
        if (powered && hmiAt !== null && t >= hmiAt && t % 100 === 0) receive(0x83106300, 4);
    };
    const context = { module: { exports: {} }, process, Buffer, console, setTimeout, clearTimeout,
        performance: { now: () => now }, Date: class extends Date { static now() { return now; } },
        require: name => name === './utils' ? { ...utils, delay: async ms => {
            // pause [at, length, every]: from 'at' one pass (or every pass) takes 'length' ms.
            let wait = ms;
            if (pause && now - start >= pause[0] && (pause[2] || !paused)) { paused = true; wait = pause[1]; }
            for (let i = 0; i < wait; i++) step(); await null; await null; await null; await null; } } : require(name) };
    vm.runInNewContext(fs.readFileSync(require.resolve('../fw-updater'), 'utf8'), context);
    let pendingWrites = 0, peakWrites = 0;
    bus.sendRawFrame = async (id, data) => {
        assert.equal(id.toUpperCase(), '85FF3005');
        if (now - start >= throwAt && throwAt !== null) throw new Error('USB transfer failed');
        if (powered) { deliver(data); return true; }
        if (queue.length < ADAPTER_QUEUE) { queue.push(data); return true; }
        peakWrites = Math.max(peakWrites, ++pendingWrites);
        return new Promise(resolve => { blocked = { data, resolve: v => { pendingWrites--; resolve(v); } }; });
    };
    const updater = new context.module.exports(bus);
    updater.setupForHMI();
    updater.upgradeEndHoldMs = holdMs;
    const messages = [];
    updater.logMessage = message => messages.push(message);
    if (motor === 'evd' || motor === 'dead') receive(0x82F83202, 1); // a factory motor: no frame at all in this session
    if (motor === 'factory' || motor === 'dead') now += 5000; // silent since the update started
    if (entryLost) {
        updater.hmiEntryLossFrames = updater.controllerFrames;
        if (returnedDuringTransfer) receive(0x82F83202, 1);
    }
    const began = now;
    try { await updater.announceFirmwareUpgradeEnd(); } finally { updater.cleanup(); }
    const said = text => messages.some(m => m.includes(text));
    return { wire, said, boot, peakWrites, took: now - began, shift: began - start };
}

async function main() {
    // The model itself must reproduce the failure of the old sequence.
    const old = new Bootloader();
    for (let i = 0; i < 20000; i++) { if (i % 60 === 0) old.frame('00'); old.ms(); }
    for (let i = 0; i < 20000; i++) old.ms();
    assert.equal(old.started, false, 'a held motor never starts again');

    // Both recorded cases, short and very long breaks, and switching off near either end.
    for (const motor of ['evd', 'factory'])
        for (const at of [250, 14000, 16300, 33000, 33900, 34150, 34600])
            for (const offMs of [600, 2500, 7000, 30000, 90000]) {
                const offAt = at + (motor === 'factory' ? 5000 : 0);
                const r = await scenario({ offAt, offMs, motor });
                const name = `${motor}: off at ${at} for ${offMs}`;
                assert.ok(r.boot && r.boot.started, `motor started, ${name}`);
                assert.ok(r.said('The bike lost power'), `told, ${name}`);
                assert.ok(!r.said('has not sent anything for 15 s'), `no false advice, ${name}`);
                assert.ok(r.peakWrites <= 1, `one blocked write at most, ${name}`);
                assert.ok(r.took < at + offMs + 45000, `ends after the bike is back, ${name}: ${r.took}`);
                const back = offAt + offMs;
                assert.ok(r.wire.filter(x => x.at > back).every(x => x.data === '01'), `only #01 once the power is back, ${name}`);
                if (offMs === 600 && at === 14000) assert.ok(r.wire.at(-1).at >= back + 2700, 'keeps going until the display is back');
            }
    const never = await scenario({ offAt: 14000, never: true });
    assert.ok(never.said('Unplug the CANable adapter') && never.took < 200000, 'a bike left off ends the session with advice');
    assert.equal(never.peakWrites, 1);

    const reset = await scenario({ offAt: 14000, resetOnly: true });
    assert.ok(reset.boot.started, 'a plain controller reset is released as well');
    // A receive gap with the bike on: #01 only during the gap, then the captured #00 again.
    const gap = await scenario({ gap: [10000, 11200] });
    assert.ok(gap.wire.some(x => x.at > 10400 && x.at < 11300 && x.data === '01'));
    assert.ok(gap.wire.filter(x => x.at > 11400 && x.at < 34000).every(x => x.data === '00'));
    assert.ok(!gap.said('lost power') && gap.took > 34000);

    for (const lost of [await scenario({ throwAt: 9000 }), await scenario({ unplugAt: 9000 })])
        assert.ok(lost.said('The display accepted the firmware, but the connection'), 'a lost adapter does not turn an accepted image into a failure');

    const entryLost = await scenario({ motor: 'dead', entryLost: true });
    assert.ok(entryLost.wire.every(x => x.data === '01'), 'entry loss persists through transfer and end');
    const returned = await scenario({ motor: 'dead', entryLost: true, returnedDuringTransfer: true });
    assert.ok(returned.wire.some(x => x.data === '00'), 'motor return during transfer clears entry loss');
    const normal = await scenario({});
    assert.ok(!normal.said('lost power'));
    assert.ok(normal.wire.slice(1).filter(x => x.at < 34000).every(x => x.data === '00'), 'undisturbed update keeps the captured sequence');
    assert.ok(normal.wire.filter(x => x.at > 34300).length > 10 && normal.wire.filter(x => x.at > 34300).every(x => x.data === '01'));
    const none = await scenario({ motor: 'none' });
    assert.ok(none.wire.slice(1).filter(x => x.at < 34000).every(x => x.data === '00'));

    // A late confirmation with the bike on must not cut the display's 34 s short.
    const stall = await scenario({ echoStall: [4000, 4800] });
    assert.ok(stall.took > 34000, `full time after a stall: ${stall.took}`);
    // The motor never answers after the power is back: finish, then give the battery advice.
    const mute = await scenario({ motor: 'dead', offAt: 35000, offMs: 2500 });
    assert.ok(mute.took > 42000 && mute.took < 80000, `ends without an answer: ${mute.took}`);
    // A paused page: after it, only #01 - a restart from then on cannot be held.
    const slept = await scenario({ pause: [10000, 5000] });
    assert.ok(slept.said('The program was paused') && !slept.said('lost power'));
    assert.ok(slept.wire.filter(x => x.at > 15100).length > 0 && slept.wire.filter(x => x.at > 15100).every(x => x.data === '01'));
    const hiccup = await scenario({ pause: [10000, 900] });
    assert.ok(!hiccup.said('paused') && hiccup.wire.slice(1).filter(x => x.at < 34000).every(x => x.data === '00'));
    // Timers held back to one pass a minute, and the bike loses power just as the page wakes.
    const throttled = await scenario({ pause: [14000, 60000, true], offAt: 73900, offMs: 300 });
    assert.ok(throttled.boot && throttled.boot.started, 'motor released despite throttled timers');

    console.log('HMI update end: motor release tests passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

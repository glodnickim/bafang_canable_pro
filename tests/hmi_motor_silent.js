const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const utils = require('../utils');

async function scenario({ motorBefore = true, hmiBack = true, motorBack = false, disconnected = false }) {
    let now = 10000;
    let frame;
    const waits = [];
    const context = { module: { exports: {} }, process, Buffer, console, setTimeout, clearTimeout,
        performance: { now: () => now }, Date: class extends Date { static now() { return now; } },
        require: name => name === './utils' ? { ...utils, delay: async ms => {
            waits.push(ms);
            now += ms;
            if (ms === 100 && hmiBack) frame(0x83106300);
            if (ms === 15000 && motorBack) frame(0x82F83202);
            if (ms === 15000 && disconnected) connected = false;
        } } : require(name) };
    vm.runInNewContext(fs.readFileSync(require.resolve('../fw-updater'), 'utf8'), context);
    const bus = new EventEmitter();
    let connected = true;
    bus.isConnected = () => connected;
    const updater = new context.module.exports(bus);
    updater.setupForHMI();
    const messages = [];
    updater.logMessage = (message, type) => { if (type === 'INFO' || type === 'WARN') messages.push({ message, type }); };
    frame = id => bus.emit('raw_frame_received', { can_id: id, can_dlc: 0, data: new DataView(new ArrayBuffer(0)) });
    if (motorBefore) frame(0x82F83202);
    // Traffic before the post-update check must not count as a restarted HMI.
    frame(0x83106300);
    try { await updater.checkMotorAfterHmiUpdate(); } finally { updater.cleanup(); }
    return { messages, waits };
}

async function main() {
    const quiet = await scenario({});
    assert.equal(quiet.messages.length, 1);
    assert.equal(quiet.messages[0].type, 'INFO');
    assert.equal(quiet.messages[0].message, 'The display is updated. If the motor does not respond (no assist, no data on the display), switch the bike off and on. If that does not help, disconnect the battery for 10 s.');
    assert.deepEqual(quiet.waits, [100, 15000]);
    assert.equal((await scenario({ motorBack: true })).messages.length, 0);
    assert.equal((await scenario({ motorBefore: false })).messages.length, 0);
    assert.equal((await scenario({ hmiBack: false })).messages.length, 0);
    assert.equal((await scenario({ disconnected: true })).messages.length, 0);
    console.log('HMI motor silence tests passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

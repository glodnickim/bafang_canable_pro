const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const utils = require('../utils');

async function scenario({ motorBefore = true, hmiBack = true, hmiId = 0x83106300, hmiDlc = 8, motorBack = false, disconnected = false }) {
    let now = 10000;
    let frame;
    const waits = [];
    const context = { module: { exports: {} }, process, Buffer, console, setTimeout, clearTimeout,
        performance: { now: () => now }, Date: class extends Date { static now() { return now; } },
        require: name => name === './utils' ? { ...utils, delay: async ms => {
            waits.push(ms);
            now += ms;
            if (ms === 100 && hmiBack) frame(hmiId, hmiDlc);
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
    frame = (id, dlc = 8) => bus.emit('raw_frame_received', { can_id: id, can_dlc: dlc, data: new DataView(new ArrayBuffer(dlc)) });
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
    assert.equal(quiet.messages[0].message, 'After the display update the display is sending again, but the motor has not sent anything for 15 s. If the bike has no assist, switch it off and on; if that does not help, disconnect the battery for 10 s.');
    assert.deepEqual(quiet.waits, [100, 15000]);
    assert.equal((await scenario({ motorBack: true })).messages.length, 0);
    assert.equal((await scenario({ hmiDlc: 0 })).messages.length, 0);
    assert.equal((await scenario({ hmiId: 0x93FF3000 })).messages.length, 0);
    assert.equal((await scenario({ motorBefore: false })).messages.length, 0);
    assert.equal((await scenario({ hmiBack: false })).messages.length, 0);
    assert.equal((await scenario({ disconnected: true })).messages.length, 0);
    const Updater = require('../fw-updater');
    for (const motorType of ['unknown', 'stock', 'eVistDrive']) {
        const updater = new Updater(new EventEmitter());
        updater.strictChunkEcho = true;
        updater.controllerFrames = 1;
        updater.NUM_CHUNKS = 0x3200;
        updater.motorType = motorType;
        const notes = [];
        updater.logMessage = (message, type) => notes.push({ message, type });
        updater.logHmiChunkNote();
        assert.deepEqual(notes, [{ message: 'Note: eVistDrive motor firmware older than 0.668 restarted on this chunk (0x3005, ~96%) and cut the display supply. Other motor firmware is not known to do this.', type: 'INFO' }]);
        assert.doesNotMatch(notes[0].message, /\b(?:update|disconnect)\b/i);
    }
    console.log('HMI motor silence tests passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

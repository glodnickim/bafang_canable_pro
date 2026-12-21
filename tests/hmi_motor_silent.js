const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const utils = require('../utils');

async function scenario({ motorBefore, motorDuring, otherDuring, disconnected }) {
    let now = 10000;
    let observe;
    const context = { module: { exports: {} }, process, Buffer, console, setTimeout, clearTimeout,
        performance: { now: () => now }, Date: class extends Date { static now() { return now; } },
        require: name => name === './utils' ? { ...utils, delay: async ms => {
            now += ms;
            if (ms === 5000 && observe) observe();
        } } : require(name) };
    vm.runInNewContext(fs.readFileSync(require.resolve('../fw-updater'), 'utf8'), context);
    const bus = new EventEmitter();
    let connected = true;
    bus.isConnected = () => connected;
    const updater = new context.module.exports(bus);
    updater.setupForHMI();
    const warnings = [];
    updater.logMessage = (message, type) => { if (type === 'WARN') warnings.push(message); };
    const frame = id => bus.emit('raw_frame_received', { can_id: id, can_dlc: 0, data: new DataView(new ArrayBuffer(0)) });
    if (motorBefore) frame(0x82F83202);
    observe = () => {
        if (motorDuring) frame(0x82F83202);
        if (otherDuring) frame(0x83106300);
        if (disconnected) connected = false;
    };
    try { await updater.checkMotorAfterHmiUpdate(); } finally { updater.cleanup(); }
    return warnings;
}

async function main() {
    const warning = await scenario({ motorBefore: true, otherDuring: true });
    assert.equal(warning.length, 1);
    assert.match(warning[0], /motor controller is not answering.*battery for 10 s/);
    assert.equal((await scenario({ otherDuring: true })).length, 0);
    assert.equal((await scenario({ motorBefore: true, motorDuring: true, otherDuring: true })).length, 0);
    assert.equal((await scenario({ motorBefore: true })).length, 0);
    assert.equal((await scenario({ motorBefore: true, otherDuring: true, disconnected: true })).length, 0);
    console.log('HMI motor silence tests passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

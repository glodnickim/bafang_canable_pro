const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');

async function scenario(mode, options = {}) {
    let now = 0;
    const timers = [];
    const sent = [];
    const calls = [];
    const logs = [];
    const bus = new EventEmitter();
    let updater;
    let attempt = 0;
    let closeCalls = 0;
    let resetCalls = 0;
    let sendsAfterAbort = 0;
    let fenceSettled = false;
    let initDuringFence = false;
    let operationNumber = 1;
    let oldAttempt;
    let releaseOld;
    let releasedOld = false;
    const progressWrites = [];
    const schedule = (ms, fn) => { const timer = { at: now + ms, fn }; timers.push(timer); return timer; };
    const receive = (id, bytes = []) => {
        const data = new DataView(new ArrayBuffer(bytes.length));
        bytes.forEach((v, i) => data.setUint8(i, v));
        bus.emit('raw_frame_received', { can_id: (0x80000000 | id) >>> 0, can_dlc: bytes.length, data });
    };
    bus.isConnected = () => true;
    bus.emergencyResetAdapter = () => {
        resetCalls++;
        logs.push({ message: 'reset called', time: now });
        if (options.throwReset) throw new Error('reset failed');
        if (options.hungReset) return new Promise(() => {});
        return Promise.resolve({ attempted: true, ok: true, error: null });
    };
    bus.close = () => {
        closeCalls++;
        logs.push({ message: 'close called', time: now });
        if (options.racingReadiness && operationNumber === 1) return new Promise(resolve => schedule(6500, () => { fenceSettled = true; resolve(true); }));
        return options.hungClose ? new Promise(() => {}) : Promise.resolve(!options.failedClose);
    };
    if (options.webusbAdapter) {
        bus.canDevice = { gs_usb: options.webusbAdapter };
        const emergencyReset = require('../canbus').emergencyResetAdapter;
        bus.emergencyResetAdapter = async () => {
            resetCalls++;
            const result = await emergencyReset.call(bus);
            options.resetResults.push(result);
            return result;
        };
        bus.close = async () => { closeCalls++; await options.webusbAdapter.close(); return true; };
    }
    bus.sendRawFrame = async (id, data) => {
        if (updater.bootEntryTimedOut) sendsAfterAbort++;
        const frame = { id: parseInt(id, 16) & 0x1fffffff, data, time: now, submittedAt: now, attempt };
        calls.push(frame);
        if (options.lateLoop === 'readiness' && frame.id === 0x05ff3005) {
            return new Promise(() => {});
        }
        if (options.lateLoop === 'readiness' && frame.id !== 0x05ff3005 && frame.id !== 0x05103005) {
            if (attempt === 1) return new Promise(resolve => { releaseOld = resolve; });
            return new Promise(() => {});
        }
        if (frame.id === 0x05ff3005 && !calls.some(f => f !== frame && f.statusFor === attempt)) {
            frame.statusFor = attempt;
            if (options.readyBeforeEntry) receive(0x022a4000);
            if (options.status) {
                const samples = options.samples || Array.from({ length: 20 }, (_, i) => ({ at: i * 300 }));
                for (const sample of samples) schedule((options.statusDelay || 0) + sample.at, () =>
                    receive(sample.id || 0x02f83201, [sample.speed ?? options.speed ?? 0, 0,
                        sample.current ?? options.current ?? 0, 0, 0, 0, 0, 0]));
            }
            if (options.other) receive(0x02ff3000, [0]);
        }
        if (options.lateLoop && frame.id === 0x05ff3005 && options.lateLoop === 'host') {
            if (attempt === 1) return new Promise(resolve => { releaseOld = resolve; });
            return new Promise(() => {});
        }
        if (options.lateLoop && frame.id !== 0x05ff3005 && frame.id !== 0x05103005) {
            return new Promise((resolve, reject) => schedule(attempt === 1 ? 1500 : 4000, () => reject(new Error('readiness failure'))));
        }
        if (frame.id === 0x05103005 && options.throwEntry) throw new Error('entry transport failure');
        if (frame.id === 0x05103005 && options.hungEntry && (!options.racingReadiness || operationNumber === 1)) return new Promise(() => {});
        if (frame.id === 0x05ff3005 && options.hungHost) return new Promise(() => {});
        if (frame.id !== 0x05ff3005 && frame.id !== 0x05103005 && options.hungProbe) return new Promise(() => {});
        if (frame.id !== 0x05ff3005 && frame.id !== 0x05103005 && options.racingReadiness && operationNumber === 1) {
            return new Promise((resolve, reject) => schedule(options.readinessRejectAt ?? 1200, () => { logs.push({ message: 'probe rejected', time: now }); reject(new Error('readiness disconnected')); }));
        }
        if (frame.id === 0x05103005 && options.delayedEntry) {
            schedule(20, () => receive(0x022a4000));
            return new Promise(resolve => schedule(options.delayedEntry, () => { frame.time = now; sent.push(frame); logs.push({ message: 'entry settled', time: now }); resolve(true); }));
        }
        if (frame.id === 0x05103005 && (options.ready || (options.racingReadiness && operationNumber === 2) || (options.retry &&
            calls.filter(f => f.id === 0x05103005 && f.attempt === attempt).length === 3))) receive(0x022a4000);
        sent.push(frame);
        return true;
    };
    const FakeDate = class extends Date { static now() { return now; } };
    const context = {
        module: { exports: {} }, Buffer, DataView, ArrayBuffer, console, performance, process, Date: FakeDate,
        setTimeout: (fn, ms) => schedule(ms, fn),
        clearTimeout: timer => { const index = timers.indexOf(timer); if (index >= 0) timers.splice(index, 1); }, setImmediate,
        require: name => name === './utils' ? {
            ...require('../utils'),
            setupLogger: async () => () => {},
            delay: ms => new Promise(resolve => schedule(ms, resolve)),
            delayu: async () => {},
        } : require(name),
    };
    vm.runInNewContext(fs.readFileSync(require.resolve('../fw-updater'), 'utf8'), context);
    updater = new context.module.exports(bus);
    const originalInit = updater.init.bind(updater);
    updater.init = () => { if (options.lateLoop && attempt === 2 && releaseOld) schedule(100, () => { releasedOld = true; releaseOld(options.lateLoop !== 'readiness'); }); if (resetCalls && !fenceSettled && options.racingReadiness) initDuringFence = true; return originalInit(); };
    updater.logMessage = message => logs.push({ message: String(message), time: now, deadline: updater.readyDeadline });
    if (options.lateLoop === 'progress') {
        updater.ws = { send: message => {
            if (!message.startsWith('FW_UPDATE_PROGRESS:')) return;
            progressWrites.push(attempt);
            if (attempt === 1) return new Promise(resolve => { releaseOld = resolve; });
            return new Promise(() => {});
        } };
    } else updater.emitProgress = options.hungProgress ? async () => new Promise(() => {}) : async () => {};
    updater.raisePriority = () => {};
    updater.restorePriority = () => {};
    updater.dumpFrameTrace = () => {};
    updater.maxUpdateAttempts = options.retry || options.hungEntry || options.lateLoop ? 2 : 1;
    const originalAttempt = updater.runUpdateAttempt.bind(updater);
    updater.runUpdateAttempt = async (...args) => {
        attempt++;
        if (options.lateLoop === 'readiness') schedule(1500, () => args[2].signalTimeout());
        if (options.racingReadiness && operationNumber === 1 && !oldAttempt) oldAttempt = args[2];
        return originalAttempt(...args);
    };
    for (const name of ['send6008Id', 'sendFirstPackage', 'sendFirstChunk', 'sendDataChunks',
        'sendLastPackageAndEndTransfer', 'announceFirmwareUpgradeEnd', 'announceFirmwareUpgradeEndOld']) {
        updater[name] = async () => {
            if (name === 'sendFirstPackage') {
                logs.push({ message: 'transfer reached', time: now });
                sent.push({ id: 0xdead, time: now, attempt });
                if (options.retry && attempt === 1) throw new Error('forced retry');
            }
        };
    }
    let done = false;
    let result;
    const operation = updater.startUpdateProcedure(Buffer.alloc(24), mode).then(value => { result = value; done = true; });
    for (let i = 0; i < 20000 && !done; i++) {
        for (let j = 0; j < 20; j++) await Promise.resolve();
        if (timers.length) {
            timers.sort((a, b) => a.at - b.at);
            const next = timers.shift();
            now = next.at;
            next.fn();
        }
    }
    assert.ok(done, 'operation did not finish');
    await operation;
    let freshResult;
    if (options.racingReadiness) {
        operationNumber = 2;
        updater.setupCunbus();
        schedule(400, () => oldAttempt.signalTimeout());
        done = false;
        const fresh = updater.startUpdateProcedure(Buffer.alloc(24), mode).then(value => { freshResult = value; done = true; });
        for (let i = 0; i < 20000 && !done; i++) {
            for (let j = 0; j < 20; j++) await Promise.resolve();
            if (timers.length) { timers.sort((a, b) => a.at - b.at); const next = timers.shift(); now = next.at; next.fn(); }
        }
        assert.ok(done, 'fresh operation did not finish');
        await fresh;
    }
    return { sent, calls, logs, releasedOld, progressWrites, result, freshResult, attempt, closeCalls, resetCalls, sendsAfterAbort, now, fenceSettled, initDuringFence };
}
const entries = frames => frames.filter(f => f.id === 0x05103005);
const manual = logs => logs.filter(x => x.message.includes('manual entry'));
async function main() {
    // Load the actual browser shim without replacing Node's globals or starting its timers.
    const shimContext = {
        console: { ...console, warn() {} }, TextEncoder, TextDecoder, URL, performance, navigator: { userAgent: 'test' },
        setTimeout, clearTimeout, setInterval() {}, clearInterval() {},
        MessageChannel: class { constructor() { this.port1 = {}; this.port2 = { postMessage() {} }; } },
    };
    vm.runInNewContext(fs.readFileSync(require.resolve('../ui/webusb/node-shim.js'), 'utf8'), shimContext);
    for (const rejects of [true, false]) {
        let resetCalls = 0;
        let closes = 0;
        const device = {
            opened: true,
            async reset() { resetCalls++; if (rejects) throw new Error('USB reset refused'); },
            async close() { closes++; this.opened = false; },
        };
        shimContext.NodeShim.selectDevice(device);
        const adapter = await new (shimContext.NodeShim.require('usb').WebUSB)().requestDevice();
        // The same reset used by gsusb startup remains tolerant of rejection.
        await adapter.reset();
        assert.equal(resetCalls, 1);
        const resetResults = [];
        const outcome = await scenario('CONTROLER', { status: true, hungEntry: true, webusbAdapter: adapter, resetResults });
        assert.equal(resetCalls, 2);
        assert.equal(closes, 1, 'underlying USB close must be attempted');
        assert.equal(outcome.closeCalls, 1);
        assert.equal(resetResults[0].ok, !rejects);
        assert.equal(resetResults[0].error, rejects ? 'USB reset refused' : null);
        assert.ok(outcome.logs.some(x => x.message.includes(rejects ? 'Adapter reset failed - UNPLUG IT NOW' : 'USB reset sent to the adapter.')));
        assert.ok(outcome.logs.some(x => x.message.includes('Unplug the CANable adapter from USB')));
    }
    for (const mode of ['CONTROLER', 'HMI']) {
        const lateReadiness = await scenario(mode, { lateLoop: 'readiness' });
        assert.equal(lateReadiness.attempt, 2);
        assert.ok(lateReadiness.releasedOld, `${mode}: old readiness write must resolve during the second attempt`);
        assert.deepEqual([1, 2].map(n => lateReadiness.calls.filter(f => f.id !== 0x05ff3005 && f.id !== 0x05103005 && f.attempt === n).length), [1, 1], `${mode}: stale readiness helper sent a retry or further probe`);
        for (const lateLoop of ['host', 'progress']) {
            const lateWrite = await scenario(mode, { lateLoop });
            assert.equal(lateWrite.attempt, 2);
            assert.ok(lateWrite.releasedOld, `${mode}: old ${lateLoop} write must resolve during the second attempt`);
            if (lateLoop === 'host') {
                assert.deepEqual([1, 2].map(n => lateWrite.calls.filter(f => f.id === 0x05ff3005 && f.attempt === n).length), [1, 1], `${mode}: stale host loop sent again`);
            } else {
                assert.deepEqual(lateWrite.progressWrites, [1, 2], `${mode}: stale progress loop sent again`);
            }
        }
    }
    const ready = await scenario('CONTROLER', { status: true, ready: true });
    assert.equal(entries(ready.sent).length, 1);
    assert.ok(ready.logs.some(x => x.message === 'transfer reached'));
    assert.equal(manual(ready.logs).length, 0);
    const early = await scenario('CONTROLER', { status: true, readyBeforeEntry: true });
    assert.equal(entries(early.sent).length, 0, 'readiness before entry must prevent a send');
    const delayed = await scenario('CONTROLER', { status: true, delayedEntry: 200 });
    assert.ok(delayed.logs.find(x => x.message === 'transfer reached').time >= delayed.logs.find(x => x.message === 'entry settled').time);
    assert.ok(delayed.sent.indexOf(entries(delayed.sent)[0]) < delayed.sent.findIndex(f => f.id === 0xdead));
    assert.ok(delayed.logs.find(x => x.message === 'transfer reached').time - entries(delayed.calls)[0].submittedAt >= 300);
    assert.ok(delayed.logs.find(x => x.message === 'transfer reached').time - entries(delayed.sent)[0].time >= 300);
    const bounded = await scenario('CONTROLER', { status: true, delayedEntry: 1000 });
    assert.ok(!bounded.logs.some(x => x.message === 'transfer reached'));
    const race = await scenario('CONTROLER', { status: true, hungEntry: true, racingReadiness: true });
    assert.equal(race.attempt, 2, 'one timed-out attempt and one fresh operation');
    assert.ok(race.fenceSettled && !race.initDuringFence, 'no init before fence settles');
    assert.equal(race.result, false);
    assert.equal(race.freshResult, true, 'old attempt signal must not affect the fresh operation');
    assert.ok(race.logs.some(x => x.message.startsWith('Error: The adapter did not confirm sending the motor bootloader request')));
    assert.ok(race.logs.some(x => x.message.includes('Secondary readiness error')));
    assert.ok(race.logs.some(x => x.message === 'transfer reached'), 'fresh operation succeeds');
    for (const hungLoop of [{ hungHost: true }, { hungProgress: true }]) {
        const earlyFailure = await scenario('CONTROLER', { status: true, hungEntry: true, racingReadiness: true, readinessRejectAt: 700, ...hungLoop });
        assert.equal(entries(earlyFailure.calls)[0].submittedAt, 600);
        assert.equal(earlyFailure.logs.find(x => x.message === 'probe rejected').time, 700);
        assert.equal(earlyFailure.logs.find(x => x.message.includes('Unplug the CANable adapter from USB')).time, 900);
        assert.equal(earlyFailure.resetCalls, 1);
        assert.equal(earlyFailure.closeCalls, 1);
        assert.ok(earlyFailure.fenceSettled && !earlyFailure.initDuringFence);
        assert.equal(earlyFailure.result, false);
        assert.ok(earlyFailure.logs.some(x => x.message.startsWith('Error: The adapter did not confirm sending the motor bootloader request')));
    }
    const hung = await scenario('CONTROLER', { status: true, hungEntry: true });
    assert.equal(entries(hung.calls).length, 1, 'hung send must stop further sends');
    assert.equal(hung.attempt, 1, 'timeout must not retry');
    const unplug = hung.logs.find(x => x.message.includes('Unplug the CANable adapter from USB'));
    assert.ok(unplug, 'timeout must report unplug instructions');
    assert.ok(!hung.logs.some(x => x.message === 'transfer reached'));
    assert.ok(!hung.calls.some(f => f.time >= unplug.time && f.id !== 0x05103005), 'no readiness or data sends after timeout');
    const shared = await scenario('CONTROLER', { status: true, hungEntry: true, hungHost: true, hungProbe: true, hungProgress: true });
    const instruction = shared.logs.findIndex(x => x.message.includes('Unplug the CANable adapter from USB'));
    const close = shared.logs.findIndex(x => x.message === 'close called');
    const reset = shared.logs.findIndex(x => x.message === 'reset called');
    assert.ok(instruction >= 0 && instruction < reset && reset < close, 'instruction precedes reset and close');
    assert.equal(shared.resetCalls, 1);
    assert.equal(shared.closeCalls, 1);
    assert.equal(shared.sendsAfterAbort, 0);
    assert.ok(shared.logs.some(x => x.message.includes('USB reset sent to the adapter.')));
    assert.ok(shared.now - shared.logs[instruction].time <= 3500, 'bounded close and drains');
    const closeHung = await scenario('CONTROLER', { status: true, hungEntry: true, hungHost: true, hungProbe: true, hungClose: true });
    assert.equal(closeHung.closeCalls, 1);
    assert.equal(closeHung.sendsAfterAbort, 0);
    assert.ok(closeHung.logs.some(x => x.message.includes('USB reset sent to the adapter.')));
    assert.ok(closeHung.now - closeHung.logs.find(x => x.message.includes('Unplug the CANable')).time <= 9000);
    const closeFailed = await scenario('CONTROLER', { status: true, hungEntry: true, failedClose: true });
    assert.ok(closeFailed.logs.some(x => x.message.includes('USB reset sent to the adapter.')));
    for (const resetFailure of [{ throwReset: true }, { hungReset: true }]) {
        const failed = await scenario('CONTROLER', { status: true, hungEntry: true, hungClose: true, ...resetFailure });
        const warningIndex = failed.logs.findIndex(x => x.message.includes('Unplug the CANable adapter from USB'));
        assert.equal(failed.resetCalls, 1);
        assert.equal(failed.closeCalls, 1);
        assert.ok(failed.logs.findIndex(x => x.message === 'reset called') < failed.logs.findIndex(x => x.message === 'close called'));
        assert.ok(failed.logs.some(x => x.message.includes('Adapter reset failed - UNPLUG IT NOW')));
        assert.equal(failed.sendsAfterAbort, 0);
        assert.ok(failed.now - failed.logs[warningIndex].time <= 10500, 'reset, close and drains are bounded');
    }
    const late = await scenario('CONTROLER', { status: true, statusDelay: 300, ready: true });
    assert.equal(entries(late.sent).length, 1, 'late status must allow entry');
    assert.ok(entries(late.sent)[0].time >= 300);
    assert.equal(manual(late.logs).length, 0);
    const noStatus = await scenario('CONTROLER');
    assert.equal(entries(noStatus.sent).length, 0);
    assert.equal(manual(noStatus.logs).length, 1);
    assert.equal(manual(noStatus.logs)[0].time, 4000);
    const idle = await scenario('CONTROLER', { status: true, current: 40, ready: true });
    assert.equal(entries(idle.sent).length, 1, '0.4 A idle current must allow entry');
    const moving = await scenario('CONTROLER', { status: true, speed: 50 });
    assert.equal(entries(moving.sent).length, 0, 'moving bike must not receive entry');
    assert.equal(manual(moving.logs).length, 1);
    assert.equal(manual(moving.logs)[0].time, 4000);
    const powered = await scenario('CONTROLER', { status: true, current: 150 });
    assert.equal(entries(powered.sent).length, 0);
    assert.equal(manual(powered.logs).length, 1);
    const other = await scenario('CONTROLER', { other: true });
    assert.equal(entries(other.sent).length, 0);
    assert.equal(manual(other.logs).length, 1);
    const two = await scenario('CONTROLER', { status: true, samples: [{ at: 0 }, { at: 600 }] });
    assert.equal(entries(two.sent).length, 0, 'two samples spanning 600 ms are insufficient');
    const gap = await scenario('CONTROLER', { status: true, samples: [{ at: 0 }, { at: 300 }, { at: 3900 }] });
    assert.equal(entries(gap.sent).length, 0, 'gap over 500 ms must restart the stationary run');
    const wrong = await scenario('CONTROLER', { status: true, samples: [
        { at: 0, id: 0x02183201 }, { at: 300, id: 0x02f93201 }, { at: 600, id: 0x02183201 },
    ] });
    assert.equal(entries(wrong.sent).length, 0, 'wrong target or operation must be ignored');
    const splash = await scenario('CONTROLER', { status: true, ready: true, samples: [
        { at: 0, speed: 50 }, { at: 300, speed: 50 }, { at: 600 }, { at: 900 }, { at: 1200 },
    ] });
    assert.equal(entries(splash.sent).length, 1, 'splash followed by stable zeros allows entry');
    const interrupted = await scenario('CONTROLER', { status: true, samples: [
        { at: 0 }, { at: 300 }, { at: 600 }, { at: 700, speed: 50 }, { at: 750 },
        { at: 1050 }, { at: 1350 },
    ] });
    assert.equal(entries(interrupted.sent).length, 1, 'movement between sends stops entry');
    assert.equal(manual(interrupted.logs).length, 1);
    const thrown = await scenario('CONTROLER', { status: true, throwEntry: true });
    assert.equal(entries(thrown.calls).length, 1);
    assert.equal(manual(thrown.logs).length, 1, 'send exception must show manual recovery');
    assert.ok(manual(thrown.logs)[0].deadline - manual(thrown.logs)[0].time >= 15000);
    assert.ok(thrown.logs.some(x => x.time >= manual(thrown.logs)[0].time + 15000), 'update waits for recovery');
    const timeout = await scenario('CONTROLER', { status: true });
    const calls = entries(timeout.sent);
    assert.ok(calls.length > 0 && calls.length <= 3);
    assert.equal(manual(timeout.logs).length, 1);
    const warning = manual(timeout.logs)[0];
    assert.ok(warning.time - calls.at(-1).time >= 4000 && warning.time - calls.at(-1).time <= 4100);
    assert.ok(warning.deadline - warning.time >= 15000);
    const retry = await scenario('CONTROLER', { status: true, retry: true });
    assert.ok(entries(retry.sent).length > 0 && entries(retry.sent).length <= 3, 'operation entry budget');
    assert.equal(manual(retry.logs).length, 1);
    for (const mode of ['HMI', 'DPC18', 'DPE160', 'CONTROLER_OLD']) {
        const result = await scenario(mode, { status: true });
        const frames = result.sent.filter(f => (f.id & 0xffff) === 0x3005);
        assert.ok(frames.length > 0);
        assert.ok(frames.every(f => [31, 3].includes((f.id >>> 19) & 31)), `${mode}: unexpected 3005 target`);
        assert.equal(entries(result.sent).length, 0);
    }
    console.log('Motor update entry tests passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

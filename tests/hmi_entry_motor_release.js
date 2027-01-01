const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

async function run(outages, { motor = true, end = 14000 } = {}) {
    let t = 0, u; const sent = [], delivered = [], queue = [];
    const bus = new EventEmitter(); bus.isConnected = () => true;
    const powered = () => !outages.some(([a,b]) => t >= a && t < b);
    function flush() {
        if (!powered()) return;
        while (queue.length) {
            const f = queue.shift(); delivered.push({ ...f, at: t });
            bus.emit('raw_frame_sent', { can_id: 0x85ff3005 });
        }
    }
    const context = { module: { exports: {} }, Buffer, process, console, setTimeout, clearTimeout,
        performance: { now: () => t }, Date: class extends Date { static now() { return t; } },
        require: name => name === './utils' ? { delay: async () => {
            t += 60; flush();
            if (motor && powered() && t % 120 === 0) { u.controllerFrames++; u.controllerLastSeenAt = t; }
            if (t >= end) u.controllerReady = true;
        } } : require(name) };
    vm.runInNewContext(fs.readFileSync(require.resolve('../fw-updater'), 'utf8'), context);
    u = new context.module.exports(bus); u.setupForHMI(); u.setupCunbus(); u.logMessage = () => {};
    if (motor) { u.controllerFrames = 1; u.controllerLastSeenAt = 0; }
    u.sendRawFrameWithRetry = async (id, data) => { sent.push({ t, data }); queue.push({ t, data }); flush(); return true; };
    await u.announceHostReady(u._attemptGen); u.cleanup();
    return { sent, delivered, u };
}
(async () => {
    for (const ms of [300, 2000, 10000, 60000]) {
        const start = 1200, back = start + ms;
        const r = await run([[start, back]], { motor: false, end: back + 4200 });
        const q = r.sent.filter(f => f.t >= start && f.t < back);
        assert.ok(q.filter(f => f.data === '00').length <= 3);
        const first = r.delivered.find(f => f.at >= back && f.data === '01');
        assert.ok(first && first.at - back < 1550, `release after ${ms} ms outage`);
        const lastZero = r.delivered.filter(f => f.at >= back && f.data === '00' && f.at <= first.at);
        assert.ok(lastZero.length <= 3);
        assert.ok(!r.sent.some(f => f.t > first.at && f.t < first.at + 2900 && f.data === '00'), 'full release window');
        assert.ok(r.sent.some(f => f.t >= first.at + 3000 && f.data === '00'), 'window eventually ends');
    }
    const two = await run([[1200, 3200], [8000, 10000]], { motor: false, end: 14000 });
    for (const back of [3200, 10000]) assert.ok(two.delivered.some(f => f.at >= back && f.at < back + 1550 && f.data === '01'));
    const silent = await run([], { motor: false });
    assert.ok(silent.sent.every(f => f.data === '00'), 'silent factory motor on live bus');
    const returning = await run([[1200, 3200]], { motor: true, end: 5000 });
    assert.ok(returning.sent.some(f => f.t > 3200 && f.t < 4000 && f.data === '00'), 'motor frame ends release early');
    // Readiness timeout: 2.5 min without CAN confirmations stops after 2 min.
    let t = 0, updater; const bus = new EventEmitter(); bus.isConnected = () => true;
    const ctx = { module: { exports: {} }, Buffer, process, console, setTimeout, clearTimeout,
        performance: { now: () => t }, Date: class extends Date { static now() { return t; } },
        require: name => name === './utils' ? { delay: async () => { t += 60; updater.entryPausedMs = t; } } : require(name) };
    vm.runInNewContext(fs.readFileSync(require.resolve('../fw-updater'), 'utf8'), ctx);
    updater = new ctx.module.exports(bus); updater.setupForHMI(); updater.startTime = 0;
    updater.entryUnpoweredSince = 0; updater.firmwareBuffer = Buffer.alloc(4);
    updater.logMessage = () => {}; updater.sendRawFrameWithRetry = async () => true;
    await assert.rejects(updater.checkForControllerReady(updater._attemptGen), /2 minuty.*2 minutes/);
    assert.ok(t >= 120000 && t < 150000);
    // The display is not asked to start while #01 is out, and gets no data before the last #01 has left.
    function make() {
        let now = 0, tick = () => {}; const b = new EventEmitter(); b.isConnected = () => true;
        const c = { module: { exports: {} }, Buffer, process, console, setTimeout, clearTimeout,
            performance: { now: () => now }, Date: class extends Date { static now() { return now; } },
            require: name => name === './utils' ? { delay: async ms => { now += ms; tick(now); } } : require(name) };
        vm.runInNewContext(fs.readFileSync(require.resolve('../fw-updater'), 'utf8'), c);
        const x = new c.module.exports(b); x.setupForHMI(); x.setupCunbus(); x.startTime = 0;
        x.firmwareBuffer = Buffer.alloc(4); x.logMessage = () => {};
        return { x, b, now: () => now, onTick: f => { tick = f; } };
    }
    const a = make(), asked = [];
    a.x.sendRawFrameWithRetry = async () => { asked.push(a.now()); return true; };
    a.x.entryReleaseRemaining = 3000;
    a.onTick(now => {
        if (now >= 3000) a.x.entryReleaseRemaining = 0;
        a.x.entryPending = now >= 3000 && now < 3300 ? [{ at: now, release: true }] : now >= 3300 && now < 3600 ? [{ at: 3000, release: false }] : [];
        if (now >= 4200) a.x.controllerReady = true;
    });
    await a.x.checkForControllerReady(a.x._attemptGen);
    assert.ok(asked.length > 0 && asked[0] >= 3600, `first display request at ${asked[0]} ms`);
    const d = make();
    d.x.entryStartedAt = 0; d.x.entryPending = [{ at: 0, release: true }]; d.x.hostReadyLoop = Promise.resolve();
    d.onTick(now => { if (now === 200) d.b.emit('raw_frame_sent', { can_id: 0x85ff3005 }); });
    await d.x.finishHmiEntry(d.x._attemptGen);
    assert.equal(d.now(), 200, 'transfer waits for the #01 to leave');
    const e = make(); e.x.entryPending = [{ at: 0, release: true }]; e.x.hostReadyLoop = Promise.resolve();
    await assert.rejects(e.x.finishHmiEntry(e.x._attemptGen), /before the transfer/);
    assert.match(fs.readFileSync(require.resolve('../fw-updater'), 'utf8'), /finishHmiEntry\(gen\);\s+this\.logHmiChunkNote/, 'the transfer starts behind the wait');
    console.log('HMI entry: power losses, short queue, restart window, 2-minute limit and silent motor passed');
})().catch(e => { console.error(e); process.exitCode = 1; });

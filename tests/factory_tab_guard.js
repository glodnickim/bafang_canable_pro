// The stock tabs on an eVistDrive controller: every id in the guard exists in the page, the
// reset-to-factory frame is blocked, and the log panel can clear all earlier sessions.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const html = read('ui/index.html');
const guard = read('ui/js/evistdrive/factory-tab-guard.js');
const block = (name) => guard.slice(guard.indexOf(name), guard.indexOf('});', guard.indexOf(name)));
const ids = ['DEAD_FIELDS', 'DEAD_TABLES', 'const RANGES'].flatMap((n) => [...block(n).matchAll(/^ {4}(\w+):/gm)].map((m) => m[1]));
assert.equal(ids.length, 22);
ids.forEach((id) => assert.ok(html.includes(`id="${id}"`), `no #${id} in the page`));

const controller = read('ui/js/tab-controller.js');
const handler = controller.slice(controller.indexOf('calibrateTorqueButton.onclick'), controller.indexOf('controllerClearErrorsButton.onclick'));
for (const [flavor, answer, expected] of [['ebics', true, 0], ['unknown', false, 0], ['factory_bafang', true, 1]]) {
    const sent = [];
    const button = {};
    vm.runInNewContext(`controllerElements.${handler.slice(0, handler.lastIndexOf('};') + 2)}`, {
        controllerElements: { calibrateTorqueButton: button }, state: { controllerFlavor: flavor },
        confirm: () => answer, socket: { send: (m) => sent.push(m) }, addLog() {},
    });
    button.onclick();
    assert.equal(sent.length, expected, `${flavor}/${answer}: sent ${sent}`);
}

// Delete all logs: the running session stays, a locked folder does not stop the others.
const shim = read('ui/webusb/node-shim.js');
const from = shim.indexOf('async function removeLogSession');
const code = shim.slice(from, shim.indexOf('const fsModule', from));
(async () => {
    const dirs = new Map([['now', 1], ['a', 1], ['locked', 1], ['b', 1]]);
    const logStore = { root: {
        async* entries() { for (const name of [...dirs.keys()]) yield [name, { kind: 'directory' }]; },
        async removeEntry(name) { if (name === 'locked') throw new Error('in use'); dirs.delete(name); },
    } };
    const context = { logStore, LOG_SESSION: 'now' };
    vm.runInNewContext(`${code}\nthis.run = removeOldLogSessions;`, context);
    const result = await context.run();
    assert.equal(result.removed, 2);
    assert.deepEqual([...result.failed], ['locked']);
    assert.deepEqual([...dirs.keys()], ['now', 'locked']);
    logStore.root = null;
    assert.equal((await context.run()).removed, 0);
    console.log('Factory tab guard and log clean-up tests passed');
})().catch((error) => { console.error(error); process.exit(1); });

// Render check without a device: static server on the tree + headless Edge over CDP.
// The page is the real UI (WebUSB build, no adapter in a fresh profile, so no USB and no CAN).
// "Supported" is mocked only here, by setting the panel's exported test model.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..', '..');
const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    const server = http.createServer((req, res) => {
        let file = path.join(root, decodeURIComponent(req.url.split('?')[0]));
        if (file.endsWith(path.sep)) file += 'index.html';
        fs.readFile(file, (err, data) => {
            if (err) { res.writeHead(404); res.end(); return; }
            res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
            res.end(data);
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'evd-shot-'));
    const edge = spawn(EDGE, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', 'about:blank']);
    let ws;
    try {
        const portFile = path.join(profile, 'DevToolsActivePort');
        for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(100);
        await sleep(300);
        const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
        const target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page');
        ws = new WebSocket(target.webSocketDebuggerUrl);
        await new Promise((r) => { ws.onopen = r; });
        let id = 0; const waiting = new Map(); const errors = [];
        ws.onmessage = (e) => {
            const m = JSON.parse(e.data);
            if (m.id) { waiting.get(m.id)?.(m); waiting.delete(m.id); }
            else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
            else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value || a.description).join(' '));
        };
        const call = (method, params = {}) => new Promise((r) => { waiting.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
        const run = async (expression) => {
            const m = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
            if (m.result.exceptionDetails) throw new Error(m.result.exceptionDetails.exception.description);
            return m.result.result.value;
        };
        await call('Runtime.enable');
        await call('Page.enable');
        await call('Emulation.setDeviceMetricsOverride', { width: 1100, height: 900, deviceScaleFactor: 1, mobile: false });
        await call('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/ui/` });
        await sleep(4000);

        // The WebUSB worker answers a Boost request only if server.js, the transport and boost-wire.js loaded.
        console.log('worker reply:', await run(`new Promise((resolve) => {
            const s = new WebSocket('ws://x');
            s.addEventListener('message', (e) => { if (String(e.data).includes('v3m_reply')) resolve(String(e.data)); });
            s.addEventListener('open', () => setTimeout(() => s.send('V3M_BOOST_READ#77'), 500));
            setTimeout(() => resolve('NO REPLY'), 8000);
        })`));

        await run(`(async () => {
            window.__p = await import('./js/evistdrive/v3-model-panel.js');
            document.querySelector('.tab-button[data-tab="ebics-profiles"]')?.click();
        })()`);
        const shot = async (name, view, supported, tab = 'ebics-profiles', target = 'evdV3Boost') => {
            await run(`(async () => {
                const m = window.__p._modelForTests;
                const { state } = await import('./js/shared.js');
                if (${supported}) {
                    state.lastControllerP1 = { current_limit: 12, system_voltage: 48 };
                    m.caps = { model: true, modelWritable: true, rider: true, boost: true, persistState: 0 };
                    m.boost = { enabled: true, allModes: false, autoSPlus: true, duration: 30, strength: 20, currentDeciamp: 160 };
                    m.boostBaseline = { ...m.boost, currentDeciamp: 0 };
                    m.boostSaved = true; m.discovered = true;
                }
                window.__p.setProfilesView('${view}');
                document.querySelector('.tab-button[data-tab="${tab}"]')?.click();
            })()`);
            await sleep(500);
            const box = await run(`(() => { const e = document.getElementById('${target}'); e.scrollIntoView();
                const r = e.getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height, shown: r.height > 0 }; })()`);
            if (!box.shown) throw new Error(`${target} is not visible`);
            const png = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: box.x, y: box.y, width: box.width, height: box.height, scale: 1 } });
            fs.writeFileSync(path.join(__dirname, name), Buffer.from(png.result.data, 'base64'));
            console.log(name, Math.round(box.width), Math.round(box.height));
        };
        await shot('boost-simple-greyed.png', 'simple', false);
        await shot('boost-advanced-greyed.png', 'advanced', false);
        await shot('boost-simple-supported.png', 'simple', true);
        await shot('boost-advanced-supported.png', 'advanced', true);
        await shot('limits-boost-current.png', 'simple', true, 'ebics-limits', 'ebicsLimitsElectricalFields');
        // Real page, both modules: the Boost field follows the limit edited right above it, and a file is not the motor.
        const follow = await run(`(async () => {
            const { state } = await import('./js/shared.js');
            const { updateEbicsUI } = await import('./js/evistdrive/index.js');
            const p1 = { current_limit: 12, system_voltage: 48 }, out = [];
            const note = () => out.push(document.getElementById('evdV3BoostExtraNote').textContent);
            const place = () => document.getElementById('evdV3BoostCurrentHost').previousElementSibling;
            state.isCanConnected = true;
            state.lastControllerP1 = { ...p1 };
            updateEbicsUI('controller_params_1'); note();
            const input = place().querySelector('input'); out.push(place().querySelector('label').textContent);
            input.value = '14'; input.dispatchEvent(new Event('change')); note();
            state.lastControllerP1 = { ...p1, current_limit: 13 };
            updateEbicsUI('controller_params_1', { fromFile: true }); note();
            state.lastControllerP1 = { ...p1 };
            updateEbicsUI('controller_params_1'); note();
            // "+1 A" stays 1 A above the limit while the limit is edited, also through the 16 A ceiling and back.
            const m = window.__p._modelForTests, extra = () => document.getElementById('evdV3BoostExtra');
            extra().value = '1'; extra().dispatchEvent(new Event('change')); out.push(String(m.boost.currentDeciamp));
            for (const amps of ['10', '15', '12']) {
                const limit = place().querySelector('input'); limit.value = amps; limit.dispatchEvent(new Event('change'));
                out.push(String(m.boost.currentDeciamp));
            }
            // A new read with another limit: what the field shows then counts, not the choice made before it.
            state.lastControllerP1 = { ...p1, current_limit: 10 };
            updateEbicsUI('controller_params_1'); out.push(extra().value);
            const again = place().querySelector('input'); again.value = '11'; again.dispatchEvent(new Event('change'));
            out.push(extra().value);
            return out;
        })()`);
        console.log(follow.join('\n'));
        const want = [/^Up to 14 A.*allow it\.$/, /Maximum battery current/, /Up to 16 A.*Counted from 14 A.*the motor has 12 A/, /Up to 15 A.*Counted from 13 A.*comes from a file/, /^Up to 14 A.*allow it\.$/, /^130$/, /^110$/, /^159$/, /^130$/, /^2$/, /^2$/];
        if (!want.every((re, i) => re.test(follow[i]))) throw new Error('Boost current does not follow the limit');
        console.log('page errors:', errors.length ? errors : 'none');
    } finally {
        ws?.close(); edge.kill(); server.close();
    }
})().catch((e) => { console.error(e); process.exitCode = 1; });

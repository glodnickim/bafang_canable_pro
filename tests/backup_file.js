// The backup file: both banks, the V3 objects, the old format, and nothing that is not a setting.
const path = require('path');
const { pathToFileURL } = require('url');
let failures = 0;
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` ${detail}`}`); if (!ok) failures++; };
(async () => {
    const B = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'js', 'backup-file.js')).href);
    const store = {};
    const put = (event) => { store[B.eventStoreKey(event)] = event; };
    put({ type: 'controller_bank', data: { bank_index: 0, name: 'a' } });
    put({ type: 'controller_bank', data: { bank_index: 1, name: 'b' } });
    put({ type: 'controller_params_1', data: { current_limit: 15 } });
    put({ type: 'normal_ack', data: 'NORMAL ACK' }); put({ type: 'error_ack', data: 'ERROR ACK' });
    put({ type: 'bank_write_result', data: { success: true } });
    put({ type: 'controller_tuning', data: { parseError: true } });
    const v3 = { levels: [1, 2, 3, 4, 5], rider: { riderStrengthX10kg: 600 } };
    const back = B.parseBackup(JSON.stringify(B.buildBackup(store, v3, '2026-12-16T00:00:00Z')));
    check('both banks kept', back.events['controller_bank:0'].data.name === 'a' && back.events['controller_bank:1'].data.name === 'b');
    check('V3 objects kept', JSON.stringify(back.v3) === JSON.stringify(v3));
    check('acknowledgements and failed reads left out', Object.keys(back.events).length === 3, Object.keys(back.events).join());
    const c = B.backupContents(back);
    check('missing parts named', c.missing.join() === 'ride-feel tuning,speed limit and wheel', c.missing.join());
    const old = B.parseBackup(JSON.stringify({ controller_bank: { type: 'controller_bank', data: { bank_index: 1 } }, error_ack: { type: 'error_ack', data: 'x' } }));
    check('old file still loads, one bank reported missing', !!old.events.controller_bank && !old.events.error_ack && B.backupContents(old).missing.includes('profile bank 1') && old.v3 === null);
    check('Boost is optional: a file without it misses nothing more', !c.missing.includes('V3 Boost') && !c.present.includes('V3 Boost'));
    const withBoost = B.parseBackup(JSON.stringify(B.buildBackup(store, { ...v3, boost: { duration: 30 } }, '2026-12-22T00:00:00Z')));
    check('Boost kept in the file and listed', withBoost.v3.boost.duration === 30 && B.backupContents(withBoost).present.includes('V3 Boost'));
    for (const bad of ['x', '[]', '{}', '{"format":"evd-canable-backup","version":3}']) {
        let threw = false; try { B.parseBackup(bad); } catch { threw = true; }
        check(`rejected: ${bad}`, threw);
    }
    check('reads and writes from every tab block loading a file', ['READ:2:96:17', 'READ_BANK:0', 'READ_TUNING', 'WRITE_LONG_SPEED:{}', 'SAVE_BANKS', 'V3M_CAPS#1'].every(B.expectsSettingsAnswer));
    check('polling and interface messages do not', !['READ_DIAG', 'GET_CAN_INTERFACE_STATUS', 'SNIFFER_START', 'QS1_REFRESH'].some(B.expectsSettingsAnswer));
    const waits = ['common', 'detection', 'fw126-test'].flatMap((name) => [...require('fs')
        .readFileSync(path.join(__dirname, '..', 'ui', 'js', 'evistdrive', `${name}.js`), 'utf8').matchAll(/_TIMEOUT_MS = (\d+)/g)].map((m) => Number(m[1])));
    check('quiet time is longer than any single wait', waits.length >= 3 && waits.every((ms) => ms < B.BIKE_QUIET_MS), waits.join());

    const P = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'js', 'evistdrive', 'v3-model-protocol.js')).href);
    let listener; const sent = [];
    const transport = P.createSocketTransport({ addEventListener: (_, fn) => { listener = fn; }, send: (t) => sent.push(t) }, { timeoutMs: 60 });
    const answered = transport.caps();
    const during = P.v3AnswerPending();
    listener({ data: JSON.stringify({ type: 'v3m_reply', id: 1, ok: true, hex: '00' }) });
    await answered;
    check('a V3 request counts as pending until its reply', during && !P.v3AnswerPending());
    const lost = transport.caps(); const duringLost = P.v3AnswerPending(); await lost;
    check('... or until it times out', duringLost && !P.v3AnswerPending());
    if (failures) { console.error(`backup_file: ${failures} failure(s)`); process.exitCode = 1; } else console.log('backup_file: all checks passed');
})().catch((e) => { console.error(e); process.exitCode = 1; });

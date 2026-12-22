// backup-file.js — the backup file format. Pure, tested in tests/backup_file.js.
//
// Version 1 was the bare event store: one event per type, so reading both profile banks kept only
// the second, and the V3 levels and rider settings, which travel outside the event stream, were
// missing. Version 2 keys banks by number and carries the V3 objects. Version 1 still loads.

export const BACKUP_FORMAT = 'evd-canable-backup';

// Answers to requests are not settings; replaying them would show old acknowledgements as new.
const NOT_A_SETTING = /(_ack|_result)$/;

export function eventStoreKey(event) {
    const bank = event?.type === 'controller_bank' ? event.data?.bank_index : undefined;
    return bank === undefined ? event.type : `${event.type}:${bank}`;
}

/** How long after the last exchange with the bike an answer may still be on its way. Longer than
 *  any single wait in the app (5 s for a bank), so a running sequence never looks finished. V3
 *  requests wait longer and are tracked one by one instead: v3AnswerPending(). */
export const BIKE_QUIET_MS = 6000;

/** Messages whose answer fills the settings a backup file also fills. READ_DIAG does not, and it is
 *  polled all the time. */
export const expectsSettingsAnswer = (message) => typeof message === 'string'
    && /^(READ|WRITE|SAVE|SET|V3M)_?/.test(message) && !message.startsWith('READ_DIAG');

const keepEvents = (events) => Object.fromEntries(Object.entries(events || {})
    .filter(([, event]) => event && typeof event.type === 'string' && !NOT_A_SETTING.test(event.type) && !event.data?.parseError));

/** v3 = { levels, rider, boost? } as read from the bike; either may be null. */
export function buildBackup(events, v3, savedAt) {
    return { format: BACKUP_FORMAT, version: 2, savedAt, events: keepEvents(events), v3: v3 || null };
}

/** Returns { events, v3 }; throws with a readable reason for anything that is not a backup. */
export function parseBackup(text) {
    let data;
    try { data = JSON.parse(text); } catch { throw new Error('This is not a valid JSON file.'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('This is not a Canable backup file.');
    if (data.format === BACKUP_FORMAT) {
        if (data.version !== 2) throw new Error(`Unknown backup version: ${data.version}.`);
        return { events: keepEvents(data.events), v3: data.v3 || null };
    }
    const events = keepEvents(data);
    if (!Object.keys(events).length) throw new Error('This is not a Canable backup file.');
    return { events, v3: null };
}

/** What the rider would expect in a settings backup, split into present and missing. */
export function backupContents({ events, v3 }) {
    const parts = [
        ['profile bank 1', !!events['controller_bank:0'] || events.controller_bank?.data?.bank_index === 0],
        ['profile bank 2', !!events['controller_bank:1'] || events.controller_bank?.data?.bank_index === 1],
        ['ride-feel tuning', !!events.controller_tuning],
        ['limits and system', !!events.controller_params_1],
        ['speed limit and wheel', !!events.controller_speed_params],
        ['V3 levels', !!v3?.levels],
        ['V3 rider', !!v3?.rider],
    ];
    // Boost is optional: files and firmware without it are complete, so it is never "missing".
    if (v3?.boost) parts.push(['V3 Boost', true]);
    return { present: parts.filter(([, has]) => has).map(([name]) => name), missing: parts.filter(([, has]) => !has).map(([name]) => name) };
}

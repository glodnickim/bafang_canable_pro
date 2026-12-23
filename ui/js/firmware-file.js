// firmware-file.js — ES Module
// Which device a Bafang firmware file is for. Byte 2 of the file header is 0x80 + the CAN device
// number the updater addresses: 2 = motor controller, 3 = display. The same in every stock motor
// and display file we have and in the eVistDrive ones; older files (0x01) do not say.
// fw-updater.js refuses a file for the other device by the same rule (tests compare the two).
export const HEADER_BYTES = 16;

/** 'motor', 'hmi' or null when the header does not say. */
export function firmwareFileKind(bytes) {
    if (!bytes || bytes.length < HEADER_BYTES) return null;
    return { 0x82: 'motor', 0x83: 'hmi' }[bytes[2]] ?? null;
}

/** The device a "Mode" option flashes. */
export const modeKind = (mode) => (!mode ? null : String(mode).startsWith('CONTROLER') ? 'motor' : 'hmi');

/** The mode to preselect: a mode already chosen for the same device stays. */
export function modeForKind(kind, current) {
    if (!kind || modeKind(current) === kind) return current;
    return kind === 'hmi' ? 'HMI' : 'CONTROLER';
}

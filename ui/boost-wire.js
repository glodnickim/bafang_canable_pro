// Shared by the browser module and the CommonJS server. CRC-8/SMBUS.
(function (root) {
    function crc8Smbus(bytes) {
        let crc = 0;
        for (const byte of bytes) {
            crc ^= byte;
            for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 0x80) ? 0x07 : 0)) & 0xff;
        }
        return crc;
    }
    root.evistBoostCrc8 = crc8Smbus;
    if (typeof module !== 'undefined') module.exports = crc8Smbus;
})(globalThis);

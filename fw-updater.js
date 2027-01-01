const { setupLogger, formatRawCanFrameData, delay,delayu } = require('./utils');
const { monitorEventLoopDelay, PerformanceObserver } = require('perf_hooks');
const os = require('node:os');
// --- Configuration Constants ---
const CHUNK_SIZE = 8; // Bytes per chunk
const HEADER_SIZE = 16; // The first 16 hex bytes to be excluded from the data transfer
const delayMs = 2; // Delay between steps (milliseconds, adjust if needed)
const delayUs = 300; // Extra delay between chunks (microseconds, adjust if needed)
const MOTOR_STATIONARY_CURRENT_LIMIT_A = 1.0;
const MOTOR_STATUS_WAIT_MS = 4000;
const MOTOR_STATIONARY_MAX_GAP_MS = 500;
const HMI_MOTOR_OBSERVATION_MS = 15000;
const HMI_RESTART_WAIT_MS = 15000;
// End of a display update. The bootloader decides within 1550 ms of a start; the motor
// repeats 0x3202 every 100 ms and a sent frame is normally confirmed within a few ms.
const NODE_LOST_MS = 500;
const HMI_ENTRY_RELEASE_MS = 3000;
const HMI_ENTRY_QUIET_MS = 120; // no echo this long: the bike has no power
const HOLD_TAIL_MS = 1000;
const LOOP_STALL_MS = 1000; // a pass this late means the program was paused: only #01 after it
const RELEASE_WAIT_MS = 120000;
const RELEASE_AFTER_POWER_MS = 10000;
const MOTOR_ENTRY_SEND_TIMEOUT_MS = 300;
const MOTOR_ENTRY_DRAIN_TIMEOUT_MS = 500;
// Every other frame: USB normally takes it within milliseconds.
const USB_WRITE_TIMEOUT_MS = 5000;
const USB_WATCH_TICK_MS = 500; // one shared timer: a timer per chunk would slow the data phase
// The only advice after a failed display update; every other HMI message gives just the cause.
const HMI_RETRY_ADVICE = 'Najpierw odłącz CANable od USB, potem wyłącz i włącz rower, podłącz CANable i wgraj od nowa / First unplug CANable from USB, then power the bike off and on, reconnect CANable and retry the update.';
const HMI_STUCK_WRITE_ERROR = 'The adapter did not finish sending a frame within 5 s, so the update was stopped.';
const STUCK_WRITE_ERROR = 'The adapter did not finish sending a frame within 5 s, so the update was stopped. Unplug the CANable adapter from USB, plug it in again, then start the update again.';
const monotonic = () => (typeof performance === 'object' ? performance : Date).now();
const MOTOR_ENTRY_TIMEOUT_ERROR = 'The adapter did not confirm sending the motor bootloader request. Unplug the CANable adapter from USB, which discards anything it still holds, plug it in again, then retry. To enter manually, switch the bike off and on during step 1.';

async function boundedWait(promise, ms) {
    let timer;
    try {
        return await Promise.race([promise.then(() => true), new Promise(resolve => {
            timer = setTimeout(() => resolve(false), ms);
        })]);
    } finally {
        clearTimeout(timer);
    }
}

class FwUpdater {

    constructor(canbus, ws=null){
        this.canbus = canbus;
        this.ws = ws;
        this._attemptGen = 0;
        this.bootEntryAttempts = 0;
        this.manualEntryShown = false;
        this.pendingWrites = new Set(); // frames USB has not finished, across attempts
        this.init()
        this.setupCunbus()
        this.delayUs = delayUs;
        this.rateReportEvery = 4096; // Chunks between throughput reports
        this.maxBlockResends = 0;    // In-place block resend: measured as useless, kept as a knob
        // A device that rejected a block stays latched until it is restarted by hand, and
        // no CAN command is known to clear it - 5F83501 was tried and only froze it harder,
        // to the point of needing the battery pulled. Retrying in software can only waste
        // time, so leave this at 1 unless a real reset is ever found.
        this.maxUpdateAttempts = 1;
        this.maxTotalResends = 200;  // Backstop across the whole transfer
        // Pace on transmit confirmations instead of a fixed delay: delayu() is a busy
        // wait that pegs a core for the whole transfer, and the right rate is whatever
        // the wire does, not a number we guess. 0 falls back to the old delayUs pacing.
        this.maxInFlight = 4;
        this.echoWaitMs = 5;         // Echoes can be dropped; do not wait forever
        // Deliberately stall mid-block to test whether a transmit gap is what gets a
        // block rejected, instead of waiting for a random failure. Set via env so no
        // code or UI change is needed: FW_DEBUG_STALL_MS=60 [FW_DEBUG_STALL_CHUNK=5000]
        this.debugStallMs = Number(process.env.FW_DEBUG_STALL_MS) || 0;
        this.debugStallAtChunk = Number(process.env.FW_DEBUG_STALL_CHUNK) || 5000;
    }
    init(){
        this.motorStatusAt = null;
        this.lastBootEntrySentAt = null;
        this.bootEntryAborted = false;
        this.bootEntryTimedOut = false;
        this.hmiFailureTold = null;  // cause and advice shown after a failed display update
        this.stuckError = null;       // set when a frame did not leave within USB_WRITE_TIMEOUT_MS
        this.imageAccepted = false;   // the device took the whole image; only the ending is left
        this.motorSpeed = null;
        this.motorCurrent = null;
        this.stationaryCount = 0;
        this.stationarySince = null;
        this.nonStationaryCount = 0;
        this.firmwareBuffer = null; // Buffer to hold the firmware file content
        this.FIRMWARE_FILE_SIZE = 0; // Will be set after reading the file
        this.NUM_CHUNKS = 0;         // Will be calculated after reading the file
        this.controllerReady =      false; // Flag to track if controler is ready for update
        this.commnad6008ack =    false; // Flag to track if 6008 ACK was received
        this.updateProcessStarted = false; // Flag to track if the update process has started
        this.lastChunkConfirmed =   false; // Flag to track if the last chunk has been confirmed
        this.lastChunkAckData = null;      // status bytes carried by the final ACK
        this.lastChunkAckDlc = 0;
        this.finalAckAt = null;
        this.firstChunkACK =        false;
        this.lastChunkId = null; // Will be set after the last chunk number is calculated
        this.timeout = 15000; // 15 seconds timeout;
        this.startTime = Date.now();
        this.readyDeadline = this.startTime + this.timeout;
        this.progress = 0; // procentage
        this.end = false;
        this.lastChunkSendIndex = -1;
        this.transferError = null; // Set when the device answers with a 2B (error) frame
        // 0 keeps the original end-of-update timing. Only modes with a capture to
        // copy from should raise it - see announceFirmwareUpgradeEnd().
        this.upgradeEndHoldMs = 0;
        this.upgradeEndKeepaliveMs = 60;
        this.lastAckWriteAddress = null; // Flash offset reported by the last block ACK
        this.echoCount = 0;              // Frames the adapter confirms it transmitted
        this.errorFrameCount = 0;        // CAN controller/bus error reports
        this.echoWaiter = null;          // Resolves the in-flight window wait
        this.lastComplaintChunk = null;  // Chunk the device named when refusing a block
        this.chunkEchoPending = null;
        this.chunkEchoTimeoutMs = 1000;
        this.strictChunkEcho = false;
        this.requireFourByteFinalAck = false;
        this.hmiPendingEchoes = new Map();
        this.hmiWriteError = null;
        this.hmiSendWindow = 2;
        this.frameTrace = new Array(768);
        this.frameTraceNext = 0;
        this.frameTraceCount = 0;
        this.lastErrorFrameId = 0;
        this.dataPhaseStarted = false;   // set once the first data chunk is about to go out
        this.otherNodeFrames = 0;        // received non-motor, non-host frames
        this.controllerFrames = 0;       // frames whose source is the motor controller (node 2)
        this.hmiFrames = 0;              // frames from the display (node 3)
        this.addressedBootEntry = false;
        this.controllerLastSeenAt = null;
        this.hmiEntryLossFrames = null;
        this.entryPending = [];
        this.entryLastEcho = null;
        this.entryStartedAt = null;
        this.entryUnpoweredSince = null;
        this.entryPausedMs = 0;
        this.entryClockAt = null;
        this.entryReleaseRemaining = 0;
        this.holdSentAt = null;          // oldest end-phase frame nobody has confirmed yet
        this.holdBusLost = false;        // nobody confirmed for NODE_LOST_MS: the bike lost power
        this.holdBusBackAt = null;
        this.leadingIdNum = "8"; // The leading number for the ID, e.g., 8 for 82F83200
        this.chunksACKObject = {}; // Object to track ACKs for each 
        this.chunksACKObjectplus1 = {}; //
        this.deviceId = '2'; //Controler
        this.indexAckCheckFct = (i) => (i - 1) % 256 === 0 && i!==2;
        this.doWhileAckCheckFct = (i) => this.chunksACKObjectplus1[i];
        this.startSendChunkIndex = 2;
        this.chunk0Prefix = '4';
        this.chunkNPrefix = '5';
        this.chunkEndPrefix = '6';
    }
    setupForNewMotor(){
        this.addressedBootEntry = true;
        this.readyIdSent =       '5114000'; 
        this.readyIdAck =        '22A4000'; 
        this.firstPackageId =    '5104001'; 
        this.firstPackageIdAck = '22A4001';
        this.id6008 =            '5116008';
    }
    setupForOldMotor(){
        this.readyIdSent =       '5112000';
        this.readyIdAck =        '22A2000';
        this.firstPackageId =    '5142001';
        this.firstPackageIdAck = '22A2001';
        this.startSendChunkIndex = 0;
        this.indexAckCheckFct = (i) => true;
        this.doWhileAckCheckFct = (i) => this.chunksACKObject[i];
    }
    setupForHMI(){
        this.deviceId = '3'; //HMI
        // USB completion is not CAN completion. Track each frame in a bounded
        // window; drain all echoes at block boundaries and before the final frame.
        this.strictChunkEcho = true;
        this.maxInFlight = this.hmiSendWindow;
        this.requireFourByteFinalAck = true; // DPC245 capture; other displays have no capture
        this.upgradeEndHoldMs = 34000; // Successful BESST capture, 2026-09-14
        this.indexAckCheckFct = (i) => (i - 1) % 256 === 0 && i!==2;
        this.chunk0Prefix = 'C';
        this.chunkNPrefix = 'D';
        this.chunkEndPrefix = 'E';
        this.readyIdSent =       '5194000'; 
        this.readyIdAck =        '32A4000'; 
        this.firstPackageId =    '5184001'; 
        this.firstPackageIdAck = '32A4001';
        this.id6008 =            '5196008';
    }
    setupForDPC18(){
        this.setupForHMI();
        this.requireFourByteFinalAck = false;
        this.indexAckCheckFct = (i) => (i - 1) % 4096 === 0 && i!==2;
    }
    setupForDPE160(){
        this.setupForHMI();
        this.requireFourByteFinalAck = false;
        this.indexAckCheckFct = (i) => ((i - 1) % 256 === 0 && i!==2) || (i + 127) % 256 === 0;
    }
    setupForHubControler(){
        this.setupForNewMotor();
        this.indexAckCheckFct = (i) => (i % 256 === 0 && i!==2) || (i + 128) % 256 === 0;
        this.doWhileAckCheckFct = (i) => this.chunksACKObject[i];
    }
    overallProgress(){
        let progress = this.progress+this.controllerReady+this.updateProcessStarted+this.lastChunkConfirmed+this.end-4;
        if(progress < 0)
            return 0;
        else 
            return progress;
    }
    logMessage(message, type = 'INFO',sendOverWS = true) {
        try {
            const timestamp = new Date().toLocaleTimeString();
            if(sendOverWS)
                console.log(`[${timestamp}] [${type}] ${message}`);
            this.logToFile(`[${timestamp}]\t[${type}]\t${message}`);
            if(sendOverWS && this.ws){
                this.ws.send(`FW_UPDATE_LOG:[${type}] ${message}`);
            }
        }catch( e ) {
            console.log(e, 'ERROR');
        }
    }
    initFile(fileBuffer){
        this.firmwareBuffer = fileBuffer;
        this.FIRMWARE_FILE_SIZE = this.firmwareBuffer.length;
        const dataLength = Math.max(0, this.FIRMWARE_FILE_SIZE - HEADER_SIZE);
        // const maxValue = (2 ** (3 * 8)) - 1; 
        // if (dataLength < 0 || dataLength > maxValue) { 
        //     throw `File is to big ...`;
        // } 
        this.NUM_CHUNKS = Math.ceil(dataLength / CHUNK_SIZE);
        // The chunk number is four hex digits inside the frame ID, so numbering wraps
        // above 65535 chunks (= 524 288 B of payload) and the tail of the image would
        // silently overwrite its beginning. DPC245 (486 664 B / 60 833 chunks) fits.
        if (this.NUM_CHUNKS > 0xFFFF) {
            throw `Firmware file too large for this protocol: ${this.NUM_CHUNKS} chunks, `
                + `maximum is 65535 (${0xFFFF * CHUNK_SIZE + HEADER_SIZE} bytes).`;
        }
        this.logMessage(`Firmware file loaded. Size: ${this.FIRMWARE_FILE_SIZE} bytes. Data chunks to send: ${this.NUM_CHUNKS}`, 'INFO');
        const fileHeaderData = Array.from(this.firmwareBuffer.slice(0, 15)).map(byte =>byte.toString(16).padStart(2, '0').toUpperCase()).join(' ');
        this.logMessage(`File header data: ${fileHeaderData}`, 'INFO');
    }
    setupCunbus(){
        // Kept in fields so cleanup() can remove them. As inline arrows they could never be
        // taken off again, so every flash attempt left more listeners on the canbus
        // singleton for the lifetime of the process — after three attempts every CAN frame
        // from the bike ran three (or more) dead closures. logger.js, sniffer.js and
        // debug-logger-cli.js all pair on() with removeListener(); this was the exception.
        //
        // The adapter reports "ok" for a USB write even when it cannot put the frame on
        // the bus - measured: 1500 writes accepted, 3 frames actually transmitted. The
        // echo is the only real confirmation, so count them and compare per block.
        this.onRawFrameSent = (frame) => {
            this.recordFrameTrace('TX-ECHO', frame);
            const id = (frame.can_id >>> 0).toString(16).toUpperCase();
            if (this.entryStartedAt !== null && id === `${this.leadingIdNum}5FF3005`) {
                if (this.entryPending.length) {
                    this.entryPending.shift();
                    this.entryLastEcho = Date.now();
                }
            }
            if (id.startsWith(`${this.leadingIdNum}51${this.chunkNPrefix}`)) this.echoCount++;
            const pending = this.chunkEchoPending;
            if (pending && id === pending.id) pending.confirmed = true;
            const queued = this.hmiPendingEchoes.get(id);
            if (queued) {
                queued.echo = true;
                if (queued.usbDone) this.hmiPendingEchoes.delete(id);
            }
            if (this.holdSentAt !== null && id === `${this.leadingIdNum}5FF3005`) {
                if (performance.now() - this.holdSentAt > NODE_LOST_MS) this.holdBusLost = true;
                if (this.holdBusLost && this.holdBusBackAt === null) this.holdBusBackAt = performance.now();
                this.holdSentAt = null;
            }
            if (this.echoWaiter) this.echoWaiter();
        };
        this.onRawFrameError = (frame) => {
            this.recordFrameTrace('CAN-ERROR', frame);
            this.errorFrameCount++;
            this.lastErrorFrameId = frame.can_id;
            if (this.errorFrameCount <= 3) {
                const { dataHex } = formatRawCanFrameData(frame);
                this.logMessage(`CAN error ID:0x${frame.can_id.toString(16)} Data:${dataHex} decoded:${JSON.stringify(frame.errors || {})}`, 'WARN');
            }
        };
        this.onRawFrame = (rawFrame) => {
            if(this.end)
                return;
            this.recordFrameTrace('RX', rawFrame);
            const { idHex, dataHex, dlc, timestamp } = formatRawCanFrameData(rawFrame);
            if (idHex === "INVALID") {
                console.warn("Received invalid frame object, skipping.");
                return;
            }
            // The adapter echoes back everything we transmit, so this handler runs
            // once per sent chunk too. Nothing we wait for comes from ourselves, and
            // skipping the echo early avoids tens of thousands of needless string
            // builds during a transfer.
            if(idHex.startsWith(this.leadingIdNum + '5'))
                return;
            // What the device sends is sparse (a few hundred frames per update),
            // so recording all of it costs nothing and shows what we ignore.
            this.logMessage(`RX ${idHex} DLC:${dlc} Data:${dataHex}`, 'RX', false);
            const efid = rawFrame.can_id & 0x1FFFFFFF;
            const source = (efid >>> 24) & 0x1F;
            if (source === 3 && dlc > 0) this.hmiFrames++;
            if (source !== 2 && source !== 5) this.otherNodeFrames++;
            if (source === 2) {
                this.controllerFrames++;
                this.controllerLastSeenAt = Date.now();
                // Realtime 1: bafang-parser.js package1, speed and current in bytes 0..3.
                if (efid === 0x02F83201 && dlc === 8 && rawFrame.data.byteLength >= 8) {
                    this.motorSpeed = rawFrame.data.getUint16(0, true) / 100;
                    this.motorCurrent = rawFrame.data.getUint16(2, true) / 100;
                    const previousStatusAt = this.motorStatusAt;
                    this.motorStatusAt = Date.now();
                    if (this.motorSpeed === 0 && this.motorCurrent < MOTOR_STATIONARY_CURRENT_LIMIT_A) {
                        if (previousStatusAt !== null && this.motorStatusAt - previousStatusAt > MOTOR_STATIONARY_MAX_GAP_MS)
                            this.stationaryCount = 0;
                        if (this.stationaryCount === 0) this.stationarySince = this.motorStatusAt;
                        this.stationaryCount++;
                    } else {
                        this.stationaryCount = 0;
                        this.stationarySince = null;
                        this.nonStationaryCount++;
                    }
                }
            }
            // 13FF3000 is what the DPC245 bootloader sends when it starts: zero once on entry,
            // then its elapsed milliseconds every 10 s (captures 2026-10-08 and 2026-10-09).
            // Zero again after the data phase began means the display restarted - lost power
            // or reset - and everything it had taken is gone. Waiting out the ACK timeout
            // would only hide that behind a generic "Timeout reached".
            if (this.strictChunkEcho && this.dataPhaseStarted && efid === 0x13FF3000
                && /^[0 ]*$/.test(dataHex) && !this.transferError) {
                this.transferError = `HMI restarted during the transfer (bootloader start frame 13FF3000 `
                    + `after chunk 0x${this.formatChunkNumber(Math.max(0, this.lastChunkSendIndex))}).`
                    + this.controllerResetHint(Math.max(0, this.lastChunkSendIndex - 255), this.lastChunkSendIndex);
            }
            // 2B (rather than 2A) is the device reporting a problem. Without this we
            // would sit in a wait loop until its timeout with no idea why.
            if(idHex.includes(`${this.deviceId}2B`)){
                this.transferError = `Device reported an error: ID:${idHex} Data:${dataHex}`;
                this.logMessage(this.transferError, 'ERROR');
            }
            if(idHex.includes(this.readyIdAck)){
                this.controllerReady = true;
            }
            if(idHex.includes(this.firstPackageIdAck)){
                this.updateProcessStarted = true;
            }
            if(idHex.includes(`${this.deviceId}2A${this.formatChunkNumber(this.NUM_CHUNKS)}`) || idHex.includes(`${this.deviceId}2A${this.formatChunkNumber(this.NUM_CHUNKS-1)}`)){
                // The final ACK carries status bytes (DLC 4 on DPC245, all zero on a good
                // flash) where the block ACKs carry none. It is the only completeness
                // signal this protocol has, so keep it instead of only raising the flag.
                this.lastChunkAckData = dataHex;
                this.lastChunkAckDlc = dlc;
                this.finalAckAt = performance.now();
                this.lastChunkConfirmed = true;
            }
            if(idHex.includes(`${this.deviceId}2A6008`)){
                this.commnad6008ack = true;
            }
            if(this.lastChunkSendIndex >= 0 && idHex.includes(`${this.deviceId}2A${this.formatChunkNumber(this.lastChunkSendIndex)}`)){
                this.chunksACKObject[this.lastChunkSendIndex] = true; // Mark this chunk as acknowledged
            }
            // Any other numbered report from the device during the data phase is it
            // naming the chunk it took issue with - the only clue to where in the block
            // things went wrong, and worth comparing against where our worst stall was.
            if(this.lastChunkSendIndex >= 0 && dlc === 8
               && idHex.includes(`${this.deviceId}2A`)
               && !idHex.includes(`${this.deviceId}2A${this.formatChunkNumber(this.lastChunkSendIndex+1)}`)
               && !idHex.includes(`${this.deviceId}2A4001`) && !idHex.includes(`${this.deviceId}2A6008`)){
                this.lastComplaintChunk = parseInt(idHex.slice(-4), 16);
            }
            if(this.lastChunkSendIndex >= 0 && idHex.includes(`${this.deviceId}2A${this.formatChunkNumber(this.lastChunkSendIndex+1)}`)){
                this.chunksACKObjectplus1[this.lastChunkSendIndex] = true; // Mark this chunk as acknowledged
                // The first four payload bytes are how far the device has actually
                // written, and it always equals chunkNumber * 8 on a healthy transfer.
                // Anything less means it dropped what we sent and is waiting there.
                this.lastAckWriteAddress = this.parseWriteAddress(dataHex);
            }
            if(idHex.includes(`${this.deviceId}2A0002`)){
                this.firstChunkACK = true;
            }
        };
        this.canbus.on('raw_frame_sent', this.onRawFrameSent);
        this.canbus.on('raw_frame_error', this.onRawFrameError);
        this.canbus.on('raw_frame_received', this.onRawFrame);
    }

    // HMI data frames carry the chunk number where other frames carry a command, so chunk
    // 0x3005 goes out as 051D3005 - command 0x3005 addressed to node 3. eVistDrive controller
    // firmware with the FW-132 rule restarts on any 0x3005 not addressed to broadcast, and its
    // restart drops the display supply (2026-10-08 trace: controller silent 1.28 s, then the
    // display came back in its bootloader). BESST did not hit it because no controller was
    // talking on the bus in its capture. Returns '' when the hint does not apply.
    controllerResetHint(firstChunk, lastChunk) {
        if (!this.controllerFrames || firstChunk > 0x3005 || lastChunk < 0x3005) return '';
        const silentMs = this.controllerLastSeenAt === null ? null : Date.now() - this.controllerLastSeenAt;
        return ' Likely cause: the motor controller is on this bus and this block contains chunk 0x3005 '
            + '(frame 051D3005); controller firmware that restarts on an addressed 0x3005 resets there '
            + 'and cuts the display supply'
            + (silentMs !== null && silentMs > 500 ? ` (controller silent for the last ${silentMs} ms)` : '')
            + '. Fix the controller firmware (honour 0x3005 only when addressed to node 2) '
            + 'before flashing the display with the controller connected.';
    }

    recordFrameTrace(direction, frame) {
        // Keep the bounded trace in RAM; format/write only after a failed attempt.
        // GSUsb creates a separate CanFrame for each received frame.
        this.frameTrace[this.frameTraceNext] = {
            direction, frame, hostNs: process.hrtime.bigint(),
            chunk: this.lastChunkSendIndex,
        };
        this.frameTraceNext = (this.frameTraceNext + 1) % this.frameTrace.length;
        this.frameTraceCount = Math.min(this.frameTraceCount + 1, this.frameTrace.length);
    }
    dumpFrameTrace() {
        const start = (this.frameTraceNext - this.frameTraceCount + this.frameTrace.length) % this.frameTrace.length;
        const origin = this.frameTrace[start]?.hostNs;
        this.logMessage(`Failure trace: last ${this.frameTraceCount} CAN events; host relative us and adapter timestamps follow in the log file.`, 'INFO');
        for (let i = 0; i < this.frameTraceCount; i++) {
            const e = this.frameTrace[(start + i) % this.frameTrace.length];
            const { idHex, dataHex, dlc } = formatRawCanFrameData(e.frame);
            this.logMessage(`host_us=${(e.hostNs - origin) / 1000n} adapter_us=${e.frame.timestamp_us ?? 'unknown'} ${e.direction} ${idHex} DLC:${dlc} Data:${dataHex} host_chunk=${e.chunk}`, 'TRACE', false);
        }
    }

    // Called when the procedure ends, however it ended. Without this the updater stays
    // attached to the frame stream forever.
    cleanup(){
        if (this.onRawFrame) {
            this.canbus.removeListener('raw_frame_received', this.onRawFrame);
            this.onRawFrame = null;
        }
        if (this.onRawFrameSent) {
            this.canbus.removeListener('raw_frame_sent', this.onRawFrameSent);
            this.onRawFrameSent = null;
        }
        if (this.onRawFrameError) {
            this.canbus.removeListener('raw_frame_error', this.onRawFrameError);
            this.onRawFrameError = null;
        }
    }
    async waitForHmiWindow(limit) {
        if (this.hmiWriteError) throw this.hmiWriteError;
        while (this.hmiPendingEchoes.size >= limit) {
            if (!this.canbus.isConnected()) throw new Error('CAN link lost while draining HMI transmit window.');
            for (const [id, entry] of this.hmiPendingEchoes) {
                if (Date.now() >= entry.deadline) throw new Error(`No USB/CAN completion for HMI frame ${id}; update stopped with an incomplete transmit window.`);
            }
            await this.waitForEcho();
            if (this.hmiWriteError) throw this.hmiWriteError;
        }
    }
    async queueHmiChunk(id, data) {
        await this.waitForHmiWindow(this.hmiSendWindow);
        const fullId = `${this.leadingIdNum}${id}`.toUpperCase();
        const entry = { deadline: Date.now() + this.chunkEchoTimeoutMs, usbDone: false, echo: false };
        this.hmiPendingEchoes.set(fullId, entry);
        // Submit in chunk order, but do not serialize USB completion with the next
        // submission. A slot is released only after BOTH USB and matching CAN echo.
        // Observe every rejection immediately; do not retry an ambiguous write.
        const done = () => { if (this.echoWaiter) this.echoWaiter(); };
        try {
            this.writeFrame(fullId, data).then(ok => {
                if (!ok) throw new Error(`USB write failed for HMI frame ${fullId}.`);
                entry.usbDone = true;
                if (entry.echo) this.hmiPendingEchoes.delete(fullId);
            }).catch(error => {
                this.hmiWriteError = error;
            }).finally(done);
        } catch (error) {
            this.hmiWriteError = error;
            throw error;
        }
        return true;
    }
    stuckWriteFailure() {
        const error = new Error(this.stuckText());
        error.stuckWrite = true;
        error.bootEntryTimeout = true; // handled like the boot entry timeout: no retry, same fence
        return error;
    }
    // Hands one frame to the adapter. It stays in pendingWrites until USB really finishes it,
    // however long ago we stopped waiting. limitMs null: the caller has its own limit.
    writeFrame(fullId, data, limitMs = USB_WRITE_TIMEOUT_MS) {
        const raw = Promise.resolve(this.canbus.sendRawFrame(fullId, data));
        const write = { raw, done: null, gen: this._attemptGen, deadline: 0, ticksLeft: 0, expire: null };
        this.pendingWrites.add(write);
        if (limitMs === null) {
            const settled = () => this.pendingWrites.delete(write);
            raw.then(settled, settled);
            return raw;
        }
        write.done = new Promise((resolve, reject) => {
            write.expire = reject;
            write.deadline = monotonic() + limitMs; // a late timer must not add to the limit
            // Ticks are at least this far apart, so this count can never end a write early.
            write.ticksLeft = Math.ceil(limitMs / USB_WATCH_TICK_MS) + 1;
            raw.then(value => { this.pendingWrites.delete(write); resolve(value); },
                error => { this.pendingWrites.delete(write); reject(error); });
        });
        this.watchWrites();
        return write.done;
    }
    watchWrites() {
        if (this.writeWatch) return;
        this.writeWatch = setTimeout(() => {
            this.writeWatch = null;
            let waiting = false;
            for (const write of this.pendingWrites) {
                if (!write.expire) continue;
                if (monotonic() < write.deadline && --write.ticksLeft > 0) { waiting = true; continue; }
                const expire = write.expire;
                write.expire = null;
                // A write of an earlier attempt only fails its own caller.
                if (write.gen === this._attemptGen) this.abortStuckWrite();
                expire(this.stuckWriteFailure());
            }
            if (waiting) this.watchWrites();
        }, USB_WATCH_TICK_MS);
    }
    // Stops the attempt for good: nothing more is sent in it.
    abortStuckWrite() {
        if (this.bootEntryTimedOut) return; // already stopped and fenced
        const attempt = this.attempt;
        this.stuckError = this.stuckText();
        this.transferError = this.stuckText(); // ends the ACK waits
        this.hmiWriteError = this.stuckWriteFailure();
        this.end = true;
        this.bootEntryAborted = true;
        this.bootEntryTimedOut = true;
        this.logMessage(this.imageAccepted
            ? 'The adapter did not finish sending a frame within 5 s.' : this.stuckText(), 'ERROR');
        if (!attempt) return;
        attempt.timedOut = true;
        attempt.stopReason = this.stuckText();
        attempt.fence = this.fenceAdapter();
        attempt.signalTimeout();
    }
    // A frame USB has not finished may still leave the adapter later: no update starts behind it.
    keepHungWrite(raw) {
        const hung = this.canbus.hungWrites || (this.canbus.hungWrites = new Set());
        hung.add(raw);
        const gone = () => hung.delete(raw);
        raw.then(gone, gone);
    }
    stuckText() { return this.strictChunkEcho ? HMI_STUCK_WRITE_ERROR : STUCK_WRITE_ERROR; }
    // Cause and the one advice, logged once; returns the text for the result message.
    tellHmiFailure(error) {
        const text = `${error?.message || error} ${HMI_RETRY_ADVICE}`;
        if (!this.hmiFailureTold) this.logMessage(text, 'ERROR');
        return this.hmiFailureTold ||= text;
    }
    async fenceAdapter() {
        let resetResult;
        try {
            await boundedWait(Promise.resolve().then(() => this.canbus.emergencyResetAdapter())
                .then(result => { resetResult = result; }), 1500);
        } catch { /* report failure below */ }
        if (this.strictChunkEcho) this.logMessage(resetResult?.ok
            ? 'USB reset sent to the adapter.' : 'The adapter did not confirm the USB reset.', 'ERROR');
        else this.logMessage(resetResult?.ok
            ? 'USB reset sent to the adapter. Unplug and re-plug it before the next attempt.'
            : 'Adapter reset failed - UNPLUG IT NOW', 'ERROR');
        // A reset adapter has dropped what it held.
        if (!resetResult?.ok) for (const write of this.pendingWrites) this.keepHungWrite(write.raw);
        this.pendingWrites.clear();
        try {
            await boundedWait(Promise.resolve().then(() => this.canbus.close()), 7000);
        } catch { /* reset outcome was already reported */ }
    }
    async sendRawFrameWithRetry(id,data,retries = 3, pipeline = false, gen = null, limitMs = USB_WRITE_TIMEOUT_MS){
        if (this.stuckError) throw this.stuckWriteFailure();
        if (this.bootEntryTimedOut) return false;
        // Every step of the flash funnels through here, so one check covers all of them.
        // Without it a link that dies mid-flash is only noticed at the next ACK checkpoint
        // — up to 255 chunks later — or at a step timeout 15 s on, and the failure reads
        // as a cryptic timeout instead of what actually happened.
        if (!this.canbus.isConnected()) {
            throw new Error('CAN link lost during the firmware update — the adapter stopped responding.');
        }
        if (pipeline && this.strictChunkEcho) return this.queueHmiChunk(id, data);
        let sent = false;
        let tryCount = 0;
        //this.logMessage(`Sending ID:${this.leadingIdNum+id}`, 'SENT');
        do{
            if (this.bootEntryTimedOut || (gen !== null && gen !== this._attemptGen)) return false;
            const fullId = `${this.leadingIdNum}${id}`.toUpperCase();
            const waitForChunk = this.strictChunkEcho && /^51[CDE][0-9A-F]{4}$/i.test(id);
            const pending = waitForChunk ? { id: fullId, confirmed: false } : null;
            if (pending) this.chunkEchoPending = pending;
            try {
            sent = await this.writeFrame(this.leadingIdNum+id, data, limitMs);
            if (gen !== null && gen !== this._attemptGen) return false;
            if (sent && pending) {
                const deadline = Date.now() + this.chunkEchoTimeoutMs;
                while (!pending.confirmed) {
                    if (!this.canbus.isConnected()) throw new Error('CAN link lost while waiting for HMI chunk transmission.');
                    if (Date.now() >= deadline) throw new Error(`No CAN transmit confirmation for HMI frame ${pending.id}; update stopped before sending another chunk.`);
                    await this.waitForEcho();
                }
            }
            } finally {
                if (pending && this.chunkEchoPending === pending) this.chunkEchoPending = null;
            }
            if (!sent) {
                this.logMessage(`sendFrame returned false for ID${this.leadingIdNum+id}`, 'ERROR');
                await delay(delayMs);
            }
            tryCount++;
        }while(!sent && tryCount < retries);
        // Carrying on silently used to punch a hole in the image: this protocol has no
        // retransmission and no way to report a gap, so a frame that never left the
        // adapter is discovered only at the very end, as a missing final ACK. Better to
        // stop here, with the reason, than to write an incomplete firmware.
        // retries === 0 is the fire-and-forget announce loop; it may miss a beat.
        if (!sent && retries > 0) {
            throw new Error(`Frame ID${this.leadingIdNum+id} could not be sent after ${tryCount} `
                + 'attempt(s) — the update was stopped instead of writing an incomplete image.');
        }
        return sent;
    }
    async emitProgress(gen) {
        do{
            try {
                await delay(1000);
                if (gen !== this._attemptGen) return;
                if(this.ws)
                    await this.ws.send(`FW_UPDATE_PROGRESS:${this.overallProgress()}`);
                else
                    console.log(this.overallProgress())
            }
            catch( e ) {
                //this.logMessage(e, 'ERROR',false);
            }
        }while(gen === this._attemptGen && !this.end);
    }
    // The entry phase is letting a restarting motor go (#01). The display is not asked to start meanwhile.
    hmiEntryQuiet(now = Date.now()) {
        return this.entryPending.length > 0 && now - this.entryPending[0].at >= HMI_ENTRY_QUIET_MS;
    }
    hmiEntryReleasing() {
        return this.hmiEntryQuiet() || this.entryReleaseRemaining > 0 || this.entryPending.some(p => p.release);
    }
    // No data for the display before the last #01 has left the adapter.
    async finishHmiEntry(gen) {
        await boundedWait(this.hostReadyLoop, MOTOR_ENTRY_DRAIN_TIMEOUT_MS);
        const since = Date.now();
        while (gen === this._attemptGen && this.entryPending.some(p => p.release)) {
            if (Date.now() - since >= NODE_LOST_MS) throw 'Brak potwierdzeń CAN przed startem wgrywania. / No CAN confirmations before the transfer.';
            await delay(20);
        }
    }
    async announceHostReady(gen) {
        this.logMessage('Step 1: Announcing host readiness...', 'INFO');
        let armed = true;
        if (this.strictChunkEcho) this.entryStartedAt = this.entryClockAt = Date.now();
        do {
            if (gen !== this._attemptGen) return;
            const now = Date.now();
            if (this.strictChunkEcho) {
                const quiet = this.hmiEntryQuiet(now);
                const dt = now - this.entryClockAt;
                this.entryClockAt = now;
                if (quiet) {
                    if (this.entryUnpoweredSince === null) this.entryUnpoweredSince = now;
                    this.entryPausedMs += dt;
                    this.entryReleaseRemaining = HMI_ENTRY_RELEASE_MS;
                } else {
                    this.entryUnpoweredSince = null;
                    if (this.entryReleaseRemaining > 0) {
                        this.entryPausedMs += Math.min(dt, this.entryReleaseRemaining);
                        this.entryReleaseRemaining = Math.max(0, this.entryReleaseRemaining - dt);
                    }
                }
                if (this.hmiEntryLossFrames !== null && this.controllerFrames !== this.hmiEntryLossFrames) {
                    this.hmiEntryLossFrames = null;
                    if (!quiet) this.entryReleaseRemaining = 0;
                    armed = true;
                }
                if (armed && this.controllerFrames > 0 && this.controllerLastSeenAt !== null &&
                    now - this.controllerLastSeenAt > NODE_LOST_MS) {
                    this.hmiEntryLossFrames = this.controllerFrames;
                    this.entryReleaseRemaining = HMI_ENTRY_RELEASE_MS;
                    armed = false;
                }
                // Without power only the #00 sent before HMI_ENTRY_QUIET_MS and one #01 wait in the adapter.
                const release = quiet || this.entryReleaseRemaining > 0;
                if (!release || !this.entryPending.some(p => p.release)) {
                    const entry = { at: now, release };
                    this.entryPending.push(entry);
                    const ok = await this.sendRawFrameWithRetry('5FF3005', release ? '01' : '00', 0, false, gen);
                    if (!ok) { const i = this.entryPending.indexOf(entry); if (i >= 0) this.entryPending.splice(i, 1); }
                }
            } else {
                await this.sendRawFrameWithRetry('5FF3005', '00', 0, false, gen);
            }
            if (gen !== this._attemptGen) return;
            await delay(60);
        } while (gen === this._attemptGen && !this.controllerReady && !this.end && !this.bootEntryTimedOut && this.canbus.isConnected());
    }
    async requestControllerBootEntry(attempt, gen) {
        if (!this.addressedBootEntry) return;
        const attemptStartedAt = Date.now();
        let lastRequest = null;
        let nonStationaryAtFirstRequest = null;
        const showManual = () => {
            this.readyDeadline = Math.max(this.readyDeadline, Date.now() + 15000);
            if (!this.manualEntryShown) {
                this.manualEntryShown = true;
                this.logMessage('Motor did not enter the bootloader by itself - switch the bike off and on now (manual entry)', 'WARN');
            }
        };
        while (gen === this._attemptGen && !this.controllerReady && !this.end && !this.bootEntryAborted && this.canbus.isConnected()) {
            const freshStatus = this.motorStatusAt !== null && Date.now() - this.motorStatusAt <= 300;
            const stationary = freshStatus && this.stationaryCount >= 3 &&
                this.motorStatusAt - this.stationarySince >= 600;
            if (lastRequest === null && (this.bootEntryAttempts >= 3 || this.manualEntryShown ||
                Date.now() - attemptStartedAt >= MOTOR_STATUS_WAIT_MS)) {
                showManual();
                return;
            }
            if (lastRequest !== null && this.nonStationaryCount !== nonStationaryAtFirstRequest) {
                showManual();
                return;
            }
            if (stationary && this.bootEntryAttempts < 3 &&
                (lastRequest === null || Date.now() - lastRequest >= 200)) {
                if (this.bootEntryAttempts === 0) this.logMessage('requesting the motor to enter its bootloader', 'INFO');
                // 0x05103005: source 5, target 2, operation 0 as in 0x05104001.
                // HMI sessions never send this; the motor rule ignores broadcast and target 3.
                lastRequest = Date.now();
                this.lastBootEntrySentAt = lastRequest;
                nonStationaryAtFirstRequest = this.nonStationaryCount;
                this.bootEntryAttempts++;
                // Receipt times cannot authenticate generation times or the sender: buffered
                // samples, a spoofed 0x02F83201, and a speed sensor fault remain residual risks.
                // Pedalling can also begin within 300 ms. The motor checks its own state in
                // TASK-EVD-MOTOR-3005-STANDSTILL-GUARD-001 before resetting.
                try {
                    const send = this.sendRawFrameWithRetry('5103005', '00', 0, false, gen, null);
                    send.catch(e => this.logMessage(`Motor boot entry send failed: ${e.message || e}`, 'ERROR'));
                    const completed = await boundedWait(send, MOTOR_ENTRY_SEND_TIMEOUT_MS);
                    if (gen !== this._attemptGen && (completed || !attempt.draining)) return;
                    if (!completed) {
                        this.logMessage(MOTOR_ENTRY_TIMEOUT_ERROR, 'ERROR');
                        this.end = true;
                        this.bootEntryAborted = true;
                        this.bootEntryTimedOut = true;
                        attempt.timedOut = true;
                        attempt.fence = this.fenceAdapter();
                        attempt.signalTimeout();
                        return;
                    }
                    this.lastBootEntrySentAt = Date.now();
                } catch (e) {
                    if (gen !== this._attemptGen) return;
                    this.bootEntryAborted = true;
                    showManual();
                    return;
                }
            }
            if (lastRequest !== null && Date.now() - lastRequest >= 4000) {
                showManual();
                return;
            }
            await delay(50);
            if (gen !== this._attemptGen) return;
        }
    }
    async checkForControllerReady(gen){
        this.logMessage('Step 2:Waiting for controler ready state...', 'INFO');
        if (this.addressedBootEntry) this.readyDeadline = Math.max(this.readyDeadline || 0, this.startTime + this.timeout);
        this.first3bytes = [this.firmwareBuffer[0].toString(16).padStart(2, '0'),this.firmwareBuffer[1].toString(16).padStart(2, '0'),this.deviceId.toString().padStart(2,'0'),this.firmwareBuffer[3].toString(16).padStart(2, '0')]
        do{
            if (gen !== this._attemptGen || this.bootEntryTimedOut || this.end) return;
            if (!this.strictChunkEcho || !this.hmiEntryReleasing())
                await this.sendRawFrameWithRetry(this.readyIdSent,this.first3bytes.join(''), 3, false, gen);
            if (gen !== this._attemptGen) return;
            await delay(60);
            if (gen !== this._attemptGen) return;
            // if (Date.now() - this.startTime > (this.timeout-5000) && this.readyIdSent == '5114000') {
            //     this.logMessage('Not responding for this method, trying the old way....', 'INFO');
            //     this.setupForOldMotor();
            // }
            if (this.strictChunkEcho && this.entryUnpoweredSince !== null && Date.now() - this.entryUnpoweredSince >= 120000)
                throw 'Brak potwierdzeń CAN przez 2 minuty. / No CAN confirmations for 2 minutes.';
            if (this.addressedBootEntry ? Date.now() > this.readyDeadline : Date.now() - this.startTime > this.timeout + (this.strictChunkEcho ? this.entryPausedMs : 0)) {
                // Reworded deliberately: the pre-flight only checks the USB adapter, so a
                // powered-down bike still reaches this point. Say what to look at.
                throw (this.strictChunkEcho ? 'Step 2: the display never announced it was ready.'
                    : 'Step 2: the controller never announced it was ready. Is the bike switched on and the CAN harness connected?')
                    + (this.transferError ? ` Last device response: ${this.transferError}` : '');
            }
        }while(!this.controllerReady);
        // A refusal seen while negotiating must not abort a later phase.
        this.transferError = null;
    }
    async send6008Id(){
        await this.sendRawFrameWithRetry(this.id6008,"");
        this.startTime = Date.now();
        this.logMessage('Step 2.1: Waiting for acknowledgment of the 6008 package...', 'INFO');
        do{
            await delay(20);
            if (this.transferError) {
                throw `Step 2.1: ${this.transferError}`;
            }
            if (Date.now() - this.startTime > this.timeout) {
                throw 'Step 2.1: Timeout reached, exiting loop....'
            }
        }while(!this.commnad6008ack);
    }
    async sendFirstPackage() {
        this.logMessage('Step 3: Sending first package (file length)...', 'INFO');
        const fileLengthMinus16 = this.FIRMWARE_FILE_SIZE - HEADER_SIZE;
        const hexLength = fileLengthMinus16.toString(16).padStart(6, '0').toUpperCase(); // ## ## ## format
        //this.logMessage(`ID:${this.firstPackageId}#${hexLength}`, 'SENT');
        await this.sendRawFrameWithRetry(this.firstPackageId,hexLength);
        this.startTime = Date.now();
        this.logMessage('Step 4: Waiting for acknowledgment of the first package...', 'INFO');
        do{
            await delay(20);
            if (this.transferError) {
                throw `Step 4: ${this.transferError}`;
            }
            if (Date.now() - this.startTime > this.timeout) {
                throw 'Step 4: Timeout reached, exiting loop....'
            }
        }while(!this.updateProcessStarted);
    }
    // First four payload bytes of a block ACK, big endian: the flash offset the
    // device has committed up to. Returns null for payloads that are not one.
    parseWriteAddress(dataHex) {
        const bytes = dataHex.split(' ').filter(Boolean);
        if (bytes.length < 8) return null;
        return parseInt(bytes.slice(0, 4).join(''), 16);
    }
    formatChunkNumber(num) {
        const wrappedNum = num % 65536;
        return wrappedNum.toString(16).padStart(4, '0').toUpperCase();
    }
    getFirmwareChunk(chunkNum) {
        const dataStartIndex = HEADER_SIZE + (chunkNum * CHUNK_SIZE);
        const dataEndIndex = Math.min(dataStartIndex + CHUNK_SIZE, this.FIRMWARE_FILE_SIZE);
        const chunkSlice = this.firmwareBuffer.slice(dataStartIndex, dataEndIndex);
        const chunkData = Array.from(chunkSlice).map(byte =>
            byte.toString(16).padStart(2, '0').toUpperCase()
        ).join('');
        return chunkData;
    }
    async sendFirstChunk() {
        this.dataPhaseStarted = true;
        const chunkId0 = this.formatChunkNumber(0); // #### incrementing chunk number
        const chunkData0 = this.getFirmwareChunk(0); // XXXXXXXXXXXXXXXX
        await this.sendRawFrameWithRetry(`51${this.chunk0Prefix}${chunkId0}`,chunkData0);
        await delay(delayMs);
        const chunkId1 = this.formatChunkNumber(1); // #### incrementing chunk number
        const chunkData1 = this.getFirmwareChunk(1); // XXXXXXXXXXXXXXXX
        await this.sendRawFrameWithRetry(`51${this.chunkNPrefix}${chunkId1}`,chunkData1);
        this.startTime = Date.now();
        this.logMessage('Step 4.1: Waiting for acknowledgment of the first chunk...', 'INFO');
        // Poll finely: the data chunks have to follow this ACK quickly (BESST sends
        // chunk 2 within 1 ms). A timer poll can round up to the Windows tick, and in the
        // browser build a 35 ms gap here got the transfer rejected from chunk 2 on.
        do{
            await delayu(this.delayUs);
            if (this.transferError) {
                throw `Step 4.1: ${this.transferError}`;
            }
            if (Date.now() - this.startTime > this.timeout) {
                throw 'Step 4.1: Timeout reached, exiting loop....';
            }
        }while(!this.firstChunkACK);
    }
    // Resolves when the adapter confirms another transmission, or after a short
    // timeout so a dropped echo cannot wedge the transfer.
    waitForEcho() {
        return new Promise((resolve) => {
            // Windows timers can round a 5 ms wait up to a scheduler tick. Yield
            // to USB callbacks while checking a monotonic deadline instead.
            const deadline = process.hrtime.bigint() + BigInt(Math.round(this.echoWaitMs * 1e6));
            let settled = false;
            const finish = (timedOut) => {
                if (settled) return;
                settled = true;
                this.echoWaiter = null;
                resolve(timedOut);
            };
            this.echoWaiter = () => finish(false);
            const poll = () => {
                if (settled) return;
                if (process.hrtime.bigint() >= deadline) { finish(true); return; }
                setImmediate(poll);
            };
            setImmediate(poll);
        });
    }
    async sendDataChunks() {
        this.logMessage('Step 5: Sending data chunks...'
            + (this.strictChunkEcho ? ` (HMI: pipelined USB/CAN window ${this.hmiSendWindow}, no extra inter-chunk delay)` : '')
            + (this.debugStallMs ? ` (DEBUG: ${this.debugStallMs}ms stall armed at chunk ${this.debugStallAtChunk})` : ''), 'INFO');
        // Throughput accounting. The interesting number is not the overall rate but
        // how it splits between putting frames on the wire and blocking on the
        // per-block ACKs - only the first half is ours to tune.
        const startNs = process.hrtime.bigint();
        let markNs = startNs;
        let markIndex = this.startSendChunkIndex;
        let ackWaitNs = 0n;
        let ackWaitAtMark = 0n;
        let resends = 0, sameSpotResends = 0, lastResumeAt = -1;
        // Stall accounting. BESST never leaves a gap over 50 ms between chunks; the one
        // run of ours that did (232 of them) had 95 blocks rejected. So measure both the
        // gaps we actually produce and the event loop lag behind them, and attach the
        // numbers to a rejection when it happens - that is what links cause to effect.
        const loopLag = monitorEventLoopDelay({ resolution: 10 });
        loopLag.enable();
        // Event loop lag tracks the transmit gaps almost exactly, so whatever blocks the
        // loop is what gets blocks rejected. Measure garbage collection directly rather
        // than assuming it: the send path allocates ~20 short lived objects per chunk.
        let gcCount = 0, gcTotalMs = 0, gcMaxMs = 0, gcBlockMaxMs = 0;
        const gcObserver = new PerformanceObserver((list) => {
            for (const e of list.getEntries()) {
                gcCount++;
                gcTotalMs += e.duration;
                if (e.duration > gcMaxMs) gcMaxMs = e.duration;
                if (e.duration > gcBlockMaxMs) gcBlockMaxMs = e.duration;
            }
        });
        gcObserver.observe({ entryTypes: ['gc'] });
        const gapBuckets = [2000, 5000, 20000, 50000];
        const gapCounts = [0, 0, 0, 0];
        let prevSendNs = process.hrtime.bigint();
        let blockMaxGapUs = 0, runMaxGapUs = 0, markMaxGapUs = 0, runMaxLagNs = 0;
        let blockWorstGapAt = -1, blockFirstChunk = this.startSendChunkIndex;
        let blockStartNs = process.hrtime.bigint(), blockIndex = 0;
        let lastSentIndex = this.startSendChunkIndex - 1;
        // Split the cycle: time spent inside the USB write, versus time waiting to be
        // given the loop back afterwards. A stall in the first is the transfer itself
        // blocking; in the second it is other work on the event loop.
        let blockMaxSendUs = 0, runMaxSendUs = 0;
        let stallInjected = false;
        const baseEcho = this.echoCount;
        const baseErrors = this.errorFrameCount;
        let blockStartErrors = this.errorFrameCount;
        let maxShortfall = 0;
        try {
        for (let i = this.startSendChunkIndex; i < this.NUM_CHUNKS - 1; i++) {
            const chunkId = this.formatChunkNumber(i); // #### incrementing chunk number
            const chunkData = this.getFirmwareChunk(i); // XXXXXXXXXXXXXXXX
            this.lastChunkSendIndex = i;
            lastSentIndex = i;
            const sendFromNs = process.hrtime.bigint();
            await this.sendRawFrameWithRetry(`51${this.chunkNPrefix}${chunkId}`,chunkData,3,this.strictChunkEcho);
            this.progress = Math.round((i/this.NUM_CHUNKS)*100);
            if (this.maxInFlight > 0 && !this.strictChunkEcho) {
                // Sliding window: keep the pipe full but never let the adapter's queue
                // run away, which is what a fixed delay cannot know how to avoid.
                let guard = 0;
                while ((i + 1 - this.startSendChunkIndex) - (this.echoCount - baseEcho) >= this.maxInFlight
                       && guard++ < this.maxInFlight * 2) {
                    await this.waitForEcho();
                }
            }
            {
                const nowNs = process.hrtime.bigint();
                const sendUs = Number(nowNs - sendFromNs) / 1000;
                if (sendUs > blockMaxSendUs) blockMaxSendUs = sendUs;
                if (sendUs > runMaxSendUs) runMaxSendUs = sendUs;
                const gapUs = Number(nowNs - prevSendNs) / 1000;
                prevSendNs = nowNs;
                for (let b = 0; b < gapBuckets.length; b++) if (gapUs > gapBuckets[b]) gapCounts[b]++;
                if (gapUs > blockMaxGapUs) { blockMaxGapUs = gapUs; blockWorstGapAt = i; }
                if (gapUs > markMaxGapUs) markMaxGapUs = gapUs;
                if (gapUs > runMaxGapUs) runMaxGapUs = gapUs;
            }
            if (this.debugStallMs && i === this.debugStallAtChunk && !stallInjected) {
                stallInjected = true;
                this.logMessage(`DEBUG: injecting a deliberate ${this.debugStallMs}ms stall after chunk ${i}`, 'WARN');
                await delay(this.debugStallMs);   // counted in the next gap on purpose
            }
            if (this.indexAckCheckFct(i)) {
                if (this.strictChunkEcho) await this.waitForHmiWindow(1);
                const waitFromNs = process.hrtime.bigint();
                this.startTime = Date.now();
                do{
                    await delayu(this.delayUs);
                    if (this.transferError) {
                        throw `Step 5(chunkId:${chunkId}): ${this.transferError}`;
                    }
                    if (Date.now() - this.startTime > this.timeout) {
                        throw `Step 5(chunkId:${chunkId}): Timeout reached, exiting loop....`
                            + (this.strictChunkEcho ? this.controllerResetHint(i - 255, i) : '');
                    }
                }while(!this.doWhileAckCheckFct(i));
                const ackDoneNs = process.hrtime.bigint();
                ackWaitNs += ackDoneNs - waitFromNs;
                // Whole-run figures average one block against tens of thousands of chunks,
                // so log the first blocks on their own: failing and passing runs compare directly.
                if (blockIndex < 3) {
                    const n = i - blockFirstChunk + 1;
                    this.logMessage(`Block ${blockIndex} (chunks ${blockFirstChunk}..${i}): `
                        + `cycle ${(Number(waitFromNs - blockStartNs) / 1000 / n).toFixed(0)} us/chunk, `
                        + `ACK after ${(Number(ackDoneNs - waitFromNs) / 1e6).toFixed(1)} ms`, 'RATE');
                }
                // The ACK is cumulative: its payload says the device has committed
                // everything below (i+1)*8. If it reports less, the block we just
                // streamed never landed and the device is still sitting further
                // back, so carry on from where it says it is rather than leaving a
                // hole that only surfaces as a rejected image 45 s later.
                // Cumulative, so echoes still in flight show as a shortfall of one or
                // two that clears itself; a real drop leaves it permanently high.
                const sentSoFar = i + 1 - this.startSendChunkIndex;
                const confirmedSoFar = this.echoCount - baseEcho;
                const shortfall = sentSoFar - confirmedSoFar;
                if (shortfall > maxShortfall) maxShortfall = shortfall;
                const expectedAddress = (i + 1) * CHUNK_SIZE;
                if (this.lastAckWriteAddress !== null && this.lastAckWriteAddress !== expectedAddress) {
                    const behindChunks = (expectedAddress - this.lastAckWriteAddress) / CHUNK_SIZE;
                    const resumeAt = this.lastAckWriteAddress / CHUNK_SIZE;
                    resends++;
                    // Count retries per position: a scattered hiccup recovers and
                    // moves on, a block the device will never take repeats forever.
                    if (resumeAt === lastResumeAt) sameSpotResends++;
                    else { sameSpotResends = 1; lastResumeAt = resumeAt; }
                    this.logMessage(
                        `Device is ${behindChunks} chunk(s) behind at ${i} `
                        + `(committed ${this.lastAckWriteAddress}B, expected ${expectedAddress}B); `
                        + (this.maxBlockResends
                            ? `resend from chunk ${resumeAt} (${sameSpotResends}/${this.maxBlockResends} here, ${resends} total) `
                            : `device wants chunk ${resumeAt} `)
                        + `| worst gap in this block ${blockMaxGapUs.toFixed(0)}us, `
                        + `loop lag max ${(loopLag.max / 1000).toFixed(0)}us, `
                        + `worst GC pause in this block ${gcBlockMaxMs.toFixed(1)}ms, `
                        + `worst single USB write in this block ${blockMaxSendUs.toFixed(0)}us, `
                        + `adapter confirmed ${confirmedSoFar}/${sentSoFar} frames transmitted so far `
                        + `(shortfall ${shortfall}; 1-2 is echo still in flight, more means dropped), `
                        + `CAN error frames in this block ${this.errorFrameCount - blockStartErrors}`
                        + `, block spans ${blockFirstChunk}..${i}`
                        + `, worst stall at chunk ${blockWorstGapAt} (position ${blockWorstGapAt - blockFirstChunk + 1})`
                        + (this.lastComplaintChunk !== null
                            ? `, device complained about chunk 0x${this.lastComplaintChunk.toString(16).toUpperCase()} `
                              + `(position ${((this.lastComplaintChunk - blockFirstChunk) & 0xFFFF) + 1}) `
                              + `-> stall came ${blockWorstGapAt - blockFirstChunk <= ((this.lastComplaintChunk - blockFirstChunk) & 0xFFFF) ? 'BEFORE' : 'AFTER'} the complaint`
                            : ', device named no chunk'), 'WARN');
                    if (sameSpotResends > this.maxBlockResends || resends > this.maxTotalResends
                        || resumeAt < this.startSendChunkIndex || resumeAt > i) {
                        throw `Step 5(chunk ${i}): device rejected the block at ${resumeAt}, ${behindChunks} chunk(s) behind`
                            + (this.maxBlockResends ? ` (${sameSpotResends} in-place retries, ${resends} total)` : '');
                    }
                    for (let j = resumeAt; j <= i; j++) {
                        delete this.chunksACKObject[j];
                        delete this.chunksACKObjectplus1[j];
                    }
                    this.lastAckWriteAddress = null;
                    i = resumeAt - 1; // the loop's i++ puts us back on resumeAt
                    continue;
                }
                this.lastAckWriteAddress = null;
                blockStartErrors = this.errorFrameCount;
                blockFirstChunk = i + 1;
                blockIndex++;
                blockStartNs = process.hrtime.bigint();
                blockWorstGapAt = -1;
                this.lastComplaintChunk = null;
                blockMaxGapUs = 0;
                blockMaxSendUs = 0;
                gcBlockMaxMs = 0;
                if (loopLag.max > runMaxLagNs) runMaxLagNs = loopLag.max;
                loopLag.reset();   // per-block window, so a rejection reports its own lag
                prevSendNs = process.hrtime.bigint(); // the ACK wait is not a stall
            }else if (!this.strictChunkEcho)
                await delayu(this.delayUs);
            if (i - markIndex >= this.rateReportEvery) {
                const nowNs = process.hrtime.bigint();
                const n = i - markIndex;
                const totalUs = Number(nowNs - markNs) / 1000;
                const waitUs = Number(ackWaitNs - ackWaitAtMark) / 1000;
                this.logMessage(
                    `chunk ${i}/${this.NUM_CHUNKS} | ${(totalUs / n).toFixed(0)} us/chunk `
                    + `(cycle ${((totalUs - waitUs) / n).toFixed(0)} + ackwait ${(waitUs / n).toFixed(0)}) `
                    + `| worst gap ${markMaxGapUs.toFixed(0)}us `
                    + `| elapsed ${(Number(nowNs - startNs) / 1e9).toFixed(1)}s`, 'RATE');
                markNs = nowNs;
                markIndex = i;
                ackWaitAtMark = ackWaitNs;
                markMaxGapUs = 0;
            }
        }
        if (this.strictChunkEcho) await this.waitForHmiWindow(1);
        } finally {
        const sentCount = Math.max(1, lastSentIndex + 1 - this.startSendChunkIndex);
        const done = lastSentIndex >= this.NUM_CHUNKS - 2;
        const totalUs = Number(process.hrtime.bigint() - startNs) / 1000;
        const waitUs = Number(ackWaitNs) / 1000;
        this.logMessage(
            (done ? 'All data chunks (except the last) sent. ' : `Stopped at chunk ${lastSentIndex}. `)
            + `${sentCount} chunks in ${(totalUs / 1e6).toFixed(1)}s `
            + `= ${(totalUs / sentCount).toFixed(0)} us/chunk `
            + `(cycle ${((totalUs - waitUs) / sentCount).toFixed(0)}, ackwait ${(waitUs / sentCount).toFixed(0)}) `
            + `| pacing: ${this.maxInFlight > 0 ? 'echo window ' + this.maxInFlight : 'delayUs ' + this.delayUs}`, 'RATE');
        loopLag.disable();
        this.logMessage(
            `Stalls: gaps >2ms=${gapCounts[0]} >5ms=${gapCounts[1]} >20ms=${gapCounts[2]} `
            + `>50ms=${gapCounts[3]}, worst ${runMaxGapUs.toFixed(0)}us; `
            + `worst event loop lag ${(Math.max(runMaxLagNs, loopLag.max) / 1000).toFixed(0)}us `
            + `(BESST reference: 0 gaps over 50ms)`, 'RATE');
        gcObserver.disconnect();
        this.logMessage(
            `GC: ${gcCount} collections, ${gcTotalMs.toFixed(0)}ms total, worst ${gcMaxMs.toFixed(1)}ms; `
            + `worst single USB write ${runMaxSendUs.toFixed(0)}us`, 'RATE');
        this.logMessage(
            `Adapter confirmed transmitting ${this.echoCount - baseEcho}/${sentCount} chunk frames `
            + `(peak in-flight shortfall ${maxShortfall})`
            + (sentCount - (this.echoCount - baseEcho) > 2
                ? ` - ${sentCount - (this.echoCount - baseEcho)} transmit confirmation(s) missing`
                : ' - transmit echoes accounted for; device acceptance is checked separately'), 'RATE');
        // How often the firmware packed several frames into one USB transfer. Before
        // the multi-frame fix in onUSBPollData every one of these lost all but the
        // first frame, so a non-zero count here means the fix is doing real work.
        const packed = this.canbus.canDevice && this.canbus.canDevice.multiFrameTransfers;
        if (packed) this.logMessage(`USB transfers carrying more than one frame: ${packed}`, 'RATE');
        const errs = this.errorFrameCount - baseErrors;
        this.logMessage(`CAN error frames: ${errs} during data transfer, ${this.errorFrameCount} in the whole session (${baseErrors} before data)`
            + (this.errorFrameCount ? ` (last id 0x${this.lastErrorFrameId.toString(16).toUpperCase()}; `
                    + `set CAN_VERBOSE_ERRORS=1 to decode them)` : ''), 'RATE');
        }
    }
    async sendLastPackageAndEndTransfer() {
        this.logMessage('Step 6: Sending last data package and ending transfer...', 'INFO');
        this.lastChunkId = this.formatChunkNumber(this.NUM_CHUNKS - 1);
        const lastPackageContent = this.getFirmwareChunk(this.NUM_CHUNKS - 1);
        await this.sendRawFrameWithRetry(`51${this.chunkEndPrefix}${this.lastChunkId}`,lastPackageContent);
        this.startTime = Date.now();
        this.logMessage('Step 7: Waiting for acknowledgment of the last package...', 'INFO');
        do{
            await delay(20);
            if (this.transferError) {
                throw `Step 7: ${this.transferError}`;
            }
            if (Date.now() - this.startTime > (30000)) {
                throw 'Step 7: Timeout reached, exiting loop....';
            }
        }while(!this.lastChunkConfirmed);
        if (this.requireFourByteFinalAck && (this.lastChunkAckDlc !== 4 ||
            (this.lastChunkAckData || '').replace(/\s/g, '') !== '00000000')) {
            throw new Error(`HMI final ACK is not the successful four-byte status: DLC ${this.lastChunkAckDlc}, data ${this.lastChunkAckData}`);
        }
        // The closing ACK carries a status word (DPC245: four
        // zero bytes on a good transfer). Since the protocol cannot report a gap in the
        // middle, this is the only place a lost frame can still be caught before the
        // display starts writing a broken image.
        if (this.lastChunkAckDlc > 0) {
            this.logMessage(`Final ACK status: ${this.lastChunkAckData}`, 'INFO');
            if (/[^0]/.test((this.lastChunkAckData || '').replace(/\s/g, ''))) {
                throw `Step 7: the device rejected the image (final ACK status `
                    + `${this.lastChunkAckData}). Nothing has been written yet — repeat the update.`;
            }
        }
        
    }
    // HMI closing is based on the 2026-09-14 BESST capture, confirmed by
    // successful startup after a manual power cycle. Other modes retain their
    // previous ending sequence. A final ACK does not prove application startup.
    async announceFirmwareUpgradeEnd() {
        this.logMessage('Step 8: Announcing firmware upgrade end...', 'INFO');
        if (this.strictChunkEcho) {
            this.imageAccepted = true;
            // Verified successful BESST session: final zero status, ~200 ms, 3005#01,
            // then 3005#00 for 34 s. User confirmed startup after a power cycle.
            // Do not reproduce BESST's repeated 4000 requests to enter the updater.
            const elapsed = this.finalAckAt === null ? 0 : performance.now() - this.finalAckAt;
            await delay(Math.max(0, 200 - elapsed));
            try {
                await this.sendRawFrameWithRetry('5FF3005', '01');
                this.logMessage(`Do not switch the bike off yet: ${Math.round(this.upgradeEndHoldMs / 1000)} s left until the update is finished.`, 'INFO');
                await this.holdHmiUpdateEnd();
            } catch (error) {
                // The image was accepted before this phase; a lost adapter does not undo that.
                this.logMessage(`The display accepted the firmware, but the connection to the adapter was lost at the end: ${error?.stuckWrite ? 'a frame was not sent within 5 s' : error?.message || error}. Leave the adapter unplugged and switch the bike off and on.`, 'WARN');
                return;
            }
            await this.checkMotorAfterHmiUpdate();
            this.logMessage('HMI accepted the firmware. Session finished; power-cycle the display if it has not started. Automatic startup has not been verified.', 'INFO');
            return;
        }
        if (this.upgradeEndHoldMs <= 0) {
            // Devices we have no capture for keep the timing they always had.
            await delay(3000);
            await this.sendRawFrameWithRetry("5FF3005","01");
            await delay(2000);
            return;
        }
        // Captured from the official tool on a DPC245: it announces the end, then
        // keeps the host-present heartbeat running for ~26 s while the device
        // commits the image, and only then closes with a second 01. Going quiet
        // during that window leaves the device writing flash with no host.
        await this.sendRawFrameWithRetry("5FF3005","01");
        await delay(20);
        const holdUntil = Date.now() + this.upgradeEndHoldMs;
        let nextNote = Date.now() + 5000;
        // Bail out of the keepalive loop if the link itself is gone rather than
        // spamming a dead adapter for the rest of the window.
        while (Date.now() < holdUntil && this.canbus.isConnected()) {
            await this.sendRawFrameWithRetry("5FF3005","00");
            await delay(this.upgradeEndKeepaliveMs);
            if (Date.now() >= nextNote) {
                const left = Math.round((holdUntil - Date.now()) / 1000);
                this.logMessage(`Step 8: device is writing flash, holding host-present for ${left}s more...`, 'INFO');
                nextNote += 5000;
            }
        }
        await this.sendRawFrameWithRetry("5FF3005","01");
        await delay(500);
    }
    // M820 bootloader CRBE03.0 (0x08001778, 0x0800163e, 0x08001724): a motor that starts
    // while xxFF3005#00 is on the bus stays in update mode, after 1550 ms forgets that it has
    // a valid application, and then never starts it - only pulling the battery helps.
    // #01 within that time lets it start, and the adapter releases dozens of old #00 frames
    // at the next power-on. So as soon as the bike loses power or the motor restarts, only
    // #01 is sent. Power loss is read from missing transmit confirmations, because a factory
    // motor is already silent here: it stops sending while it hears #00.
    async holdHmiUpdateEnd() {
        const now = () => performance.now();
        const until = now() + this.upgradeEndHoldMs;
        const motorQuiet = () => Date.now() - this.controllerLastSeenAt > NODE_LOST_MS;
        const motorSending = this.controllerFrames > 0 && !motorQuiet();
        // The last second is always #01: a motor started just before the end must not stay held,
        // and a factory motor may not have sent a single frame since this session began.
        const end = until + HOLD_TAIL_MS;
        let write = null;
        let lost = this.hmiEntryLossFrames !== null && this.controllerFrames === this.hmiEntryLossFrames
            ? { motorFrames: this.controllerFrames, hmiFrames: this.hmiFrames, giveUpAt: now() + RELEASE_WAIT_MS, told: false }
            : null; // preserve an entry loss only until another motor frame arrives
        let pass = now();
        for (;;) {
            // A paused page or computer may have let a restarting motor hear #00 and nothing after
            // it. From here on this is handled as a lost bus: #01 only.
            if (now() - pass > LOOP_STALL_MS && !this.holdBusLost) {
                this.holdBusLost = true;
                lost = { motorFrames: this.controllerFrames, hmiFrames: this.hmiFrames, giveUpAt: now() + RELEASE_WAIT_MS, told: true };
                this.logMessage('The program was paused during the end of the update. From now on the motor is only told to start. If the bike has no assist afterwards, switch it off and on.', 'INFO');
            }
            pass = now();
            if (this.holdSentAt !== null && now() - this.holdSentAt > NODE_LOST_MS) this.holdBusLost = true;
            if (!lost && (this.holdBusLost || (motorSending && motorQuiet()))) {
                lost = { motorFrames: this.controllerFrames, hmiFrames: this.hmiFrames, giveUpAt: now() + RELEASE_WAIT_MS, told: false };
            }
            if (lost && this.holdBusLost && !lost.told) {
                lost.told = true;
                this.logMessage('The bike lost power during the end of the update. If it is off, switch it on now; the motor will be told to start.', 'INFO');
            }
            if (lost) {
                const motorBack = this.controllerFrames !== lost.motorFrames;
                const hmiBack = this.hmiFrames !== lost.hmiFrames;
                if (motorBack && !this.holdBusLost) { lost = null; continue; } // only the motor was away
                if (motorBack && (hmiBack || now() >= until)) return;
                if (this.holdBusBackAt !== null && now() - this.holdBusBackAt >= RELEASE_AFTER_POWER_MS && now() >= until) return;
                if (this.holdBusBackAt === null && now() >= lost.giveUpAt) {
                    if (this.holdBusLost)
                        this.logMessage('The bike has been off for 2 minutes, so the update is closed here. Unplug the CANable adapter from USB before you switch the bike on.', 'WARN');
                    return;
                }
            } else if (now() >= end) return;
            // A full adapter blocks the write until the power is back; never queue behind it.
            if (!write) {
                if (this.holdSentAt === null) this.holdSentAt = now();
                const started = { done: false, error: null };
                // retries 0: a refused frame on a bus without power is expected here.
                this.sendRawFrameWithRetry('5FF3005', lost || now() >= until ? '01' : '00', 0, false, null, null)
                    .catch(error => { started.error = error || new Error('CAN send failed'); })
                    .finally(() => { started.done = true; });
                write = started;
            }
            await delay(this.upgradeEndKeepaliveMs);
            if (write.done) {
                if (write.error) throw write.error;
                write = null;
            }
        }
    }
    logHmiChunkNote() {
        if (this.strictChunkEcho && this.controllerFrames > 0 && this.NUM_CHUNKS > 0x3005) {
            this.logMessage('Note: eVistDrive motor firmware older than 0.668 restarted on this chunk '
                + `(0x3005, ~${Math.round(0x3005 / this.NUM_CHUNKS * 100)}%) and cut the display supply. `
                + 'Other motor firmware is not known to do this.', 'INFO');
        }
    }
    async checkMotorAfterHmiUpdate() {
        if (!this.controllerFrames || this.controllerLastSeenAt === null) return;
        const hmiFrames = this.hmiFrames;
        const deadline = Date.now() + HMI_RESTART_WAIT_MS;
        while (this.canbus.isConnected() && this.hmiFrames === hmiFrames && Date.now() < deadline) {
            await delay(Math.min(100, deadline - Date.now()));
        }
        if (!this.canbus.isConnected() || this.hmiFrames === hmiFrames) return;
        const motorFrames = this.controllerFrames;
        await delay(HMI_MOTOR_OBSERVATION_MS);
        if (this.canbus.isConnected() && this.controllerFrames === motorFrames) {
            this.logMessage('After the display update the display is sending again, but the motor has not sent anything for 15 s. If the bike has no assist, switch it off and on; if that does not help, disconnect the battery for 10 s.', 'INFO');
        }
    }
    async announceFirmwareUpgradeEndOld() {
        this.logMessage('Step 8: Announcing firmware upgrade end...', 'INFO');
        await delay(2000);
        for (let i = 0; i < 6; i++) {
            await this.sendRawFrameWithRetry("5FF3005","00");
            await this.sendRawFrameWithRetry(this.readyIdSent,this.first3bytes.join(''));
            await delay(50);
        }
        await delay(2000);
        for (let i = 0; i < 4; i++) {
            await this.sendRawFrameWithRetry("5F83501","00");
            await delay(20);
        }
        await delay(1000);
    }

    // Is the adapter itself responding? Checked before the first byte goes out, because
    // writing firmware into a dead link is the worst way to find out.
    //
    // Deliberately ADAPTER ONLY — it does not ask the controller anything. So "adapter
    // fine, bike switched off" still passes here and fails later, at step 2, with the
    // reworded message that says to check the bike.
    async preflightAdapter() {
        if (this.canbus.hungWrites?.size) {
            return { ok: false, reason: 'the adapter still holds a frame from the previous update. Unplug the CANable adapter from USB and plug it in again (if this message stays, restart the program)' };
        }
        if (!this.canbus.isConnected()) {
            return { ok: false, reason: 'the CANable adapter is not connected' };
        }
        if (typeof this.canbus.checkAlive !== 'function') return { ok: true }; // older canbus
        const alive = await this.canbus.checkAlive({ force: true });
        return alive.ok ? { ok: true } : { ok: false, reason: alive.reason || 'the adapter did not respond' };
    }
    async runUpdateAttempt(fileBuffer,mode,attempt) {
        const gen = ++this._attemptGen;
        this.attempt = attempt;
        this.init();
        if(mode == "HMI")
            this.setupForHMI()
        else if(mode == "DPC18")
            this.setupForDPC18()
        else if (mode == "CONTROLER_OLD")
            this.setupForOldMotor()
        else if (mode == "DPE160")
            this.setupForDPE160()
        else if (mode == "CONTROLER_HUB")
            this.setupForHubControler()
        else
            this.setupForNewMotor()
        this.initFile(fileBuffer);
        // Both loops run until this.end and must NOT be plain-awaited — announceHostReady
        // is meant to run concurrently with checkForControllerReady. Keep the promises so
        // their rejections are handled instead of becoming unhandled, and so they can be
        // drained in finally rather than writing into a torn-down handle afterwards.
        this.progressLoop = this.emitProgress(gen).catch((e) => this.logMessage(`Progress reporting stopped: ${e.message || e}`, 'ERROR', false));
        this.hostReadyLoop = this.announceHostReady(gen).catch((e) => this.logMessage(`Host-ready announce stopped: ${e.message || e}`, 'ERROR'));
        this.bootEntryLoop = this.requestControllerBootEntry(attempt, gen).catch((e) => this.logMessage(`Motor boot entry stopped: ${e.message || e}`, 'ERROR'));
        const readinessProbe = this.checkForControllerReady(gen).catch(error => {
            if (attempt.timedOut) this.logMessage(`Secondary readiness error after boot entry timeout: ${error?.message || error}`, 'ERROR');
            throw error;
        });
        let attemptError;
        let attemptFailed = false;
        try {
            await Promise.race([readinessProbe, attempt.timeout.then(() => {
                const error = new Error(attempt.stopReason || MOTOR_ENTRY_TIMEOUT_ERROR);
                error.bootEntryTimeout = true;
                throw error;
            })]);
            if (this.addressedBootEntry) {
                if (!await boundedWait(this.bootEntryLoop, MOTOR_ENTRY_DRAIN_TIMEOUT_MS)) {
                    throw new Error('Motor boot entry loop did not stop');
                }
                if (this.bootEntryTimedOut) {
                    const error = new Error(this.stuckError || MOTOR_ENTRY_TIMEOUT_ERROR);
                    error.bootEntryTimeout = true;
                    throw error;
                }
                const remaining = this.lastBootEntrySentAt === null ? 0 :
                    MOTOR_ENTRY_SEND_TIMEOUT_MS - (Date.now() - this.lastBootEntrySentAt);
                if (remaining > 0) await delay(remaining);
            }
            if (this.strictChunkEcho) await this.finishHmiEntry(gen);
            this.logHmiChunkNote();
            await delay(20);
            if(this.readyIdSent.includes('4000')){
                await this.send6008Id();
                await delay(20);
            }
            await this.sendFirstPackage();
            await delay(20);
            if(this.readyIdSent.includes('4000')){
                await this.sendFirstChunk();
                await delayu(this.delayUs);
            }
            await this.sendDataChunks();
            await delayu(this.delayUs);
            await this.sendLastPackageAndEndTransfer();
            await delay(20);
            if(this.readyIdSent.includes('4000'))
                await this.announceFirmwareUpgradeEnd();
            else
                await this.announceFirmwareUpgradeEndOld();
        } catch (error) {
            attemptError = error;
            attemptFailed = true;
            if (this.strictChunkEcho) this.tellHmiFailure(error);
            if (attempt.timedOut && !error?.bootEntryTimeout) this.logMessage(`Secondary error after boot entry timeout: ${error?.message || error}`, 'ERROR');
        } finally {
            attempt.draining = true;
            if (this._attemptGen === gen) this._attemptGen++;
            this.end = true;
            // Stop the adapter too: USB may already have accepted frames awaiting CAN ACK.
            if (attemptFailed && this.strictChunkEcho && !attempt.fence) attempt.fence = this.fenceAdapter();
            if (attempt.fence) await attempt.fence;
            // Bound every drain even if the entry timeout happens while draining.
            try { await boundedWait(this.hostReadyLoop, MOTOR_ENTRY_DRAIN_TIMEOUT_MS); } catch { /* already reported */ }
            try { await boundedWait(this.bootEntryLoop, MOTOR_ENTRY_DRAIN_TIMEOUT_MS); } catch { /* already reported */ }
            try { await boundedWait(this.progressLoop, MOTOR_ENTRY_DRAIN_TIMEOUT_MS); } catch { /* already reported */ }
            try { await boundedWait(readinessProbe, MOTOR_ENTRY_DRAIN_TIMEOUT_MS); } catch { /* reported by readinessProbe */ }
            // An attempt can fail for another reason while a frame is still in USB. Give it the
            // rest of its limit, so that the next update cannot start behind it.
            if (attempt.last && !attempt.timedOut) {
                const open = [...this.pendingWrites].filter(write => write.done);
                await Promise.allSettled(open.map(write => write.done));
                if (open.some(write => this.pendingWrites.has(write))) this.abortStuckWrite();
            }
            if (attempt.fence) await attempt.fence;
            attempt.draining = false;
        }
        if (attempt.timedOut && !this.imageAccepted) {
            const error = new Error(attempt.stopReason || MOTOR_ENTRY_TIMEOUT_ERROR);
            error.bootEntryTimeout = true;
            throw error;
        }
        if (attemptFailed) throw attemptError;
    }

    raisePriority() {
        try {
            const previous = os.getPriority();
            os.setPriority(os.constants.priority.PRIORITY_HIGH);
            this.previousPriority = previous;
            this.logMessage(`Process priority raised to HIGH for the update (was ${previous})`, 'INFO');
        } catch (error) {
            this.previousPriority = undefined;
            this.logMessage(`Could not raise process priority: ${error.message}`, 'WARN');
        }
    }

    restorePriority() {
        if (this.previousPriority === undefined) return;
        try {
            os.setPriority(this.previousPriority);
        } catch (error) {
            this.logMessage(`Could not restore process priority: ${error.message}`, 'WARN');
        }
        this.previousPriority = undefined;
    }

    // Which adapter a log came from: CAN error counts and timings were seen to differ a
    // lot between modules on the same bike, so a log must say which one was used.
    describeAdapter() {
        const dev = this.canbus.canDevice;
        if (!dev || !dev.gs_usb) return null;
        const usb = dev.gs_usb;
        const caps = dev.capabilities || {};
        return `${usb.productName || '?'} by ${usb.manufacturerName || '?'}, serial ${usb.serialNumber || '?'}`
            + (caps.fclk_can ? `, CAN clock ${caps.fclk_can / 1e6} MHz` : '')
            + (caps.features !== undefined ? `, features 0x${caps.features.toString(16)}` : '');
    }

    /**
     * Reason to refuse a file made for the other device, or null. Header byte 2 is 0x80 + the CAN
     * device number (2 motor controller, 3 display); other values do not say and are let through.
     * The page preselects the mode by the same rule (ui/js/firmware-file.js).
     */
    static wrongDeviceFile(fileBuffer, mode) {
        const device = !fileBuffer || fileBuffer.length < 16 ? null : { 0x82: 'motor controller', 0x83: 'display (HMI)' }[fileBuffer[2]];
        const target = String(mode).startsWith('CONTROLER') ? 'motor controller' : 'display (HMI)';
        return device && device !== target ? `the file is for the ${device}, but the mode is for the ${target}.` : null;
    }

    async startUpdateProcedure(fileBuffer,mode="CONTROLER") {
        const startTime = performance.now();
        this.bootEntryAttempts = 0;
        this.manualEntryShown = false;
        this.logToFile = await setupLogger();
        const adapter = this.describeAdapter();
        if (adapter) this.logMessage(`Adapter: ${adapter}`, 'INFO');
        // Placed after setupLogger on purpose: logMessage() calls this.logToFile
        // unconditionally, so anything logged before this line throws internally and
        // never reaches the browser. fw-update-cli.js bypasses the server entirely,
        // which is why the check lives here as well as in the server handler.
        let ok = false;
        let failureReason = '';
        try {
            const wrongFile = FwUpdater.wrongDeviceFile(fileBuffer, mode);
            if (wrongFile) throw `Firmware update aborted before sending anything: ${wrongFile}`;
            const preflight = await this.preflightAdapter();
            if (!preflight.ok) {
                throw `Firmware update aborted before sending anything: ${preflight.reason}. `
                    + 'Reconnect the adapter and try again. Note this checks the USB adapter only '
                    + '— it cannot tell whether the bike is switched on.';
            }
            this.raisePriority();
            let succeeded = false;
            let attemptsRun = 0;
            for (let attempt = 1; attempt <= this.maxUpdateAttempts; attempt++) {
                attemptsRun = attempt;
                const attemptState = { timedOut: false, fence: null, last: attempt >= this.maxUpdateAttempts };
                attemptState.timeout = new Promise(resolve => { attemptState.signalTimeout = resolve; });
                try {
                    if (attempt > 1)
                        this.logMessage(`Retrying whole update, attempt ${attempt}/${this.maxUpdateAttempts}...`, 'INFO');
                    await this.runUpdateAttempt(fileBuffer, mode, attemptState);
                    this.logMessage('Firmware update completed successfully!', 'INFO');
                    succeeded = true;
                    break;
                } catch (error) {
                    failureReason = this.strictChunkEcho ? this.tellHmiFailure(error) : `${error?.message || error}`;
                    if (!this.strictChunkEcho) this.logMessage(error, 'ERROR');
                    if (this.strictChunkEcho || attemptState.timedOut || attempt >= this.maxUpdateAttempts) break;
                    // Let the device drop out of update mode before starting over.
                    this.end = true;   // stop the progress emitter and the frame handler
                    await delay(5000);
                    // No new attempt behind a frame that still hangs: reset the adapter, which
                    // drops it. A reset closes the link, and then there is nothing to retry on.
                    if (this.pendingWrites.size) {
                        await this.fenceAdapter();
                        if (!this.canbus.isConnected()) {
                            failureReason = STUCK_WRITE_ERROR;
                            this.logMessage(STUCK_WRITE_ERROR, 'ERROR');
                            break;
                        }
                    }
                }
            }
            if (!succeeded) {
                this.logMessage(`Firmware update failed after ${attemptsRun} attempt(s).`, 'ERROR');
                if (!this.strictChunkEcho) this.logMessage('Restart the display before trying again - it stays in this state '
                    + 'until it is restarted.', 'ERROR');
            }
            ok = succeeded;
        } catch (error) {
            failureReason = `${error?.message || error}`;
            this.logMessage(error, 'ERROR');
            this.logMessage('Firmware update failed or was not completed.', 'ERROR');
        } finally {
            // Without a fence (the ending of a display update) a frame may still be waiting.
            for (const write of this.pendingWrites) this.keepHungWrite(write.raw);
            this.restorePriority();
            this.end = true
            if (!ok) this.dumpFrameTrace();
            const endTime = performance.now();
            const timeInSeconds = (endTime - startTime) / 1000;
            this.cleanup(); // stop listening to the bus, whatever the outcome
            this.logMessage(`Runtime: ${timeInSeconds}s`,'INFO');
            if(this.ws)
                // The outcome travels with the message. It used to be a bare FW_UPDATE_END
                // on both paths, so a failed flash looked exactly like a finished one.
                this.ws.send(ok ? 'FW_UPDATE_END:OK' : `FW_UPDATE_END:FAILED:${failureReason}`);
            if(this.logToFile && this.logToFile.close)
                await this.logToFile.close();
        }
        return ok;
    }

}

module.exports = FwUpdater;

// tab-firmware.js — ES Module
import {
    socket, state,
    fwUpdateElements, tabButtons, connectCanButton,
    safeSetText,
    addLog, updateWriteControlsGating,
} from './shared.js';
import { firmwareFileKind, modeForKind, modeKind, HEADER_BYTES } from './firmware-file.js';

// Choosing a file is no longer enough on its own: writing firmware over a link that
// is not there used to start regardless and fail 15 s later. The connection half of
// the condition lives in updateWriteControlsGating, which also supplies the reason.
fwUpdateElements.fileInput.onchange = () => {
    updateWriteControlsGating();
    void recogniseFile();
};

// The file header says motor or display: set the mode from it, so nobody has to remember to.
// The updater itself refuses a file for the other device.
let fileKind = null;
let fileRead = 0;
const KIND_NAMES = { motor: 'motor controller', hmi: 'display (HMI)' };
function showFileKind() {
    const info = fwUpdateElements.fileInfo;
    if (!info) return;
    const mode = fwUpdateElements.modeSelect.value;
    const wrong = !!fileKind && modeKind(mode) !== fileKind;
    const special = !!fileKind && mode !== modeForKind(fileKind, null);
    if (!fwUpdateElements.fileInput.files?.length) info.textContent = '';
    else if (!fileKind) info.textContent = 'The file does not say which device it is for. Check the mode above.';
    else if (wrong) info.textContent = `This file is for the ${KIND_NAMES[fileKind]}. The update will be refused in this mode.`;
    else if (special) info.textContent = `Recognised: ${KIND_NAMES[fileKind]} file. The special mode chosen above was kept: check that it is right for this device.`;
    else info.textContent = `Recognised: ${KIND_NAMES[fileKind]} file. The mode was set for it.`
        + (fileKind === 'hmi' ? ' For DPC18 or DPE160 choose its own mode.' : ' For an old motor or a hub motor choose its own mode.');
    info.style.color = wrong || special || !fileKind ? '#b45309' : '';
}
async function recogniseFile() {
    const read = ++fileRead;
    const file = fwUpdateElements.fileInput.files?.[0];
    fileKind = null;
    let kind = null;
    try { if (file) kind = firmwareFileKind(new Uint8Array(await file.slice(0, HEADER_BYTES).arrayBuffer())); } catch { /* shown as not recognised */ }
    if (read !== fileRead) return; // another file was chosen meanwhile
    fileKind = kind;
    fwUpdateElements.modeSelect.value = modeForKind(kind, fwUpdateElements.modeSelect.value);
    showFileKind();
}
fwUpdateElements.modeSelect.onchange = showFileKind;
socket.addEventListener('message', (event) => {
    // A finished update clears the chosen file (websocket.js) without a change event.
    if (typeof event.data === 'string' && event.data.startsWith('FW_UPDATE_END')) setTimeout(showFileKind);
});

// Closing or reloading the page would end an update in the middle (WebUSB) or hide it (server).
const keepPage = (event) => { event.preventDefault(); event.returnValue = ''; };
const guardPage = (on) => window[on ? 'addEventListener' : 'removeEventListener']('beforeunload', keepPage);
socket.addEventListener('message', (event) => {
    if (typeof event.data === 'string' && event.data.startsWith('FW_UPDATE_END')) guardPage(false);
});
socket.addEventListener('close', () => guardPage(false));

fwUpdateElements.startButton.onclick = () => {
    if (!state.isCanConnected) {
        addLog('ERR', 'Cannot start the firmware update: the CANable adapter is not connected.');
        return;
    }
    fwUpdateElements.logArea.innerHTML = '';
    fwUpdateElements.startButton.disabled = true;
    fwUpdateElements.fileInput.disabled = true;
    tabButtons.forEach(button => button.disabled = true);
    connectCanButton.disabled = true;
    const file = fwUpdateElements.fileInput.files[0];
    var reader = new FileReader();
    reader.onload = function (e) {
        const base64Content = e.target.result.split(',')[1];
        socket.send(`FW_UPDATE_START:${fwUpdateElements.modeSelect.value}:${fwUpdateElements.windowInput.value}:${base64Content}`);
        guardPage(true);
        updateFwUpdateProgress(0);
    };
    reader.readAsDataURL(file);
};

fwUpdateElements.clearButton.onclick = () => { fwUpdateElements.logArea.innerHTML = ''; };

export function updateFwUpdateProgress(progress) {
    safeSetText(fwUpdateElements.progressValue, progress);
}

export function addFwUpdateLog(data) {
    const entry = document.createElement('div'); entry.classList.add('log-entry');
    const timeSpan = document.createElement('span'); timeSpan.classList.add('log-time'); timeSpan.textContent = `[${new Date().toLocaleTimeString()}]`;
    const dataSpan = document.createElement('span'); dataSpan.classList.add('log-data');
    dataSpan.textContent = String(data);

    entry.appendChild(timeSpan);
    entry.appendChild(dataSpan);

    fwUpdateElements.logArea.appendChild(entry);
    fwUpdateElements.logArea.scrollTop = fwUpdateElements.logArea.scrollHeight;
}

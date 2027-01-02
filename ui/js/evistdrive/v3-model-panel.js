// evistdrive/v3-model-panel.js — the "eVistDrive Profiles" panel: per HMI level a mode, six
// corrections and two limits, plus the rider/hardware object and live charts of what the settings do.
//
// Two views of the same model (owner 2026-11-16): "Prosty" (default) shows per level the mode,
// Asysta, Moc maks. and Kop na starcie; "Zaawansowany" shows everything. Every setting is
// explained ONCE (legend, or one "?" per section) — never repeated in the level cards.
//
// One source for the rider-facing character of the bike (design: integration/roadmap/
// V3_JEDEN_MODEL_PROJEKT_PL.md, plan V3_PLAN_WDROZENIA_20261114_PL.md). Every protocol call goes
// through v3-model-protocol.js; this file only draws and edits. Until the firmware reports the
// capability bits (8/10 model, 11 rider, 20 Boost) the panel works offline and NEVER sends a write.
import { socket, addLog, state, helpBadge } from '../shared.js';
import * as P from './v3-model-protocol.js';
import { drawLineChart, sample } from './v3-model-charts.js';
import { el, socketReady, markReadNeeded, writeBankAndWait, saveToFlashAndWait, readBankAndWait } from './common.js';
import { markUnsavedInRam, clearUnsavedInRam } from './global-actions.js';

// Chart colours per HMI level (the detailed charts draw five levels at once).
const LEVEL_COLORS = ['#16a34a', '#0ea5e9', '#6366f1', '#f59e0b', '#dc2626'];
// Colour and one-line character per mode (index = P.MODES id).
const MODE_STYLE = [
    { color: '#16a34a', line: 'Spokojnie i oszczędnie: łagodna asysta, długi zasięg.' },
    { color: '#0d9488', line: 'Równa, naturalna asysta na co dzień i w teren.' },
    { color: '#ea580c', line: 'Żwawo: mocna asysta i szybsza reakcja.' },
    { color: '#dc2626', line: 'Bardzo dynamicznie: asysta mocno rośnie z naciskiem.' },
    { color: '#9333ea', line: 'Pełna moc już przy krótkim zakresie nacisku.' },
    { color: '#2563eb', line: 'Charakter jak TRAIL (punkt TRAIL), domyślnie 75 % mocy baterii.' },
];
const modeColor = (id) => MODE_STYLE[id]?.color ?? '#2563eb';

// Corrections 0..100 (50 = factory for the mode). `simple` = shown in the simple view.
const SLIDERS = [
    { key: 'assist', label: 'Asysta', simple: true },
    { key: 'attack', label: 'Narastanie' },
    { key: 'release', label: 'Opadanie' },
    { key: 'start', label: 'Kop na starcie', simple: true, off: true },
    { key: 'carry', label: 'Dopych', off: true },
    { key: 'range', label: 'Pełna asysta przy nacisku (kg)', simple: true },
];

// The ONE place every setting is explained. `adv` = only relevant in the advanced view.
const LEGEND = [
    { name: 'Asysta (Assist)', short: 'Ile silnik dokłada do Twojego nacisku.', full: 'Przełożenie wspomagania w % (ta sama liczba co na HMI): mnoży to, co daje mapa. W prawo więcej asysty przy tym samym nacisku. Tryb pozwala na ×0,5…×2 swojej wartości domyślnej.' },
    { name: 'Moc maks. (Max Power)', short: 'Sufit mocy z baterii na tym poziomie.', full: 'Sufit mocy pobieranej z baterii na tym poziomie. Limit baterii i prądu fazy zostają nadrzędne. Skrajnie w prawo albo „limit sprzętu” (65000) = bez limitu trybu. Mniej W = spokojniej przy wysokiej kadencji i prędkości. Zmiana trybu ustawia jego domyślną moc.' },
    { name: 'Kop na starcie (Start)', short: 'Dodatkowa siła przy ruszaniu z miejsca. 0 = wyłączony.', full: 'Kop przy ruszaniu (stan Start: tylko z postoju, poniżej 6 km/h, gaśnie do 50 obr/min). Liczba = nacisk, przy którym kop jest pełny: w lewo (mniej kg) mocniejszy kop, w prawo słabszy. Skrajnie w prawo = Start wyłączony.' },
    { name: 'Narastanie (Attack)', adv: true, short: 'Jak szybko silnik dochodzi do mocy.', full: 'Jak szybko silnik dochodzi do mocy po naciśnięciu pedału. Liczba = czas od zera do 2/3 prądu silnika (do 100 % ok. 1,5 × dłużej): w lewo szybciej, w prawo łagodniej. Najszybciej 0,27 s (0,4 s do pełnego prądu), jednakowo w każdym trybie.' },
    { name: 'Opadanie (Release)', adv: true, short: 'Jak szybko asysta gaśnie, gdy odpuszczasz.', full: 'Jak szybko wspomaganie opada, gdy odpuszczasz nacisk. Liczba = czas opadania z 2/3 prądu silnika do zera: w lewo szybciej gaśnie, w prawo silnik dłużej trzyma moc.' },
    { name: 'Dopych (Carry)', adv: true },
    { name: 'Pełna asysta przy nacisku', short: 'Przy jakim nacisku asysta dochodzi do 100 %.', full: 'Jaki wysiłek daje pełne wyjście mapy wysiłku. Liczba = nacisk (przy 60 obr/min), przy którym asysta dochodzi do 100 %: w lewo pełna asysta przy lżejszym nacisku, w prawo trzeba mocniej nacisnąć.' },
    { name: 'Max Torque', adv: true, short: 'Sufit momentu silnika (% dozwolonego Iq, nie Nm).', full: 'Sufit momentu silnika: ułamek dozwolonego prądu Iq. Obcina mapę i kop Start; najbardziej czuć go pod górę i przy ruszaniu. Zmiana trybu ustawia jego domyślny Max Torque.' },
    { name: 'Miniwykres', short: 'Asysta, Kop i pasek Mocy w jednym polu (ilustracja).', full: 'Jeden wykres w karcie, poglądowy (serie nie mają wspólnej osi). Asysta (kolor trybu): prąd od nacisku przy 60 obr/min, po korekcie Asysty i nacisku pełnej asysty, z minimum asysty, obcięty przez Max Torque. Kop (żółta przerywana linia z polem): dodatkowy prąd przy przykładowym ruszaniu z miejsca w czasie 0–4 s — nacisk 12 kg, kadencja rośnie o 15 obr/min na sekundę; narasta w ok. 0,3 s, gaśnie z kadencją między 25 a 50 obr/min (w firmware także przy 12 km/h) i kończy się najpóźniej po 4 s; wysokość zależy od Max Torque i korekty Kopu. Moc (szary pasek „W” na dole): ustawiona Moc maks. na tle mocy baterii (skonfigurowany prąd × napięcie; przed odczytem 15 A × 48 V); pionowa kreska = domyślna moc trybu; „bez limitu” = pełny, jaśniejszy pasek. Liczone z wartości na ekranie, nie z pomiaru.' },
    { name: 'Pierwszeństwo', short: 'Hamulec, błędy, stop i jazda wstecz zawsze wygrywają.', full: 'Hamulec, błędy, stop i jazda wstecz mają zawsze pierwszeństwo przed każdym ustawieniem trybu. Korekty są osobne dla każdego poziomu, także gdy kilka poziomów ma ten sam tryb.' },
];

const PRESSURE_HELP = 'Start z miejsca: najmniejszy nacisk, przy którym wspomaganie rusza, gdy koło stoi (wymaga też obrotu korby). '
    + 'Start w czasie jazdy: próg, gdy koło się toczy (powyżej 3 km/h); ten sam próg jest „trafieniem” dla minimum asysty — jadące wspomaganie gaśnie, gdy przez ok. pół obrotu korby (poniżej 40 obr/min: cały obrót) nacisk ani razu go nie przekroczy. Nie może być większy niż start z miejsca. '
    + 'Wartości są faktycznym progiem zadziałania V3 (dokładność czujnika ok. ±0,3 kg); dolna granica obu progów to ok. 1,5 kg (szum czujnika 10 mV) — niższa wartość działa jak 1,5 kg.';

const VIEW_KEY = 'evdProfilesView';
function loadView() {
    try { return globalThis.localStorage?.getItem(VIEW_KEY) === 'advanced' ? 'advanced' : 'simple'; } catch { return 'simple'; }
}
function saveView(view) {
    try { globalThis.localStorage?.setItem(VIEW_KEY, view); } catch { /* private window: the choice just is not remembered */ }
}

const model = {
    levels: P.factoryLevels(),
    baseline: null, // what the bike held at the last read; null = never read
    rider: P.factoryRider(),
    riderBaseline: null,
    riderWire: null, // read-only historical option bytes from the motor
    boost: P.boostDefaults(), // 0x6038 settings, its own command (bit 20)
    boostBaseline: null,
    boostSaved: null, // b6 bit 0 of the last read: stored permanently by the controller
    boostPending: false, // our own accepted write that the controller has not reported as stored yet
    revision: { levels: 0, rider: 0, boost: 0 }, // counts edits on screen
    save: null, // while a save runs: { values, revision, epoch, locked }
    boostLevel: 4, // index of the level in the Boost W preview
    generation: null,
    client: null,
    caps: null,
    discovered: false,
    rangeKnown: true,
    note: '',
    chartLevel: 2, // index 0..4 of the level drawn in the Start chart
    chartCadence: 60,
    chartForce: 12,
    view: loadView(),
    // open state of the collapsible sections, kept across re-renders
    open: { legend: false, pressure: true, boost: true, rider: false, charts: false, hardware: false },
};

const seconds = (ms) => `${(ms / 1000).toFixed(ms >= 10000 ? 0 : 2).replace(/\.?0+$/, '')} s`;
const fmtPercent = (value) => `${(Math.round(value * 10) / 10).toString().replace('.', ',')} %`;
const fmtNum = (value, digits = 2) => value.toFixed(digits).replace('.', ',');
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

let connectionEpoch = 0;
socket.addEventListener?.('message', (event) => {
    if (typeof event.data === 'string' && /^CAN_DEVICE_STATUS:(?!CONNECTED(?:$|:))/.test(event.data)) {
        connectionEpoch++;
        model.readOk = { levels: false, rider: false, boost: false };
    }
});
socket.addEventListener?.('close', () => { connectionEpoch++; model.readOk = { levels: false, rider: false, boost: false }; });

function clientFor() {
    if (!model.client) model.client = P.createModelClient(P.createSocketTransport(socket));
    return model.client;
}

/** Name of the V3 mode assigned to an HMI level 1..5 (on screen model), or null. */
export const v3ModeNameForLevel = (hmiLevel) => P.MODES[model.levels[hmiLevel - 1]?.mode]?.name ?? null;
export const v3ModelCanWrite = () => !!(model.caps?.model && model.caps.modelWritable);
export const v3RiderCanWrite = () => P.riderSupported(model.caps);
const canPersist = () => v3ModelCanWrite() || v3RiderCanWrite();
export const v3ModelIsDirty = () => !!model.baseline
    && !P.levelsEqual(model.levels, model.baseline);
const riderDirty = () => !model.riderBaseline || ['iqMinLow', 'iqMinHigh'].some((key) => model.rider[key] !== model.riderBaseline[key]);
export const v3BoostCanWrite = () => !!model.caps?.boost;
const BOOST_LABELS = Object.freeze({
    enabled: 'wł./wył.', duration: 'czas', allModes: 'tryby', strength: 'siła', extraDeciamp: 'prąd', legacyCurrent: 'prąd', autoSPlus: 'autoboost S+',
});
const boostFields = (value) => { const { saved, ...fields } = value; return fields; };
const boostEqual = (a, b) => a.schema === b.schema && Object.keys(BOOST_LABELS).every((key) => a[key] === b[key]);
// A controller that says it has no Boost never has a Boost change: nothing listed, nothing sent.
const boostDirty = () => !!model.boostBaseline && !(model.caps && !model.caps.boost) && !boostEqual(model.boost, model.boostBaseline);
const readDone = () => !!(model.baseline || model.riderBaseline || model.boostBaseline);
const isAdvanced = () => model.view === 'advanced';

// Native values are derived from the same model helpers used by the charts.
export function nativeValue(level, key, t0 = 30) {
    const eff = P.effectiveValues(level);
    if (key === 'assist') return eff.ratioPct;
    if (key === 'attack') return eff.attackRealMs / 1000;
    if (key === 'release') return eff.releaseMs / 1000;
    if (key === 'start') return P.startFullForceKg(level, t0) ?? 0;
    if (key === 'carry') {
        const limits = P.carryLimits(level, model.caps?.carryPush ? true : !!model.caps?.carryV2);
        return model.caps?.carryPush ? limits.m : limits.pct;
    }
    return P.fullEffortKg(60, level, t0);
}

export function nativeToCorrection(level, key, value, t0 = 30) {
    if (key === 'carry' && model.caps?.carryPush && value > 5) return { correction: 100, clipped: true };
    const off = key === 'start' || key === 'carry';
    if (off && value === 0) return { correction: 0, clipped: false };
    const first = off ? 1 : 0;
    const values = Array.from({ length: 101 - first }, (_, i) => {
        const correction = i + first;
        return { correction, value: nativeValue({ ...level, [key]: correction }, key, t0) };
    });
    const min = Math.min(...values.map((v) => v.value));
    const max = Math.max(...values.map((v) => v.value));
    const closest = values.reduce((a, b) => Math.abs(b.value - value) < Math.abs(a.value - value) ? b : a);
    return { correction: closest.correction, clipped: value < min - 1e-9 || value > max + 1e-9 };
}

// Bases are in tenths of a kilogram, as stored in object 5.
export function levelsToBase(levels, fromT0, toT0) {
    if (fromT0 === toT0) return { levels: P.cloneLevels(levels), unreachable: [] };
    const unreachable = [];
    const converted = levels.map((source, i) => {
        const level = { ...source };
        for (const key of ['range', 'start']) {
            if (key === 'start' && source.start === 0) continue;
            const requested = nativeValue(source, key, fromT0 / 10);
            level[key] = nativeToCorrection(source, key, requested, toT0 / 10).correction;
            const actual = nativeValue(level, key, toT0 / 10);
            /* the sliders have steps: only a real difference is worth a word */
            if (Math.abs(requested - actual) > 0.5) unreachable.push({ level: i + 1, key, requested, actual });
        }
        return level;
    });
    return { levels: converted, unreachable };
}
const FILE_KG_UNKNOWN = 'Stary plik: sprawdź nacisk w kg w poziomach, może być inny niż przy zapisie.';
/** The kilograms of the levels are only right with the motor's own base: a motor that has one must have answered in this read. */
const baseKnown = () => !v3RiderCanWrite() || !!model.readOk?.rider;
/** Levels and base from two different reads may belong to two motors: a file must not join them. */
const fileBase = () => !v3RiderCanWrite() && !model.riderBaseline ? 600 : (model.riderBaseline && model.levelsRead === model.riderRead ? motorT0() : undefined);
const BASE_MISSING = 'Odczyt z roweru nie jest pełny. Odczytaj ustawienia jeszcze raz.';
const motorT0 = () => model.riderBaseline?.riderStrengthX10kg ?? 600;
const conversionNotes = (items) => items.map(({ level, key, requested, actual }) =>
    `P${level} ${key === 'range' ? 'pełna asysta' : 'kop na starcie'}: miało być ${fmtNum(requested, 1)} kg, ten silnik pozwala na ${fmtNum(actual, 1)} kg`);

export function changeModeNative(level, mode, t0 = 30) {
    const next = { ...level, mode };
    let clipped = false;
    for (const { key } of SLIDERS) {
        if (key === 'carry') continue;
        const result = nativeToCorrection(next, key, nativeValue(level, key, t0), t0);
        next[key] = result.correction;
        clipped ||= result.clipped;
    }
    return { level: next, clipped };
}

const nativeDigits = (key) => key === 'carry' && model.caps?.carryPush ? 1 : key === 'assist' || key === 'carry' ? 0 : key === 'start' || key === 'range' ? 1 : 2;
const nativeText = (level, key, t0 = 30) => {
    const value = nativeValue(level, key, t0);
    if ((key === 'start' || key === 'carry') && value === 0) return 'wył.';
    const n = (v, digits = nativeDigits(key)) => String(Number(v.toFixed(digits))).replace('.', ',');
    if (key === 'carry') {
        const limits = P.carryLimits(level, model.caps?.carryPush ? true : !!model.caps?.carryV2);
        /* Newer motors keep at least 2/3 of the assistance and never add any. */
        const pct = model.caps?.carryPush ? clamp(limits.pct, 67, 100) : limits.pct;
        if (model.caps?.carryPush) return `najwyżej ${n(limits.m, 1)} m lub ${n(limits.s, 1)} s · siła ${n(pct, 0)} %${limits.m > 2 ? ' (poza EN 15194)' : ''}`;
        return `siła ${n(pct)} % · najwyżej ${n(limits.s, 1)} s lub ${n(limits.m, 1)} m${limits.m > 2 ? ' (poza EN 15194)' : ''}`;
    }
    return `${n(value)} ${key === 'assist' ? '%' : key === 'attack' || key === 'release' ? 's' : 'kg'}`;
};
export function describeEffective(level, key) { return nativeText(level, key); }

function capsSummary(caps) {
    const yes = (b, text) => `${text}: ${b ? 'tak' : 'nie'}`;
    return [yes(caps.model, 'model (bit 8)'), yes(caps.modelWritable, 'zapis modelu (bit 10)'), yes(caps.rider, 'rowerzysta i sprzęt (bit 11)'), yes(caps.riderHold, 'minimum asysty (bit 12)'), yes(caps.riderMapV2, 'mapa nacisku v2 (bit 13)'), yes(caps.carryV2, 'Dopych do 20 km/h (bit 16)'), yes(caps.boost, 'Boost (bit 20)')].join(', ');
}

function statusText() {
    if (!model.discovered) return 'Nie sprawdzono, czy sterownik obsługuje model V3. Wartości poniżej to preset fabryczny lub plik.';
    if (!model.caps) return 'Sterownik nie odpowiedział na zapytanie o model V3 (starszy firmware albo brak połączenia). Panel działa tylko offline — zapis zablokowany, ramki zapisu nie są wysyłane.';
    const persist = P.PERSIST_TEXT[model.caps.persistState] ?? '';
    const blocked = [];
    if (!v3ModelCanWrite()) blocked.push('zapis poziomów zablokowany');
    if (!v3RiderCanWrite()) blocked.push('zapis „Rowerzysta i sprzęt” zablokowany');
    return `Firmware zgłasza: ${capsSummary(model.caps)}.${blocked.length ? ` ${blocked.join('; ')} (brak bitu w firmware — nic nie jest wysyłane).` : ''}`
        + ` Generacja ${model.generation ?? model.caps.generation}${persist ? `, ${persist}` : ''}.`;
}

function levelWarning(level) {
    const mode = P.MODES[level.mode];
    const out = [];
    if (level.start === 0) out.push('Kop na starcie = 0: kop przy ruszaniu wyłączony.');
    if (level.carry === 0) out.push('Dopych = 0: wyłączony.');
    if (level.maxPowerW !== P.HW_POWER_W && level.maxPowerW < P.modeDefaultPowerW(mode.id)) {
        out.push(`Moc maks. poniżej domyślnej dla ${mode.name} (${P.modeDefaultPowerW(mode.id)} W): moc obcięta wcześniej niż fabrycznie.`);
    }
    if (level.maxTorquePct < mode.torquePct) out.push(`Max Torque poniżej domyślnego (${mode.torquePct} %): obcina też kop na starcie.`);
    return out;
}

// ---- small DOM helpers ------------------------------------------------------------------

function node(tag, className, text) {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text !== undefined) n.textContent = text;
    return n;
}

function button(text, className, onClick, { id, disabled = false, title = '' } = {}) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = className; b.textContent = text;
    if (id) b.id = id;
    b.disabled = disabled; b.title = title;
    b.addEventListener('click', onClick);
    return b;
}

/** Collapsible section; its open state survives re-renders. */
function section(key, title, { id, className = '', help } = {}) {
    const box = document.createElement('details');
    box.className = `ebics-card evd-v3-sec ${className}`.trim();
    if (id) box.id = id;
    box.open = !!model.open[key];
    const summary = node('summary', 'ebics-card-title evd-v3-sec-title');
    summary.append(node('span', '', title));
    if (help) summary.appendChild(helpBadge(help));
    box.appendChild(summary);
    box.addEventListener('toggle', () => {
        model.open[key] = box.open;
        if (key === 'charts' && box.open) refreshCharts();
    });
    return box;
}

/**
 * A big slider: label, value badge (or a number field in the advanced view), a small ↺ reset
 * icon and a thick range input. `get()` returns the slider position after the model changed.
 */
function bigSlider(o) {
    const row = node('div', 'evd-sl');
    const head = node('div', 'evd-sl-head');
    const label = node('label', 'evd-sl-label', o.label);
    label.htmlFor = o.id;
    const input = document.createElement('input');
    input.type = 'range'; input.className = 'evd-range'; input.id = o.id;
    input.min = String(o.min); input.max = String(o.max); input.step = String(o.step);
    let badge;
    if (o.numberAria) {
        badge = document.createElement('input');
        badge.type = 'number'; badge.className = 'evd-sl-badge evd-sl-number';
        badge.min = String(o.numberMin ?? o.min); badge.max = String(o.numberMax ?? o.max); badge.step = String(o.numberStep ?? o.step);
        badge.setAttribute('aria-label', o.numberAria);
    } else {
        badge = node('span', 'evd-sl-badge');
        badge.setAttribute('aria-hidden', 'true');
    }
    const sub = o.sub ? node('span', 'evd-sl-sub') : null;
    const reset = o.reset ? button('↺', 'evd-sl-reset', () => { if (o.onReset) o.onReset(); else o.onInput(o.reset.value()); show(); }, { title: o.reset.title }) : null;
    if (reset) reset.setAttribute('aria-label', `${o.label}: ${o.reset.title}`);
    head.append(label, ...(sub ? [sub] : []), ...(reset ? [reset] : []), badge);
    row.append(head, input);
    function show() {
        const pos = o.get();
        input.value = String(pos);
        input.style.setProperty('--fill', `${((clamp(pos, o.min, o.max) - o.min) / (o.max - o.min)) * 100}%`);
        if (o.band) { const [lo, hi] = o.band(); input.style.setProperty('--band-lo', `${lo}%`); input.style.setProperty('--band-hi', `${hi}%`); input.classList.add('has-band'); }
        if (o.numberAria) badge.value = String(o.numberValue ? o.numberValue(pos) : pos); else badge.textContent = o.badge(pos);
        input.setAttribute('aria-valuetext', o.badge(pos));
        if (sub) {
            sub.textContent = o.sub(pos);
            if (o.subTitle) sub.title = o.subTitle();
            sub.classList.toggle('is-fallback', !!o.subFlag?.());
        }
        row.classList.toggle('is-default', !!o.isDefault?.(pos));
    }
    input.addEventListener('input', () => { o.onInput(Number(input.value)); show(); });
    if (o.numberAria) {
        badge.addEventListener('change', () => {
            const v = Number(badge.value);
            if (badge.value !== '' && Number.isFinite(v)) { if (o.onNumber) o.onNumber(v); else o.onInput(clamp(v, o.min, o.max)); }
            show();
        });
    }
    if (o.disabled) [input, badge, reset].forEach((x) => { if (x) { x.disabled = true; x.dataset.locked = '1'; } });
    show();
    return { row, show };
}

// ---- level cards --------------------------------------------------------------------------

function afterLevelEdit(index) {
    refreshWarnings(index);
    refreshMini(index);
    markEdited(index);
    refreshCharts();
    refreshBoostState();
}

/** Slider step in native units per setting. */
const NATIVE_STEP = { assist: 1, attack: 0.01, release: 0.01, start: 0.1, carry: 1, range: 0.1 };
/** Room past the strongest/weakest value where the slider means "off" (Start: right end, Carry: 0). */
const START_OFF_ROOM_KG = 6;

/**
 * One axis per setting, the same for every level and mode (owner 2026-11-17: the same slider
 * position must mean the same value on every level). It spans every value any mode can reach
 * (x0.5..x2 of each mode default); the band a level's mode can reach is drawn on the track.
 */
export function nativeAxis(key, t0 = 30) {
    if (key === 'carry' && model.caps?.carryPush) return { min: 0, max: 5, step: 0.1 };
    const first = key === 'start' || key === 'carry' ? 1 : 0;
    const values = P.MODES.flatMap((mode) => [first, 100].map((c) => nativeValue({ ...P.factoryLevels()[0], mode: mode.id, [key]: c }, key, t0)));
    const step = NATIVE_STEP[key];
    let min = Math.floor(Math.min(...values) / step) * step;
    let max = Math.ceil(Math.max(...values) / step) * step;
    if (key === 'carry') min = 0;
    if (key === 'start') max = Math.ceil(max + START_OFF_ROOM_KG);
    return { min, max, step };
}

/** Slider position (native) -> correction for this level; snaps to the mode's band, handles "off". */
export function axisToCorrection(level, key, value, t0 = 30) {
    const first = key === 'start' || key === 'carry' ? 1 : 0;
    const ends = [first, 100].map((c) => nativeValue({ ...level, [key]: c }, key, t0));
    const lo = Math.min(...ends), hi = Math.max(...ends);
    if (key === 'carry' && value < lo / 2) return 0;
    if (key === 'start' && value > hi + START_OFF_ROOM_KG / 2) return 0;
    return nativeToCorrection(level, key, clamp(value, lo, hi), t0).correction;
}

function carryNote() {
    const text = model.caps?.carryPush
        ? 'Tyle najwyżej silnik jeszcze pcha po zatrzymaniu korby. Lekkie pchnięcie daje ok. 1/3 tej długości, mocne całą. Kończy się na czasie albo drodze, co przyjdzie pierwsze.'
        : 'Tyle najwyżej silnik jeszcze pcha po zatrzymaniu korby. Kończy się na czasie albo drodze, co przyjdzie pierwsze. Ten silnik może skrócić dopych do 2 m.';
    return node('p', 'evd-v3-muted evd-v3-carry-note', text);
}

function correctionSlider(index, spec) {
    const level = model.levels[index];
    const sliderLabel = spec.key === 'carry' ? (model.caps?.carryPush ? 'Dopych (najwyżej, m)' : 'Dopych (siła, %)') : spec.label;
    const t0 = (model.riderBaseline ? model.rider : P.factoryRider()).riderStrengthX10kg / 10;
    const disabled = spec.key === 'range' && (!model.rangeKnown || (model.caps && !model.caps.rider));
    const at = (v) => ({ ...level, [spec.key]: v });
    const first = spec.off ? 1 : 0;
    const axis = nativeAxis(spec.key, t0);
    const pos = () => {
        if (spec.off && level[spec.key] === 0) return spec.key === 'start' ? axis.max : 0;
        return nativeValue(level, spec.key, t0);
    };
    const pct = (v) => ((clamp(v, axis.min, axis.max) - axis.min) / (axis.max - axis.min)) * 100;
    const band = () => {
        const ends = [first, 100].map((c) => nativeValue(at(c), spec.key, t0));
        return [pct(Math.min(...ends)), pct(Math.max(...ends))];
    };
    const endpoint = (v) => nativeText(at(v), spec.key, t0);
    let caption;
    const s = bigSlider({
        id: `evdV3-${index}-${spec.key}`, label: sliderLabel, min: axis.min, max: axis.max, step: axis.step,
        get: pos, badge: () => nativeText(level, spec.key, t0), band,
        numberAria: isAdvanced() ? `${sliderLabel}, poziom ${index + 1}` : null,
        numberStep: 'any',
        numberValue: () => (spec.off && level[spec.key] === 0 ? 0 : Number(nativeValue(level, spec.key, t0).toFixed(nativeDigits(spec.key)))),
        onNumber: (v) => {
            level[spec.key] = spec.off && v === 0 ? 0 : nativeToCorrection(level, spec.key, v, t0).correction;
            update();
        },
        isDefault: () => level[spec.key] === 50,
        reset: { title: 'domyślna wartość trybu', value: () => null },
        onReset: () => { level[spec.key] = 50; update(); },
        disabled,
        onInput: (raw) => { level[spec.key] = axisToCorrection(level, spec.key, Number(raw), t0); update(); },
    });
    function update() {
        if (caption) caption.textContent = details();
        afterLevelEdit(index);
    }
    function details() {
        const label = spec.key === 'start' ? 'pełny kop przy ' : spec.key === 'range' ? 'pełna asysta przy ' : '';
        const span = (v) => endpoint(v);
        const ends = [first, 100].sort((a, b) => nativeValue(at(a), spec.key, t0) - nativeValue(at(b), spec.key, t0));
        if (spec.key === 'range') return `przy 60 obr/min · od ${span(ends[0])} do ${span(ends[1])}`;
        const warning = spec.key === 'assist' && nativeValue(level, 'assist', t0) > 1000 ? ' · HMI: maks. 1000%' : '';
        const part = spec.key === 'attack' ? ` do 2/3 prądu (do 100 % ok. ${fmtNum(nativeValue(level, 'attack', t0) / P.RATE_SCALE, 1)} s)` : spec.key === 'release' ? ' z 2/3 prądu' : '';
        if (spec.key === 'carry') {
            const text = nativeText(level, spec.key, t0);
            if (model.caps?.carryPush) return text;
            return `${text} · tryb: ${Math.round(nativeValue(at(ends[0]), spec.key, t0))}–${Math.round(nativeValue(at(ends[1]), spec.key, t0))} %`;
        }
        return `${label}${nativeText(level, spec.key, t0)}${part} · tryb: ${span(ends[0])}–${span(ends[1])}${warning}`;
    }
    if (isAdvanced() || spec.key === 'range') {
        caption = node('div', 'evd-v3-effective', details());
        s.row.appendChild(caption);
    }
    return s.row;
}

// ---- battery power source: configured battery current x selected system voltage (P1) ------
// The firmware derives every mode's default Max Power from it (share x battery power). Until P1
// is read the panel uses the firmware fallback 15 A x 48 V and says so next to the slider.
const powerSource = { currentA: P.POWER_SOURCE_DEFAULT.currentMa / 1000, voltageV: P.POWER_SOURCE_DEFAULT.voltageV, known: false };

/** P1 values the panel follows: the Limits tab draft once P1 was read (edits included), else the last read. */
function p1Source() {
    const received = state.ebicsCompatibilityReceived?.p1 ? state.ebicsCompatibilityDraft?.p1 : null;
    const p1 = received || state.lastControllerP1 || state.controllerParams1;
    const currentA = Number(p1?.current_limit);
    const voltageV = Number(p1?.system_voltage);
    return currentA > 0 && voltageV > 0 ? { currentA, voltageV, known: true }
        : { currentA: P.POWER_SOURCE_DEFAULT.currentMa / 1000, voltageV: P.POWER_SOURCE_DEFAULT.voltageV, known: false };
}

/**
 * Take the battery power from P1 (P.setPowerSource) and return true when it changed. Levels not
 * read from the bike that still sit on the old mode default follow the new default.
 */
export function syncV3PowerSource() {
    const next = p1Source();
    if (next.currentA === powerSource.currentA && next.voltageV === powerSource.voltageV && next.known === powerSource.known) return false;
    const before = P.MODES.map((m) => P.modeDefaultPowerW(m.id));
    P.setPowerSource(Math.round(next.currentA * 1000), next.voltageV);
    Object.assign(powerSource, next);
    if (!model.baseline) {
        model.levels.forEach((level) => {
            if (level.maxPowerW === before[level.mode]) level.maxPowerW = P.modeDefaultPowerW(level.mode);
        });
    }
    return true;
}
/** Called on a fresh P1 frame (index.js) and when the Limits tab edits it: redraw if it changed. */
export function onPowerSourceChanged() {
    if (syncV3PowerSource()) renderPanel();
}
const fmtSource = () => `${String(powerSource.currentA).replace('.', ',')} A × ${powerSource.voltageV} V`;
export const v3PowerSourceKnown = () => powerSource.known;

// Simple-view power slider: POWER_MIN .. battery power in 10 W steps; one stop past it = no mode
// limit (65000), where only the battery and phase current limit.
const POWER_MIN = 100;
const POWER_STEP = 10;
const powerMax = () => Math.max(POWER_MIN + POWER_STEP, Math.floor(batteryPowerW() / POWER_STEP) * POWER_STEP);
const powerHwPos = () => powerMax() + POWER_STEP;
const powerPos = (w) => (w === P.HW_POWER_W ? powerHwPos() : clamp(w, POWER_MIN, powerMax()));

function powerSlider(index) {
    const level = model.levels[index];
    return bigSlider({
        id: `evdV3-${index}-power`, label: 'Moc maks.', min: POWER_MIN, max: powerHwPos(), step: POWER_STEP,
        get: () => powerPos(level.maxPowerW),
        badge: () => (level.maxPowerW === P.HW_POWER_W ? 'bez limitu' : `${level.maxPowerW} W`),
        sub: () => (powerSource.known ? `z ${fmtSource()}` : `przyjęto ${fmtSource()}`),
        subTitle: () => (powerSource.known
            ? `Moc baterii ${batteryPowerW()} W = prąd baterii × napięcie systemu (zakładka Limits).`
            : `Przyjęto ${fmtSource()} (wartość zastępcza firmware) — odczytaj z roweru, żeby suwak i domyślne moce liczyły się z Twojej baterii.`),
        subFlag: () => !powerSource.known,
        isDefault: () => level.maxPowerW === P.modeDefaultPowerW(level.mode),
        reset: { title: 'domyślna moc trybu', value: () => powerPos(P.modeDefaultPowerW(level.mode)) },
        onInput: (pos) => {
            level.maxPowerW = pos >= powerHwPos() ? P.HW_POWER_W : clamp(Math.round(pos), POWER_MIN, powerMax());
            afterLevelEdit(index);
        },
    }).row;
}

function refreshWarnings(index) {
    const box = el(`evdV3Warn-${index}`);
    if (!box) return;
    const lines = levelWarning(model.levels[index]);
    if (!lines.length) { box.replaceChildren(); return; }
    const badge = helpBadge(lines.join(' '));
    badge.classList.add('evd-warn-badge');
    badge.setAttribute('aria-label', `Uwagi do poziomu ${index + 1}: ${lines.length}`);
    box.replaceChildren(badge);
}

function markEdited(index) {
    model.revision.levels++;
    el(`evdV3Card-${index}`)?.classList.add('is-edited');
    model.saveResult = null;
    markUnsavedInRam();
}

function limitsRow(index) {
    const level = model.levels[index];
    const wrap = node('div', 'evd-v3-limits');
    const mode = P.MODES[level.mode];

    const power = node('label', 'evd-v3-limit');
    const hw = level.maxPowerW === P.HW_POWER_W;
    const hwBox = document.createElement('input');
    hwBox.type = 'checkbox'; hwBox.checked = hw;
    hwBox.setAttribute('aria-label', `Moc maks.: limit sprzętu, poziom ${index + 1}`);
    const watts = document.createElement('input');
    watts.type = 'number'; watts.min = '50'; watts.max = '64999'; watts.step = '10';
    watts.className = 'form-input'; watts.disabled = hw;
    watts.value = hw ? '' : String(level.maxPowerW);
    watts.setAttribute('aria-label', `Max Power w watach, poziom ${index + 1}`);
    const onPower = () => {
        if (hwBox.checked) { level.maxPowerW = P.HW_POWER_W; watts.disabled = true; watts.value = ''; }
        else {
            watts.disabled = false;
            if (!watts.value) watts.value = String(P.modeDefaultPowerW(mode.id));
            level.maxPowerW = Math.round(Number(watts.value));
        }
        afterLevelEdit(index);
    };
    hwBox.addEventListener('change', onPower);
    watts.addEventListener('change', onPower);
    power.append(node('span', 'evd-v3-label', 'Moc maks.'), watts, node('span', 'evd-v3-unit', 'W'), hwBox, node('span', 'evd-v3-unit', 'limit sprzętu'));
    power.title = `Domyślnie ${P.modeDefaultPowerW(mode.id)} W (${powerSource.known ? 'z' : 'przyjęto'} ${fmtSource()}, bateria ${batteryPowerW()} W)`;

    const torque = node('label', 'evd-v3-limit');
    const pct = document.createElement('input');
    pct.type = 'number'; pct.min = '1'; pct.max = '100'; pct.step = '1';
    pct.className = 'form-input'; pct.value = String(level.maxTorquePct);
    pct.setAttribute('aria-label', `Max Torque w procentach, poziom ${index + 1}`);
    pct.addEventListener('change', () => {
        level.maxTorquePct = Math.round(Number(pct.value));
        afterLevelEdit(index);
    });
    torque.append(node('span', 'evd-v3-label', 'Max Torque'), pct, node('span', 'evd-v3-unit', `% (dom. ${mode.torquePct})`));
    wrap.append(power, torque);
    return wrap;
}

// ---- one mini chart per level card: Asysta + Kop na starcie + Moc maks. -----------------
// Illustrative, not one physical axis (owner 2026-11-16). In one box:
//  - Asysta: effort map output vs pedal force at 60 rpm (mode colour);
//  - Kop: extra start current over 0..4 s of an example start — rises, then fades with cadence
//    (yellow, dashed, translucent fill), its own time axis across the same width;
//  - Moc: thin horizontal bar along the bottom — set Max Power against the battery power
//    (configured current x voltage), tick = mode default, labelled "W".

const SVG_NS = 'http://www.w3.org/2000/svg';
const MINI_W = 200;
const MINI_H = 70;
const PLOT_BOTTOM = 52; // curves live in 0..52, the power bar below
const PLOT_YMAX = 1.08;
const BAR_Y = 59;
const BAR_H = 6;
const BAR_X0 = 6;
const BAR_X1 = 182; // room for the "W" label on the right
const POWER_COLOR = '#475569';
const KOP_COLOR = '#ca8a04';
function svgEl(tag, attrs) {
    const n = document.createElementNS(SVG_NS, tag);
    Object.entries(attrs).forEach(([k, v]) => n.setAttribute(k, String(v)));
    return n;
}
const plotY = (y) => PLOT_BOTTOM - (clamp(y, 0, PLOT_YMAX) / PLOT_YMAX) * (PLOT_BOTTOM - 3);
function plotPath(pts, xMax) {
    return pts.map(([x, y], i) => `${i ? 'L' : 'M'}${((x / xMax) * MINI_W).toFixed(1)},${plotY(y).toFixed(1)}`).join(' ');
}
const areaOf = (d) => `${d} L${MINI_W},${PLOT_BOTTOM} L0,${PLOT_BOTTOM} Z`;

/** Battery power = the default of a mode with a 100 % share (configured current x voltage). */
export function batteryPowerW() {
    const full = P.MODES.find((m) => m.powerPct === 100) ?? P.MODES[0];
    return Math.round((P.modeDefaultPowerW(full.id) * 100) / full.powerPct);
}
/** Set power as a share of the battery power (no mode limit = 1). */
export function powerShare(level) {
    if (level.maxPowerW === P.HW_POWER_W) return 1;
    return clamp(level.maxPowerW / Math.max(1, batteryPowerW()), 0, 1);
}

// Kop: example start from standstill — pedal force 12 kg, cadence rising 15 rpm per second; the
// extra start target rises in ~0.3 s, fades with cadence 25 -> 50 rpm and ends at 4 s.
const START_DEMO = { forceKg: 12, rpmPerS: 15, riseS: 0.3, endS: 4 };
export function startDemoShare(level, tS) {
    if (tS >= START_DEMO.endS) return 0;
    const rise = Math.min(1, tS / START_DEMO.riseS);
    return P.startTarget(START_DEMO.forceKg, level, model.rider.riderStrengthX10kg / 10) * rise * P.startFade(tS * START_DEMO.rpmPerS);
}

function miniChart(index) {
    const wrap = node('div', 'evd-v3-combo');
    const box = node('div', 'evd-v3-combo-plot');
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'evd-v3-mini');
    svg.setAttribute('viewBox', `0 0 ${MINI_W} ${MINI_H}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('role', 'img');
    svg.id = `evdV3Mini-${index}`;
    const w = node('span', 'evd-v3-combo-w', 'W');
    w.setAttribute('aria-hidden', 'true');
    box.append(svg, w);
    const legend = node('div', 'evd-v3-combo-legend');
    legend.setAttribute('aria-hidden', 'true');
    [['is-support', 'Asysta'], ['is-kop', 'Kop'], ['is-power', 'Moc']].forEach(([cls, text]) => {
        const item = node('span', cls);
        item.append(node('i'), text);
        legend.appendChild(item);
    });
    wrap.append(box, legend);
    drawMini(svg, index);
    return wrap;
}

function drawMini(svg, index) {
    const level = model.levels[index];
    const color = modeColor(level.mode);
    const thin = { 'vector-effect': 'non-scaling-stroke' };
    // Asysta
    const t0 = model.rider.riderStrengthX10kg / 10;
    const xMaxF = Math.max(10, P.effortOutput(0, 60, level, t0).tMax * 1.2);
    const support = sample((f) => P.rideOutput(f, 60, level, model.rider), xMaxF, 48);
    const supportD = plotPath(support, xMaxF);
    // Kop (time axis 0..4.4 s)
    const xMaxT = START_DEMO.endS + 0.4;
    const kop = sample((t) => startDemoShare(level, t), xMaxT, 66);
    const kopD = plotPath(kop, xMaxT);
    // Moc bar
    const battery = Math.max(1, batteryPowerW());
    const noLimit = level.maxPowerW === P.HW_POWER_W;
    const span = BAR_X1 - BAR_X0;
    const fill = Math.max(BAR_H, powerShare(level) * span);
    const defX = BAR_X0 + clamp(P.modeDefaultPowerW(level.mode) / battery, 0, 1) * span;
    svg.replaceChildren(
        svgEl('path', { 'data-series': 'support-area', d: areaOf(supportD), fill: color, 'fill-opacity': 0.14, stroke: 'none' }),
        svgEl('path', { 'data-series': 'kop-area', d: areaOf(kopD), fill: KOP_COLOR, 'fill-opacity': 0.14, stroke: 'none' }),
        svgEl('path', { 'data-series': 'support', d: supportD, fill: 'none', stroke: color, 'stroke-width': 2.5, 'stroke-linejoin': 'round', ...thin }),
        svgEl('path', { 'data-series': 'kop', d: kopD, fill: 'none', stroke: KOP_COLOR, 'stroke-width': 2, 'stroke-dasharray': '4 3', 'stroke-linejoin': 'round', ...thin }),
        svgEl('rect', { 'data-series': 'power-track', x: BAR_X0, y: BAR_Y, width: span, height: BAR_H, rx: 3, fill: '#e2e8f0' }),
        svgEl('rect', { 'data-series': 'power', x: BAR_X0, y: BAR_Y, width: fill.toFixed(1), height: BAR_H, rx: 3, fill: POWER_COLOR, 'fill-opacity': noLimit ? 0.45 : 0.85 }),
        svgEl('line', { 'data-series': 'power-default', x1: defX.toFixed(1), x2: defX.toFixed(1), y1: BAR_Y - 3, y2: BAR_Y + BAR_H + 3, stroke: '#0f172a', 'stroke-width': 1.5, ...thin }),
    );
    const supportPeak = Math.round(100 * Math.max(...support.map((p) => p[1])));
    const kopPeak = Math.round(100 * Math.max(...kop.map((p) => p[1])));
    const watts = noLimit ? 'bez limitu trybu' : `${level.maxPowerW} W`;
    svg.setAttribute('aria-label', `Poziom ${index + 1}: asysta do ${supportPeak} % skali, Kop do ${kopPeak} % i gaśnie, Moc maks. ${watts} z ${battery} W baterii`);
}

function refreshMini(index) {
    const svg = el(`evdV3Mini-${index}`);
    if (svg) drawMini(svg, index);
}

function modePicker(index) {
    const level = model.levels[index];
    const seg = node('div', 'evd-mode-seg');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', `Tryb dla poziomu ${index + 1}`);
    P.MODES.forEach((mode) => {
        const b = button(mode.name, 'evd-mode-btn', () => {
            if (level.mode === mode.id) return;
            const changed = changeModeNative(level, mode.id, (model.riderBaseline ? model.rider : P.factoryRider()).riderStrengthX10kg / 10);
            Object.assign(level, changed.level);
            model.clipIndex = changed.clipped ? index : null;
            // A new mode brings its own default limits.
            level.maxPowerW = P.modeDefaultPowerW(mode.id); level.maxTorquePct = mode.torquePct;
            markEdited(index);
            renderPanel();
        }, { title: MODE_STYLE[mode.id]?.line ?? '' });
        b.style.setProperty('--mode-color', modeColor(mode.id));
        b.setAttribute('aria-pressed', String(level.mode === mode.id));
        seg.appendChild(b);
    });
    return seg;
}

function levelCard(index) {
    const level = model.levels[index];
    const advanced = isAdvanced();
    const card = node('section', 'ebics-card evd-v3-card');
    card.id = `evdV3Card-${index}`;
    card.style.setProperty('--evd-accent', modeColor(level.mode));
    if (!model.baseline) card.classList.add('is-preview');

    const head = node('div', 'evd-v3-head');
    const title = node('div', 'evd-v3-level');
    title.append(node('span', 'evd-v3-level-no', String(index + 1)), node('span', 'evd-v3-level-name', `Poziom ${index + 1}`));
    const tags = node('div', 'evd-v3-tags');
    if (!model.baseline) {
        const factory = P.levelsEqual([level], [P.factoryLevels()[index]]);
        tags.appendChild(node('span', 'evd-v3-tag', factory ? 'podgląd fabryczny' : 'nie odczytano'));
    }
    const warn = node('span', 'evd-v3-warn');
    warn.id = `evdV3Warn-${index}`;
    tags.appendChild(warn);
    head.append(title, tags);

    const body = node('div', 'evd-v3-body');
    body.append(modePicker(index), miniChart(index));
    if (model.clipIndex === index) body.appendChild(node('div', 'evd-v3-effective', 'przycięto do zakresu trybu'));
    SLIDERS.filter((spec) => advanced || spec.simple).forEach((spec) => {
        body.appendChild(correctionSlider(index, spec));
        if (spec.key === 'carry') body.appendChild(carryNote());
        if (!advanced && spec.key === 'assist') body.appendChild(powerSlider(index));
    });
    if (advanced) body.appendChild(limitsRow(index));
    card.append(head, body);

    const actions = node('div', 'evd-v3-actions');
    const writable = v3ModelCanWrite();
    const blockedTitle = 'Zablokowane: firmware nie zgłasza zapisu modelu (bit 8 i 10).';
    if (advanced) {
        actions.append(
            button('Fabryczne na ekranie', 'btn btn-secondary btn-sm', () => {
                if (!baseKnown()) { model.note = BASE_MISSING; renderPanel(); return; }
                const converted = levelsToBase(P.factoryLevels(), 600, motorT0());
                model.levels[index] = converted.levels[index];
                model.note = conversionNotes(converted.unreachable.filter((x) => x.level === index + 1)).join('; ');
                markEdited(index);
                renderPanel();
            }, { title: 'Ustawia fabryczny poziom tylko na ekranie. Nic nie wysyła.' }),
            button('Fabryczne w sterowniku', 'btn btn-secondary btn-sm', () => { void restoreLevel(index + 1); },
                { disabled: !writable, title: writable ? 'Sterownik ustawia fabryczny preset tego poziomu w RAM (op 6), potem odczyt.' : blockedTitle }),
        );
    }
    if (advanced) actions.appendChild(button('Wyślij tylko ten poziom (do wyłączenia)', 'btn btn-secondary btn-sm', () => { void writeLevels(index + 1, 1); },
        { id: `evdV3WriteOne-${index}`, disabled: !writable, title: writable ? 'Test: tylko RAM, zniknie po wyłączeniu. Na stałe: „Zapisz na rowerze” u góry.' : blockedTitle }));
    card.appendChild(actions);
    return card;
}

// ---- legend: every setting explained once ------------------------------------------------

function legendSection() {
    const box = section('legend', 'Co oznaczają ustawienia', { id: 'evdV3Legend', className: 'evd-v3-legend' });
    const modes = node('div', 'evd-v3-legend-modes');
    P.MODES.forEach((mode) => {
        const item = node('div', 'evd-v3-legend-mode');
        const chip = node('span', 'evd-v3-chip', mode.name);
        chip.style.setProperty('--mode-color', modeColor(mode.id));
        item.append(chip, node('span', '', MODE_STYLE[mode.id]?.line ?? ''));
        modes.appendChild(item);
    });
    box.appendChild(node('p', '', 'Wartości rzeczywiste na wspólnej skali: to samo miejsce suwaka = ta sama wartość na każdym poziomie. Ciemniejszy pas = zakres trybu. ↺ = domyślne dla trybu.'));
    const list = node('dl', 'evd-v3-legend-list');
    LEGEND.filter((item) => isAdvanced() || !item.adv).forEach((item) => {
        const dt = node('dt', '', item.name);
        const v2 = !!model.caps?.carryV2;
        const push = !!model.caps?.carryPush;
        const units = `% = jaka część wspomagania sprzed zatrzymania zostaje (${push ? 'co' : 'od silnika 0.803 co'} najmniej ok. 2/3), s i m = najdłuższy czas i droga.`;
        const short = item.name === 'Dopych (Carry)'
            ? (push ? `Po mocnym nacisku i zatrzymaniu korby. ${units} 0 = wył.` : `Po mocnym nacisku i zatrzymaniu korby, do ${v2 ? '20' : '10'} km/h. 0 = wył.`)
            : item.short;
        const full = item.name === 'Dopych (Carry)'
            ? (push
                ? `Po mocnym nacisku i zatrzymaniu korby silnik jeszcze pcha. ${units} O tym, ile z tej długości wykorzystasz, decyduje siła pchnięcia: lekkie pchnięcie daje ok. 1/3, mocne całą. Kończy się na czasie albo drodze, co przyjdzie pierwsze. Przerywa hamulec, ruch korby w dowolną stronę lub gwałtowne przyspieszenie. 0 = wył.`
                : `Po mocnym nacisku i zatrzymaniu korby silnik jeszcze pcha do ${v2 ? '20' : '10'} km/h. ${units} Suwak: 0 = wył., 50 = 1,2 s / 1,5 m, 100 = ${v2 ? '3 s / 5 m' : '1,2 s / 1,5 m'}; rośnie też siła. Przerywa hamulec, ruch korby w dowolną stronę, gwałtowne przyspieszenie${v2 ? ' lub przekroczenie 20 km/h' : ''}.${v2 ? ' Ponad 2 m jest poza EN 15194 (test).' : ''}`)
            : item.full;
        dt.appendChild(helpBadge(full));
        list.append(dt, node('dd', '', short));
    });
    box.append(modes, list);
    return box;
}

// ---- rider and hardware (object 5), advanced view only -----------------------------------

function checkRow(id, label, checked, help, onChange) {
    const row = node('div', 'evd-v3-row');
    const line = node('label', 'evd-v3-limit');
    const box = document.createElement('input');
    box.type = 'checkbox'; box.checked = checked; box.id = id;
    box.addEventListener('change', () => onChange(box.checked));
    line.append(box, node('span', 'evd-v3-label', label));
    row.append(line, helpBadge(help));
    return row;
}

function riderChart(r) {
    const svg = svgEl('svg', { viewBox: '0 0 200 70', class: 'evd-rider-chart', role: 'img', 'aria-label': 'Minimalna asysta a kadencja' });
    const path = svgEl('path', { fill: 'none', stroke: '#2563eb', 'stroke-width': 2 });
    svg.appendChild(path);
    const labels = svgEl('text', { x: 4, y: 9, fill: '#64748b', 'font-size': 8 });
    labels.textContent = 'kadencja (obr/min)'; svg.appendChild(labels);
    [30, 60, 90].forEach((cad) => {
        const text = svgEl('text', { x: 4 + cad / 90 * 192, y: 63, 'text-anchor': 'middle', fill: '#64748b', 'font-size': 8 });
        text.textContent = String(cad); svg.appendChild(text);
    });
    function update() {
        const y = (iq) => 55 - iq / P.RIDER_LIMITS.iqMinMax * 48;
        path.setAttribute('d', `M4,${y(r.iqMinLow)} L68,${y(r.iqMinLow)} L132,${y(r.iqMinHigh)} L196,${y(r.iqMinHigh)}`);
    }
    update();
    return { svg, update };
}

function riderSection() {
    const box = section('rider', 'Rowerzysta', { id: 'evdV3Rider', className: 'evd-v3-rider' });
    const read = !!model.riderBaseline;
    const supported = v3RiderCanWrite();
    const holdSupported = supported;
    // No CAPS answer: locked, but still the rider's own values. Factory values only for a motor that is too old.
    const r = read && (supported || !model.caps) ? model.rider : P.factoryRider();
    const hold = r;
    const grid = node('div', 'evd-v3-rider-grid');
    const charts = [];
    const refresh = () => { charts.forEach((c) => c.update()); riderEdited(); };
    const slider = ({ id, label, technical, help, min, max, step, get, set, badge, aria, disabled }) => {
        const item = node('div', 'evd-rider-item');
        const s = bigSlider({ id, label, min, max, step, get, badge, onInput: (v) => { set(v); refresh(); }, disabled });
        if (aria) s.row.children[1].setAttribute('aria-label', aria);
        s.row.children[0].appendChild(helpBadge(help));
        const chart = riderChart(hold); charts.push(chart);
        item.append(s.row, node('div', 'evd-v3-effective', technical), chart.svg);
        if (disabled) item.classList.add('is-preview');
        return item;
    };
    const advanced = node('details', 'evd-v3-rider-advanced');
    advanced.append(node('summary', '', 'Zaawansowane'),
        node('p', 'evd-v3-muted', 'Niżej = słabsza pomoc przy lekkim nacisku. Zbyt niskie minimum może powodować terkot.'));
    for (const [key, label, aria] of [['iqMinLow', 'Minimalna asysta przy wolnym kręceniu', 'Minimum Iq przy ≤30 obr/min'], ['iqMinHigh', 'Minimalna asysta przy szybkim kręceniu', 'Minimum Iq przy ≥60 obr/min']]) {
        advanced.appendChild(slider({ id: `evdV3-${key}`, label, aria, technical: key === 'iqMinLow' ? 'Iq · do 30 obr/min' : 'Iq · od 60 obr/min',
            help: key === 'iqMinLow' ? 'Minimum do 30 obr/min, dalej rośnie liniowo do wartości przy 60 obr/min. Procent odnosi się do 700 Iq; pozostałe limity nadal działają.' : 'Minimum od 60 obr/min. Procent odnosi się do 700 Iq; pozostałe limity nadal ograniczają prąd.',
            min: 0, max: P.RIDER_LIMITS.iqMinMax, step: 1, get: () => hold[key], set: (v) => { hold[key] = Math.round(v); },
            badge: (v) => `${String(P.iqPercent(v)).replace('.', ',')} % (${v} Iq)`, disabled: !read || !holdSupported }));
    }
    const errors = node('div', 'form-hint'); errors.id = 'evdV3RiderErrors';
    const actions = node('div', 'evd-v3-actions');
    actions.append(button('Fabryczne na ekranie', 'btn btn-secondary btn-sm', () => { Object.assign(model.rider, { iqMinLow: P.factoryRider().iqMinLow, iqMinHigh: P.factoryRider().iqMinHigh }); riderEdited(); renderPanel(); }, { disabled: !read || !supported }),
        button('Wyślij tylko rowerzystę (do wyłączenia)', 'btn btn-secondary btn-sm', () => { void writeRider(); }, { id: 'evdV3WriteRider', disabled: !read || !supported, title: 'Test: tylko RAM, zniknie po wyłączeniu. Na stałe: „Zapisz na rowerze” u góry.' }));
    box.append(grid, advanced, errors, actions);
    if (model.caps && !supported) box.appendChild(node('div', 'evd-v3-muted', P.RIDER_TOO_OLD));
    else if (!read) box.appendChild(node('div', 'evd-v3-muted', 'Podgląd fabryczny — odczytaj ustawienia z roweru.'));
    if (supported && P.riderOptionsActive(model.riderWire)) box.appendChild(node('div', 'evd-v3-muted', 'W silniku są włączone dawne opcje rowerzysty. Zmień minimalną asystę i zapisz, żeby je wyłączyć.'));
    return box;
}

// ---- Boost (0x6038, TASK-EVD-V3-TIMED-BOOST-001) -----------------------------------------
// Settings the controller stores by itself at standstill; there is no "until power-off" for them.
const BOOST_HELP = '▲ przytrzymane 2 s włącza Boost, 5 s światło (licznik eVistDrive 10.35+). Fabryczny licznik: krótkie ▲ w trybie B.';
const BOOST_CURRENT_HELP = 'Dodatkowy prąd baterii w Boost ustawisz w zakładce Limits, pod Maximum battery current.';

function boostExtraA(boost, normalA) {
    return boost.schema === 1 ? Math.max(0, Math.min(boost.legacyCurrent / 10, normalA + 2, 16) - normalA) : boost.extraDeciamp / 10;
}
function boostTotalA(boost, normalA) {
    return Math.max(normalA, Math.min(normalA + boostExtraA(boost, normalA), 40));
}
/** Limits tab, under "Maximum battery current". Its own place on the page, so it is drawn even while Profiles is hidden. */
function renderBoostCurrent() {
    const host = el('evdV3BoostCurrentHost');
    if (!host) return;
    const supported = v3BoostCanWrite();
    const read = supported && !!model.boostBaseline;
    const b = read ? model.boost : P.boostDefaults();
    const extra = boostExtraA(b, powerSource.currentA);
    // Live voltage refreshes this often; redrawing an unchanged field would lose what is being typed.
    // The limit read from this motor; null when the screen shows a backup file.
    const storedA = (state.ebicsCompatibilityReceived?.p1 && Number(state.ebicsLegacyBaseline?.p1?.current_limit)) || null;
    const limitUnsaved = powerSource.known && storedA !== powerSource.currentA;
    const shown = JSON.stringify([storedA, read, !!model.caps, supported, b.extraDeciamp, b.legacyCurrent, b.schema, powerSource.currentA, powerSource.known, !!model.save?.locked, model.boostBaseline?.extraDeciamp, model.boostBaseline?.legacyCurrent]);
    if (host.dataset.shown === shown && host.children.length) return;
    host.dataset.shown = shown;
    const label = node('label', '', 'Extra battery current in Boost (A)');
    label.appendChild(helpBadge('0 to 20 A above Maximum battery current, 40 A in total at most, default +2 A.'));
    const input = node('input', 'form-input'); input.id = 'evdV3BoostExtra';
    // Text, not number: a number box may drop the comma and turn 5,5 into 55.
    input.type = 'text'; input.inputMode = 'decimal'; input.autocomplete = 'off';
    input.value = String(Math.round(extra * 10) / 10);
    input.disabled = !read || !powerSource.known || !!model.save?.locked || b.schema === 1;
    input.addEventListener('change', () => {
        // model.boost, not b: a later read replaces the object without redrawing this field.
        const raw = input.value.trim().replace(',', '.');
        const picked = raw === '' ? NaN : Number(raw);
        if (!Number.isFinite(picked)) { input.value = String(model.boost.extraDeciamp / 10); return; }
        const value = Math.round(clamp(picked, 0, 20) * 10);
        input.value = String(value / 10);
        if (model.boost.extraDeciamp !== value) { model.boost.extraDeciamp = value; boostEdited(); }
    });
    const note = node('div', 'form-hint'); note.id = 'evdV3BoostExtraNote';
    const total = boostTotalA(b, powerSource.currentA);
    if (model.caps && !supported) note.textContent = 'This motor firmware has no Boost.';
    else if (!read || !powerSource.known) note.textContent = 'Preview — read the bike first.';
    else if (model.save?.locked) note.textContent = 'Saving Boost…';
    else if (b.schema === 1) note.textContent = 'This motor firmware allows at most +2 A and it cannot be changed here. Update the motor firmware.';
    else if (extra === 0) note.textContent = `Boost uses the normal limit, ${powerSource.currentA} A.`;
    else { note.textContent = `Up to ${Math.round(total * 10) / 10} A in Boost. The battery, BMS and wiring must allow it.`; note.classList.add('evd-v3-boost-warn'); }
    // The amps are counted from the limit on screen; until that is sent too, the motor counts from the old one.
    if (read && limitUnsaved) note.textContent += ` Counted from ${powerSource.currentA} A, which is not saved yet (${storedA ? `the motor has ${storedA} A` : 'it comes from a file'}): use Save to send both.`;
    host.classList.toggle('is-edited', read && model.boost.extraDeciamp !== model.boostBaseline.extraDeciamp || read && model.boost.legacyCurrent !== model.boostBaseline.legacyCurrent);
    host.replaceChildren(label, input, note);
}
const fmtA = (amps) => `${String(Math.round(amps * 10) / 10).replace('.', ',')} A`;

function refreshBoostState() {
    renderBoostCurrent();
    const box = el('evdV3Boost');
    if (!box) return;
    const read = !!model.boostBaseline && v3BoostCanWrite();
    const b = read ? model.boost : P.boostDefaults();
    box.classList.toggle('is-edited', boostDirty());
    const set = (id, text) => { const n = el(id); if (n) n.textContent = text; };
    const effective = boostTotalA(b, powerSource.currentA);
    const measured = Number(state.controllerRealtime1?.voltage);
    const volts = measured > 0 ? measured : powerSource.voltageV;
    const amps = effective ?? powerSource.currentA;
    const level = model.levels[model.boostLevel];
    const mode = P.MODES[level.mode];
    const name = `P${model.boostLevel + 1} ${mode.name}`;
    let text;
    if (!b.enabled) text = `${name}: Boost wyłączony.`;
    else if (!b.allModes && mode.name !== 'BOOST') text = `${name}: Boost tu nie działa (tylko tryb B).`;
    else if (level.maxPowerW === P.HW_POWER_W) text = `${name}: Moc maks. bez limitu → w Boost bez limitu.`;
    else {
        // The battery current stays the upper limit, before and in Boost.
        const wanted = Math.round(level.maxPowerW * (1 + b.strength / 100));
        const cap = (a) => (powerSource.known ? Math.round(a * volts) : Infinity);
        const limited = wanted > cap(amps) ? ', ogranicza prąd baterii' : '';
        text = `${name}: ${Math.min(level.maxPowerW, cap(powerSource.currentA))} W → w Boost ok. ${Math.min(wanted, cap(amps))} W (szacunek${limited}).`;
    }
    set('evdV3BoostPreview', text);
    set('evdV3BoostCeiling', powerSource.known
        ? `Górna granica to prąd baterii: ${fmtA(amps)} × ${String(Math.round(volts * 10) / 10).replace('.', ',')} V (${measured > 0 ? 'napięcie teraz' : 'napięcie nominalne'}) ≈ ${Math.round(amps * volts)} W.`
        : 'Górną granicą jest prąd baterii.');
    set('evdV3BoostStored', !read || boostDirty() || model.boostSaved === null ? ''
        : model.boostSaved ? 'Sterownik: zapisane na stałe.'
            : model.boostPending ? 'Sterownik: przyjęte, jeszcze nie zapisane na stałe (zapisze na postoju).'
                : 'Sterownik: działa, ale nie jest zapisane na stałe (utrwali je zapis na stałe).');
}

function boostEdited() {
    model.revision.boost++;
    model.saveResult = null;
    markUnsavedInRam();
    refreshBoostState();
}

/** A save takes its own copy of the screen; lockBoost greys Boost while it writes it. */
export function beginModelSave(lockBoost) {
    model.save = {
        values: { levels: P.cloneLevels(model.levels), rider: { ...model.rider }, boost: { ...model.boost } },
        revision: { ...model.revision }, epoch: connectionEpoch, locked: !!lockBoost,
    };
    if (lockBoost) renderPanel();
    return model.save;
}
export function endModelSave() {
    const locked = model.save?.locked;
    model.save = null;
    if (locked) renderPanel();
}
const editedSince = (save, part) => !!save && model.revision[part] !== save.revision[part];
const connectionLost = (epoch) => epoch !== connectionEpoch || !state.isCanConnected;
// Without a baseline (never read from the bike) the screen at the start of the save is the reference.
const PARTS = Object.freeze({
    levels: ['poziomy', (save) => !P.levelsEqual(model.levels, model.baseline ?? save.values.levels)],
    rider: ['rowerzysta', (save) => !P.ridersEqual(model.rider, model.riderBaseline ?? save.values.rider)],
    boost: ['Boost', () => boostDirty()],
});
/** late: parts edited meanwhile that the bike does not have. lost: the connection changed. */
export function saveOutcome(save) {
    return {
        late: Object.keys(PARTS).filter((part) => editedSince(save, part) && PARTS[part][1](save)).map((part) => PARTS[part][0]),
        lost: connectionLost(save.epoch),
        boostDiffers: !model.boostBaseline || !boostEqual(model.boostBaseline, save.values.boost),
    };
}
const lateText = (parts) => `Zmiana zrobiona w trakcie zapisu nie została wysłana (${parts.join(', ')}) — zapisz jeszcze raz.`;

function boostSection() {
    const box = section('boost', 'Boost', { id: 'evdV3Boost', className: 'evd-v3-rider' });
    const supported = v3BoostCanWrite();
    const read = supported && !!model.boostBaseline;
    const b = read ? model.boost : P.boostDefaults();
    const grid = node('div', 'evd-v3-rider-grid');
    const change = (key, value) => { b[key] = value; boostEdited(); };
    const check = (id, label, key, help) => checkRow(id, label, b[key], help, (v) => change(key, v));
    const select = (id, label, options, value, onChange) => {
        const row = node('label', 'evd-v3-limit');
        const input = node('select', 'form-select'); input.id = id;
        options.forEach(([v, text]) => input.add(new Option(text, v)));
        input.value = value;
        input.addEventListener('change', () => onChange(input.value));
        row.append(node('span', 'evd-v3-label', label), input);
        return row;
    };
    grid.append(
        check('evdV3BoostEnabled', 'Boost włączony', 'enabled', 'Krótkie dodatkowe wspomaganie na żądanie z licznika.'),
        select('evdV3BoostDuration', 'Czas', [10, 20, 30, 40, 50, 60].map((v) => [String(v), `${v} s`]), String(b.duration), (v) => change('duration', Number(v))),
        select('evdV3BoostModes', 'Tryby', [['b', 'tylko B'], ['all', 'wszystkie']], b.allModes ? 'all' : 'b', (v) => change('allModes', v === 'all')),
        bigSlider({ id: 'evdV3BoostStrength', label: 'Siła', min: 5, max: 30, step: 1, get: () => b.strength, badge: (v) => `${v} %`, onInput: (v) => change('strength', Math.round(v)) }).row,
    );
    if (isAdvanced()) {
        grid.append(check('evdV3BoostAuto', 'Autoboost w S+', 'autoSPlus', 'W S+ silnik sam dodaje mocy, gdy naciskasz wyraźnie mocniej niż zwykle. Sam uczy się rowerzysty, nic nie trzeba ustawiać.'));
    }
    const preview = node('div', 'evd-rider-item');
    const levelPick = select('evdV3BoostLevel', 'Podgląd dla poziomu', model.levels.map((l, i) => [String(i), `P${i + 1} (${P.MODES[l.mode].name})`]), String(model.boostLevel),
        (v) => { model.boostLevel = Number(v); refreshBoostState(); });
    const line = (id) => { const n = node('div', 'evd-v3-effective'); n.id = id; return n; };
    preview.append(levelPick, line('evdV3BoostPreview'), line('evdV3BoostCeiling'));
    const actions = node('div', 'evd-v3-actions');
    actions.append(button('Fabryczne', 'btn btn-secondary btn-sm', () => { model.boost = model.boost.schema === 1 ? { ...P.boostDefaults(), schema: 1, extraDeciamp: null, legacyCurrent: 160 } : P.boostDefaults(); boostEdited(); renderPanel(); },
        { id: 'evdV3BoostFactory', disabled: !read, title: 'Ustawia wartości domyślne tylko na ekranie.' }));
    if (!read) {
        lockPreview(grid, model.caps && !supported ? 'Ten firmware nie obsługuje Boost — podgląd.' : 'podgląd fabryczny — odczytaj ustawienia z roweru.');
    } else if (model.save?.locked) {
        lockPreview(grid, 'Trwa zapis — Boost można zmieniać po jego zakończeniu.');
        lockPreview(actions, '');
    }
    box.append(grid, preview, node('div', 'evd-v3-muted', BOOST_HELP), node('div', 'evd-v3-muted', BOOST_CURRENT_HELP), line('evdV3BoostStored'), actions);
    return box;
}

// ---- pressure thresholds (TASK-EVD-V3-PRESSURE-ARCH-001) --------------------------------
// The V3 start and hold thresholds live in the profile bank (minimum_pedal_load / riding
// minimum), in the sensor's control domain; the wire and this panel use kg. The firmware converts
// kg -> CLU once when the bank is applied and derives the V3 EB74 thresholds from them on a level
// or bank change, so what is set here is the real trip point (within the sensor's accuracy).
// 2250 CLU is approximately 14.17 kg; round down to the UI step.
const PRESSURE_LIMITS = { min: 0, max: 14.1, step: 0.1 };
function activeBankIndex() { return state.lastBanks?.[0]?.active_bank ?? state.lastBanks?.[1]?.active_bank ?? 0; }
const clampKg = (v) => clamp(Math.round(v * 10) / 10, PRESSURE_LIMITS.min, PRESSURE_LIMITS.max);

function pressureWriteButton(index) {
    return button('Wyślij tylko progi (do wyłączenia)', 'btn btn-secondary btn-sm', async () => {
        const r = await writeBankAndWait(state.lastBanks[index]);
        addLog(r.ok ? 'ACK' : 'ERROR', r.ok ? `Progi nacisku zapisane w banku ${index + 1} (RAM). Zapis we flash: przycisk globalny.` : `Progi nacisku nie zapisane (${r.reason}).`);
    }, { id: 'evdV3WritePressure', title: 'Zapis aktywnego banku do RAM sterownika (WRITE_BANK). Trwały zapis: globalny „Save”.' });
}

function toAdvancedLink(text) {
    const b = button(text, 'evd-v3-link', () => setProfilesView('advanced'));
    b.id = 'evdV3PressureToAdvanced';
    return b;
}

function pressureSimple(bank, index) {
    const levels = bank.levels || [];
    const starts = levels.map((lv) => lv.minimum_pedal_load_kg ?? 0);
    const rides = levels.map((lv) => lv.riding_minimum_pedal_load_kg ?? 0);
    const same = (arr) => arr.every((v) => v === arr[0]);
    const wrap = node('div', 'evd-v3-pressure-simple');
    if (!levels.length || !same(starts) || !same(rides)) {
        const line = node('div', 'evd-v3-oneline');
        line.append(node('span', '', 'Poziomy mają różne progi — '), toAdvancedLink('edytuj w trybie zaawansowanym'));
        wrap.appendChild(line);
        return wrap;
    }
    const kgText = (v) => `${fmtNum(v, 1)} kg`;
    let rideSlider = null;
    const startSlider = bigSlider({
        id: 'evdV3PressStart', label: 'Start z miejsca', ...PRESSURE_LIMITS,
        get: () => levels[0].minimum_pedal_load_kg ?? 0, badge: kgText,
        onInput: (v) => {
            const kg = clampKg(v);
            levels.forEach((lv) => {
                lv.minimum_pedal_load_kg = kg;
                if ((lv.riding_minimum_pedal_load_kg ?? 0) > kg) lv.riding_minimum_pedal_load_kg = kg;
            });
            rideSlider?.show();
            markUnsavedInRam();
        },
    });
    rideSlider = bigSlider({
        id: 'evdV3PressRide', label: 'Start w jeździe', ...PRESSURE_LIMITS,
        get: () => levels[0].riding_minimum_pedal_load_kg ?? 0, badge: kgText,
        onInput: (v) => {
            levels.forEach((lv) => { lv.riding_minimum_pedal_load_kg = Math.min(clampKg(v), lv.minimum_pedal_load_kg ?? 0); });
            markUnsavedInRam();
        },
    });
    const pair = node('div', 'evd-v3-pressure-pair');
    pair.append(startSlider.row, rideSlider.row);
    const foot = node('div', 'evd-v3-actions evd-v3-pressure-foot');
    foot.append(node('span', 'evd-v3-muted', 'Dla wszystkich poziomów ·'), toAdvancedLink('inne dla poziomów → Zaawansowany'));
    wrap.append(pair, foot);
    return wrap;
}

function pressureAdvanced(bank, index) {
    const wrap = node('div');
    const table = node('div', 'evd-v3-pressure-grid');
    table.append(node('span', 'evd-v3-pg-head', 'Poziom'), node('span', 'evd-v3-pg-head', 'Start z miejsca'), node('span', 'evd-v3-pg-head', 'Start w jeździe'));
    const kgInput = (aria, value, onChange) => {
        const box = node('label', 'evd-v3-limit');
        const input = document.createElement('input');
        input.type = 'number'; input.className = 'form-input';
        input.min = String(PRESSURE_LIMITS.min); input.max = String(PRESSURE_LIMITS.max); input.step = String(PRESSURE_LIMITS.step);
        input.value = String(value); input.setAttribute('aria-label', aria);
        input.addEventListener('change', () => { const v = Number(input.value); if (Number.isFinite(v)) onChange(v); });
        box.append(input, node('span', 'evd-v3-unit', 'kg'));
        return box;
    };
    (bank.levels || []).forEach((lv, i) => {
        const name = v3ModeNameForLevel(i + 1) ?? `Poziom ${i + 1}`;
        const label = node('span', 'evd-v3-pg-name', `${i + 1} · ${name}`);
        const lm = model.levels[i];
        if (lm) label.style.setProperty('--mode-color', modeColor(lm.mode));
        table.append(label,
            kgInput(`${name}: start z miejsca`, lv.minimum_pedal_load_kg ?? 0, (v) => {
                lv.minimum_pedal_load_kg = clampKg(v);
                if ((lv.riding_minimum_pedal_load_kg ?? 0) > lv.minimum_pedal_load_kg) lv.riding_minimum_pedal_load_kg = lv.minimum_pedal_load_kg;
                markUnsavedInRam(); renderPanel();
            }),
            kgInput(`${name}: start w czasie jazdy`, lv.riding_minimum_pedal_load_kg ?? 0, (v) => {
                lv.riding_minimum_pedal_load_kg = Math.min(clampKg(v), lv.minimum_pedal_load_kg ?? 0);
                markUnsavedInRam(); renderPanel();
            }));
    });
    const actions = node('div', 'evd-v3-actions');
    actions.appendChild(pressureWriteButton(index));
    wrap.append(table, actions);
    return wrap;
}

// Firmware factory thresholds in kg (bank v11): start 70 CLU ~ 2.5 kg; riding is floored at the 10 mV
// sensor noise (41 CLU ~ 1.5 kg) by the firmware, so that is the effective default.
const PRESSURE_DEFAULT_KG = Object.freeze({ start: 2.5, ride: 1.5 });

function pressurePreviewBank() {
    return { levels: Array.from({ length: P.LEVEL_COUNT }, () => ({
        minimum_pedal_load_kg: PRESSURE_DEFAULT_KG.start, riding_minimum_pedal_load_kg: PRESSURE_DEFAULT_KG.ride,
    })) };
}

/** Owner rule: a parameter CANable can set is always visible - before a read, or on firmware that cannot
 *  take it, the fields stay on screen greyed (factory values), only editing and writing are blocked. */
function lockPreview(box, note) {
    box.classList.add('is-preview');
    const walk = (e) => {
        const tag = (e.tagName || '').toUpperCase();
        if ((tag === 'INPUT' || tag === 'BUTTON' || tag === 'SELECT') && e.id !== 'evdV3PressureToAdvanced') { e.disabled = true; if (e.dataset) e.dataset.locked = '1'; }
        Array.from(e.children || e.childNodes || []).forEach(walk);
    };
    walk(box);
    box.appendChild(node('div', 'evd-v3-oneline evd-v3-muted', note));
}

function pressureSection() {
    const index = activeBankIndex();
    const read = !!(state.lastBanks && state.ebicsReceivedBanks?.[index]);
    const bank = read ? state.lastBanks[index] : null;
    const legacy = !!bank && (bank.bank_schema_version === 9 || bank.bank_schema_version === 10);
    const box = section('pressure', 'Progi nacisku', {
        id: 'evdV3Pressure', className: 'evd-v3-pressure', help: PRESSURE_HELP,
    });
    const shown = read && !legacy ? bank : pressurePreviewBank();
    box.appendChild(isAdvanced() ? pressureAdvanced(shown, index) : pressureSimple(shown, index));
    if (!read) {
        lockPreview(box, `podgląd fabryczny (${fmtNum(PRESSURE_DEFAULT_KG.start, 1)} / ${fmtNum(PRESSURE_DEFAULT_KG.ride, 1)} kg) — odczytaj z roweru („Read from bike”), żeby zmienić.`);
    } else if (legacy) {
        const raw = (bank.levels || []).map((lv, i) => `P${i + 1}: ${lv.minimum_pedal_load_clu}/${lv.riding_minimum_pedal_load_clu}`).join(', ');
        lockPreview(box, `Ten firmware nie obsługuje progów w kg (wymaga 0.707 lub nowszego). Odczytane jednostki wewnętrzne: ${raw}.`);
    }
    return box;
}

function refreshRiderState() {
    const errors = P.validateRider(model.rider);
    const box = el('evdV3RiderErrors');
    if (box) box.textContent = errors.length ? `Popraw: ${errors.join('; ')}.` : '';
    el('evdV3Rider')?.classList.toggle('is-edited', !!model.riderBaseline && riderDirty());
    const write = el('evdV3WriteRider');
    if (write) write.disabled = !v3RiderCanWrite() || errors.length > 0;
    model.levels.forEach((_, i) => refreshMini(i));
    refreshCharts();
}

function riderEdited() {
    model.revision.rider++;
    model.saveResult = null;
    markUnsavedInRam();
    refreshRiderState();
}

// ---- charts (advanced view) ---------------------------------------------------------------

function chartsSection() {
    const box = section('charts', 'Wykresy na żywo', {
        className: 'evd-v3-charts',
        help: 'Wykresy liczą wzory z planu wdrożenia z wartości na ekranie, nie z pomiaru. Odświeżają się przy każdym ruchu suwaka.',
    });
    const controls = node('div', 'evd-v3-chart-controls');
    const levelSel = node('select', 'form-select'); levelSel.id = 'evdV3ChartLevel';
    levelSel.setAttribute('aria-label', 'Poziom na wykresach Start');
    model.levels.forEach((l, i) => levelSel.add(new Option(`Poziom ${i + 1} (${P.MODES[l.mode].name})`, String(i))));
    levelSel.value = String(model.chartLevel);
    levelSel.addEventListener('change', () => { model.chartLevel = Number(levelSel.value); refreshCharts(); });
    const cad = document.createElement('input'); cad.type = 'range'; cad.min = '0'; cad.max = '120'; cad.step = '5'; cad.value = String(model.chartCadence);
    cad.id = 'evdV3ChartCadence'; cad.setAttribute('aria-label', 'Kadencja na wykresie mapy wysiłku');
    const cadText = node('span'); cadText.id = 'evdV3ChartCadenceText';
    cad.addEventListener('input', () => { model.chartCadence = Number(cad.value); refreshCharts(); });
    const force = document.createElement('input'); force.type = 'range'; force.min = '2'; force.max = '30'; force.step = '1'; force.value = String(model.chartForce);
    force.id = 'evdV3ChartForce'; force.setAttribute('aria-label', 'Nacisk na wykresie wygaszania Start');
    const forceText = node('span'); forceText.id = 'evdV3ChartForceText';
    force.addEventListener('input', () => { model.chartForce = Number(force.value); refreshCharts(); });
    const lab = (text, ...nodes) => { const l = node('label', 'evd-v3-limit'); l.append(node('span', '', text), ...nodes); return l; };
    controls.append(lab('Poziom (Start):', levelSel), lab('Kadencja:', cad, cadText), lab('Nacisk:', force, forceText));

    const grid = node('div', 'evd-v3-chart-grid');
    const chart = (id, heading, text) => {
        const fig = node('figure', 'evd-v3-chart');
        const cap = node('figcaption', '', heading);
        cap.appendChild(helpBadge(text));
        const canvas = document.createElement('canvas'); canvas.id = id;
        const note = node('div', 'evd-v3-effective'); note.id = `${id}Note`;
        fig.append(cap, canvas, note);
        return fig;
    };
    grid.append(
        chart('evdV3ChartEffort', 'Mapa wysiłku: asysta od nacisku',
            'Oś X: nacisk w kg (szczyt suwu) przy wybranej kadencji. Oś Y: prąd silnika po korekcie Asysty i z minimum asysty, obcięty przez Max Torque. Kolano: w nowej mapie 50 % wysiłku daje 30 % wyjścia trybu, w starej 60 % daje 80 %.'),
        chart('evdV3ChartStart', 'Kop na starcie: cel momentu od nacisku',
            'Iq_start = Max Torque · min(1, F / F_full). Korekta Start skaluje F_full (więcej = pełny kop przy lżejszym nacisku), 0 = wyłączony.'),
        chart('evdV3ChartFade', 'Kop na starcie: wygaszanie z kadencją',
            'Kop pełny do 25 obr/min, zero przy 50 obr/min (gaśnie też przy 12 km/h i po 4 s). Linia: cel przy wybranym nacisku.'),
        chart('evdV3ChartC1', 'Minimum asysty: Iq od kadencji',
            'Oś X: kadencja. Oś Y: najmniejszy prąd silnika w czasie jazdy z naciskiem (przed limitami mocy, baterii, prędkości i Max Torque). Szare pole: pasmo terkotu wolnobiegu z logów. Jasna linia: minimum przy bardzo lekkim nacisku (2 kg). Linia przerywana: czas bez nacisku do zgaśnięcia (s × 10); od 40 obr/min ok. pół obrotu korby, wolniej cały obrót.'),
    );
    box.append(controls, grid);
    return box;
}

export function refreshCharts() {
    if (!el('evdV3ChartEffort')) return; // simple view: no detailed charts
    const r = model.rider;
    const t0 = r.riderStrengthX10kg / 10;
    const cadence = model.chartCadence;
    const cadText = el('evdV3ChartCadenceText'); if (cadText) cadText.textContent = `${cadence} obr/min`;
    const forceText = el('evdV3ChartForceText'); if (forceText) forceText.textContent = `${model.chartForce} kg`;

    // (a) effort map, all five levels
    const tMax = P.effortOutput(0, cadence, model.levels[0], t0).tMax;
    const xMax = Math.max(10, Math.ceil(tMax * 1.3 / 5) * 5);
    const effortSeries = model.levels.map((level, i) => ({
        label: `P${i + 1} ${P.MODES[level.mode].short}`,
        color: LEVEL_COLORS[i],
        width: i === model.chartLevel ? 3 : 1.5,
        points: sample((f) => 100 * P.rideOutput(f, cadence, level, r), xMax),
    }));
    const sel = model.levels[model.chartLevel];
    const selOut = P.effortOutput(tMax, cadence, sel, t0);
    const yMaxEffort = Math.max(100, Math.ceil(Math.max(...effortSeries.flatMap((s) => s.points.map((p) => p[1]))) / 10) * 10);
    drawLineChart(el('evdV3ChartEffort'), {
        xLabel: `nacisk [kg] przy ${cadence} obr/min (T_max = ${fmtNum(tMax, 1)} kg)`, yLabel: 'prąd [% maks.]', yUnit: '%',
        xMax, yMax: yMaxEffort,
        series: [...effortSeries, {
            label: `P${model.chartLevel + 1} bez Assist (s·u)`, color: LEVEL_COLORS[model.chartLevel], dash: true, width: 1.5,
            points: sample((f) => 100 * P.effortOutput(f, cadence, sel, t0).base, xMax),
        }],
        vlines: [
            { x: selOut.kneeKg, label: 'kolano', color: '#64748b' },
            { x: selOut.fullKg, label: `pełna asysta ${fmtNum(selOut.fullKg, 1)} kg`, color: LEVEL_COLORS[model.chartLevel] },
            { x: tMax, label: 'T_max', color: '#94a3b8' },
        ],
        hlines: [{ y: sel.maxTorquePct, label: `Max Torque P${model.chartLevel + 1}`, color: '#dc2626' }],
    });
    const effortNote = el('evdV3ChartEffortNote');
    if (effortNote) {
        effortNote.textContent = `Poziom ${model.chartLevel + 1}: pełne wyjście przy ${fmtNum(selOut.fullKg, 1)} kg, kolano przy ${fmtNum(selOut.kneeKg, 1)} kg. Moc maks. nie jest rysowana (zależy od napięcia).`;
    }

    // (b) Start target vs force, selected level
    const fFull = P.startFullForceKg(sel, t0);
    drawLineChart(el('evdV3ChartStart'), {
        xLabel: 'nacisk [kg]', yLabel: 'Iq_start [% maks.]', yUnit: '%', xMax: 30, yMax: 100,
        series: [
            { label: `P${model.chartLevel + 1} ${P.MODES[sel.mode].name}`, color: LEVEL_COLORS[model.chartLevel], width: 3, points: sample((f) => 100 * P.startTarget(f, sel, t0), 30) },
            { label: 'Kop domyślny trybu', color: '#94a3b8', dash: true, points: sample((f) => 100 * P.startTarget(f, { ...sel, start: 50 }, t0), 30) },
        ],
        vlines: fFull ? [{ x: fFull, label: `F_full ${fmtNum(fFull, 1)} kg`, color: LEVEL_COLORS[model.chartLevel] }] : [],
        hlines: [{ y: sel.maxTorquePct, label: 'Max Torque', color: '#dc2626' }],
    });
    const startNote = el('evdV3ChartStartNote');
    if (startNote) startNote.textContent = sel.start === 0 ? 'Kop wyłączony, przy ruszaniu działa tylko zwykła mapa.'
        : `Pełny kop trybu przy ${fmtNum(P.startFullForceKg({ ...sel, start: 50 }, t0), 1)} kg, po korekcie ${fmtNum(fFull, 1)} kg. Start tylko dokłada do zwykłej mapy.`;

    // (c) fade vs cadence
    const atForce = P.startTarget(model.chartForce, sel, t0);
    drawLineChart(el('evdV3ChartFade'), {
        xLabel: 'kadencja [obr/min]', yLabel: 'udział / cel [%]', yUnit: '%', xMax: 70, yMax: 100,
        series: [
            { label: 'wygaszanie f', color: '#64748b', dash: true, points: sample((c) => 100 * P.startFade(c), 70) },
            { label: `cel przy ${model.chartForce} kg`, color: LEVEL_COLORS[model.chartLevel], width: 3, points: sample((c) => 100 * atForce * P.startFade(c), 70) },
        ],
        vlines: [{ x: 25, label: '25' }, { x: 50, label: '50' }],
    });

    // (d) hold model minimum by cadence
    const holdSeries = r.iqMinHigh
        ? [{ label: 'minimum Iq', color: '#0ea5e9', width: 3, points: sample((c) => P.holdMinimumIq(c, r), 120, 240) }]
        : [{ label: 'minimum asysty wyłączone / 0', color: '#64748b', width: 2, points: [[0, 0], [120, 0]] }];
    if (r.iqMinHigh) holdSeries.push({ label: 'przy lekkim nacisku (2 kg)', color: '#7dd3fc', width: 2, points: sample((c) => P.pressureMinimumIq(c, r, 2), 120, 240) });
    holdSeries.push({ label: 'czas bez nacisku [s × 10]', color: '#f59e0b', dash: true, width: 2, points: sample((c) => 10 * P.holdTimeoutS(c), 120, 240) });
    drawLineChart(el('evdV3ChartC1'), {
        xLabel: 'kadencja [obr/min]', yLabel: 'minimum [Iq]', xMax: 120, yMax: Math.max(80, Math.ceil((r.iqMinHigh + 20) / 20) * 20),
        bands: [{ y0: 15, y1: 60, color: 'rgba(148,163,184,0.18)', label: 'pasmo terkotu 15–60' }],
        series: holdSeries,
        vlines: [{ x: P.HOLD_RPM_LOW, label: `${P.HOLD_RPM_LOW}` }, { x: P.HOLD_RPM_HIGH, label: `${P.HOLD_RPM_HIGH}` }],
    });
}

// ---- hardware section: settings that live elsewhere in the app and are NOT part of any mode ----

const HARDWARE = [
    { name: 'Kalibracja czujnika nacisku', where: 'ebics-torque', tab: 'Torque', detail: 'Zero i zakres czujnika. Jeden właściciel przeliczenia nacisku.' },
    { name: 'Bateria i SOC', where: 'ebics-limits', tab: 'Limits', detail: 'Napięcie systemu, prąd baterii, odcięcia napięcia, pojemność, tryb awaryjny (limp) wg SOC.' },
    { name: 'Limit prędkości i koło', where: 'ebics-limits', tab: 'Limits', detail: 'Flaga limitu prawnego, limit prędkości, obwód koła, impulsy czujnika prędkości.' },
    { name: 'Prąd fazy', where: null, tab: '', detail: 'Brak ustawienia w CANable: stały limit w firmware (etap 1). Ograniczenie momentu trybu to Max Torque, nie ten limit.' },
    { name: 'PAS (czujnik pedałowania)', where: 'ebics-system', tab: 'System', detail: 'PAS timeout, progi gazu i dane silnika.' },
    { name: 'Walk Assist', where: 'ebics-walk', tab: 'Walk', detail: 'Prąd, prędkość łańcucha, odcięcie i zatrzask Walk. Osobny tryb funkcjonalny, niezależny od trybów jazdy.' },
];

function hardwareSection() {
    const box = section('hardware', 'Inne ustawienia sprzętu (w innych zakładkach)', {
        id: 'evdV3Hardware', className: 'evd-v3-hardware',
        help: 'Te ustawienia nie należą do żadnego trybu ani poziomu. Edytujesz je w istniejących zakładkach; limity trybu (Moc maks., Max Torque) działają niezależnie.',
    });
    const list = node('ul', 'evd-v3-hw-list');
    HARDWARE.forEach((item) => {
        const li = node('li');
        const text = node('div');
        text.append(node('b', '', item.name));
        if (item.detail) text.appendChild(helpBadge(item.detail));
        li.appendChild(text);
        if (item.where) {
            li.appendChild(button(`Otwórz: ${item.tab}`, 'btn btn-secondary btn-sm', () => document.querySelector(`.tab-button[data-tab="${item.where}"]`)?.click()));
        }
        list.appendChild(li);
    });
    box.appendChild(list);
    return box;
}

// ---- one save path (owner 2026-11-18: "nie miałem pewności, kiedy parametry są odczytane, kiedy
// zapisane; nie wiem, który przycisk wcisnąć; nie miałem potwierdzenia") --------------------------
// One bar on top of the panel says what the screen is versus the bike, lists every unsaved change,
// and has ONE button that sends the changes, makes them permanent and checks them by a readback.
const LEVEL_LABELS = Object.freeze({
    mode: 'tryb', assist: 'Asysta', attack: 'Narastanie', release: 'Opadanie', start: 'Kop',
    carry: 'Dopych', range: 'Pełna asysta przy nacisku', maxPowerW: 'Moc maks.', maxTorquePct: 'Moment maks.',
});
const RIDER_LABELS = Object.freeze({
    iqMinLow: 'Minimum przy wolnym kręceniu', iqMinHigh: 'Minimum przy szybkim kręceniu',
});
const SAVE_FLASH_WAIT_S = 20;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clockText = () => new Date().toLocaleTimeString('pl-PL');

/** The promise, or a refusal after ms. A late answer is dropped. */
const within = (promise, ms) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('brak odpowiedzi w wyznaczonym czasie')), ms);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
});
/** One real-time limit for a whole wait for the controller's flash, reads included. */
function flashWait() {
    const end = performance.now() + SAVE_FLASH_WAIT_S * 1000;
    const left = () => Math.max(0, end - performance.now());
    return { left, seconds: () => Math.ceil(left() / 1000), pause: () => sleep(Math.min(1000, left())) };
}

function pressureSnapshot() {
    const i = activeBankIndex();
    const bank = state.ebicsReceivedBanks?.[i] ? state.lastBanks?.[i] : null;
    return bank ? JSON.stringify((bank.levels || []).map((lv) => [lv.minimum_pedal_load_kg ?? null, lv.riding_minimum_pedal_load_kg ?? null])) : null;
}
function restorePressureFromSnapshot() {
    const i = activeBankIndex();
    const bank = state.ebicsReceivedBanks?.[i] ? state.lastBanks?.[i] : null;
    if (!bank || !model.pressureBaseline) return;
    JSON.parse(model.pressureBaseline).forEach(([start, ride], k) => {
        if (!bank.levels?.[k]) return;
        bank.levels[k].minimum_pedal_load_kg = start;
        bank.levels[k].riding_minimum_pedal_load_kg = ride;
    });
}
const pressureDirty = () => { const now = pressureSnapshot(); return !!now && !!model.pressureBaseline && now !== model.pressureBaseline; };

/** Every change on screen that the bike does not have yet, as short Polish labels. */
export function pendingChanges() {
    const out = [];
    if (model.baseline) model.levels.forEach((level, i) => {
        const fields = Object.keys(LEVEL_LABELS).filter((k) => level[k] !== model.baseline[i]?.[k]);
        if (fields.length) out.push(`P${i + 1}: ${fields.map((k) => LEVEL_LABELS[k]).join(', ')}`);
    });
    if (model.riderBaseline) {
        const fields = Object.keys(RIDER_LABELS).filter((k) => model.rider[k] !== model.riderBaseline[k]);
        if (fields.length) out.push(fields.map((k) => RIDER_LABELS[k]).join(', '));
        if (fields.length && P.riderOptionsActive(model.riderWire)) out.push('Rowerzysta: wyłączenie dawnych opcji');
    }
    if (boostDirty()) out.push(`Boost: ${Object.keys(BOOST_LABELS).filter((k) => model.boost[k] !== model.boostBaseline[k]).map((k) => BOOST_LABELS[k]).join(', ')}`);
    if (pressureDirty()) out.push('Progi nacisku');
    return out;
}

function saveBar() {
    const connected = !!state.isCanConnected;
    const read = readDone();
    const changes = pendingChanges();
    const bar = node('div', 'evd-save-bar');
    bar.id = 'evdV3SaveBar';
    bar.setAttribute('role', 'status');
    bar.setAttribute('aria-live', 'polite');
    let kind, icon, text;
    if (model.saving) { kind = 'is-busy'; icon = '…'; text = model.saving; }
    else if (!read) { kind = 'is-unread'; icon = 'i'; text = 'Nie odczytano z roweru. Naciśnij „Read from bike” — dopiero wtedy zmiany można zapisać.'; }
    // A failed / unconfirmed / partial save stays visible next to the changes it left (review 2, item 3).
    else if (changes.length && model.saveResult && !model.saveResult.ok) { kind = 'is-error'; icon = '✗'; text = `${model.saveResult.text} Niezapisane zmiany: ${changes.join(' · ')}`; }
    else if (changes.length) { kind = 'is-dirty'; icon = '●'; text = `Niezapisane zmiany: ${changes.join(' · ')}`; }
    else if (model.saveResult) { kind = model.saveResult.ok ? 'is-saved' : 'is-error'; icon = model.saveResult.ok ? '✓' : '✗'; text = model.saveResult.text; }
    else { kind = 'is-clean'; icon = '✓'; text = `Ekran = rower (odczyt ${model.readAt ?? '—'}). Brak zmian.`; }
    bar.classList.add(kind);
    bar.append(node('span', 'evd-save-bar-icon', icon), node('span', 'evd-save-bar-text', text));
    if (read) {
        const can = connected && changes.length > 0 && !model.saving;
        bar.appendChild(button('Zapisz na rowerze', 'btn btn-orange', () => { void saveToBike(); }, {
            id: 'evdV3SaveToBike', disabled: !can,
            title: can ? 'Wysyła zmiany, zapisuje je na stałe w sterowniku i sprawdza odczytem.' : (connected ? 'Brak zmian do zapisania.' : 'Połącz adapter CANable.'),
        }));
        if (changes.length && !model.saving) {
            bar.appendChild(button('Cofnij zmiany', 'btn btn-secondary btn-sm', () => {
                restoreModelFromRead(); restorePressureFromSnapshot(); model.saveResult = null; renderPanel();
            }, { id: 'evdV3UndoChanges', title: 'Wraca do tego, co odczytano z roweru. Nic nie wysyła.' }));
        }
    }
    return bar;
}

export function refreshSaveBar() {
    const old = el('evdV3SaveBar');
    if (old) old.replaceWith(saveBar());
}

/** The one save: send what changed, make it permanent, read it back, report in one line. */
export async function saveToBike() {
    if (!socketReady() || model.saving || state.bikeBusy) return false;
    const changes = pendingChanges();
    if (!changes.length) return true;
    const errors = model.riderBaseline ? P.validateRider(model.rider) : [];
    const levelsChanged = !!model.baseline && !P.levelsEqual(model.levels, model.baseline);
    const riderChanged = !!model.riderBaseline && riderDirty();
    const pressureChanged = pressureDirty();
    const boostChanged = boostDirty();
    if (boostChanged) errors.push(...P.validateBoost(model.boost));
    let persisted = false;
    let save = null;
    const step = (text) => { model.saving = text; refreshSaveBar(); };
    // All or nothing (Lead decision after review 4): unless EVERY part of this save is confirmed
    // (writes, persistence, every readback), all edited values go back on screen and every
    // baseline goes back to its pre-save value, so every edit stays pending and a retry re-sends
    // everything (the writes are idempotent). Only a fully confirmed save clears pending.
    const before = {
        levels: model.baseline ? P.cloneLevels(model.baseline) : null,
        rider: model.riderBaseline ? { ...model.riderBaseline } : null,
        riderWire: model.riderWire ? { ...model.riderWire } : null,
        pressure: model.pressureBaseline,
        boost: model.boostBaseline ? { ...model.boostBaseline } : null,
    };
    const NAMES = { levels: 'poziomy', rider: 'rowerzysta', pressure: 'progi nacisku', boost: 'Boost' };
    const planned = [levelsChanged && 'levels', riderChanged && 'rider', pressureChanged && 'pressure', boostChanged && 'boost'].filter(Boolean);
    const sent = [];
    let sentBank = null;
    const giveUp = (why) => {
        // A part edited during the save keeps the newer screen; its baseline keeps what the bike has.
        const newer = (part, same) => editedSince(save, part) && !same(model[part], save.values[part]);
        if (levelsChanged && !newer('levels', P.levelsEqual)) { model.levels = P.cloneLevels(save.values.levels); model.baseline = before.levels; }
        if (riderChanged) model.riderWire = before.riderWire; // unconfirmed, also under a newer edit
        if (riderChanged && !newer('rider', P.ridersEqual)) { model.rider = { ...save.values.rider }; model.riderBaseline = before.rider; }
        if (pressureChanged) model.pressureBaseline = before.pressure;
        if (boostChanged && !newer('boost', boostEqual)) { model.boost = { ...save.values.boost }; model.boostBaseline = before.boost; }
        model.save = null;
        if (sentBank) state.lastBanks[sentBank.index] = sentBank.bank; // the edit stays on screen
        model.saving = null;
        const notSent = planned.filter((k) => !sent.includes(k));
        const list = (keys) => keys.map((k) => NAMES[k]).join(', ');
        const retry = 'Wszystkie zmiany zostają jako niezapisane — „Zapisz na rowerze” wyśle ponownie wszystko.';
        let text;
        if (sent.length && notSent.length) text = `Zapis częściowy: ${list(sent)} zapisane ${persisted && !sent.includes('pressure') ? 'na stałe' : 'w RAM'}, ${list(notSent)} nie (${why}). ${retry}`;
        else if (sent.length) text = `Zapis niepotwierdzony: ${why}. Wysłane bez potwierdzenia: ${list(sent)}. ${retry}`;
        else text = `Nie zapisano: ${why}. Zmiany są nadal na ekranie — spróbuj ponownie.`;
        model.saveResult = { ok: false, unconfirmed: sent.length > 0, partial: sent.length > 0 && notSent.length > 0, text };
        addLog('ERR', `Zapis na rowerze: ${text}`);
        renderPanel();
        return false;
    };
    const fail = (why) => giveUp(why);
    save = beginModelSave(boostChanged);
    if (errors.length) return fail(`popraw ${errors.join('; ')}`);
    try {
        if (levelsChanged) { step('Wysyłam poziomy…'); if (!(await writeAllLevels(save.values.levels))) return fail(model.note || 'poziomy odrzucone'); sent.push('levels'); }
        if (riderChanged) { step('Wysyłam ustawienia rowerzysty…'); if (!(await writeRider(save.values.rider))) return fail(model.note || 'rowerzysta odrzucony'); sent.push('rider'); }
        if (pressureChanged) {
            step('Wysyłam progi nacisku…');
            const r = await writeBankAndWait(state.lastBanks[activeBankIndex()]);
            if (!r.ok) return fail(`progi nacisku (${r.reason})`);
            sent.push('pressure');
        }
        step('Zapisuję na stałe…');
        if (levelsChanged || riderChanged) {
            if (canPersist() && !(await persistModel())) return fail(model.note || 'zapis na stałe odrzucony');
            persisted = canPersist();
        }
        if (pressureChanged) {
            const s = await saveToFlashAndWait();
            if (!s.ok) return fail(`zapis progów na stałe (${s.reason})`);
        }
        // Last write on purpose: a refused Boost must not stop the levels and rider from being stored.
        if (boostChanged) { step('Wysyłam Boost…'); if (!(await writeBoost(save.values.boost))) return fail(model.note || 'Boost odrzucony'); sent.push('boost'); }
        step('Sprawdzam odczytem z roweru…');
        const sentPressure = pressureSnapshot();
        let pressureRead = { ok: true };
        if (pressureChanged) {
            sentBank = { index: activeBankIndex(), bank: JSON.parse(JSON.stringify(state.lastBanks[activeBankIndex()])) };
            // Fresh READ_BANK of the active bank, compared with what was sent (review 2, item 1).
            try { pressureRead = await readBankAndWait(activeBankIndex()); } catch (error) { pressureRead = { ok: false, reason: error.message }; }
        }
        const pressureBack = pressureSnapshot();
        try { await readModelFromBike(); } catch (error) { model.readOk = { levels: false, rider: false, boost: false }; addLog('ERR', `Odczyt kontrolny: ${error.message}`); }
        // Every readback problem of this save, reported together.
        const problems = [];
        const missing = [levelsChanged && !model.readOk?.levels ? 'poziomów' : null, riderChanged && !model.readOk?.rider ? 'rowerzysty' : null,
            pressureChanged && !pressureRead.ok ? 'progów nacisku' : null, boostChanged && !model.readOk?.boost ? 'Boost' : null].filter(Boolean);
        if (missing.length) problems.push(`odczyt kontrolny ${missing.join(' i ')} nie powiódł się`);
        if (levelsChanged && model.readOk?.levels && !P.levelsEqual(model.baseline, save.values.levels)) problems.push('odczyt poziomów różni się od wysłanych');
        if (riderChanged && model.readOk?.rider && (!P.ridersEqual(model.riderBaseline, save.values.rider) || !P.riderWireCurrent(model.riderWire))) problems.push('odczyt rowerzysty różni się od wysłanego');
        if (pressureChanged && pressureRead.ok && pressureBack !== sentPressure) problems.push('odczyt progów nacisku różni się od wysłanych');
        if (boostChanged && model.readOk?.boost && saveOutcome(save).boostDiffers) problems.push('odczyt Boost różni się od wysłanego');
        if (problems.length) return fail(problems.join('; '));
        // Banks have no flash-done report: the SAVE_BANKS ack only says the request was accepted.
        let flash = levelsChanged || riderChanged ? 'wait' : pressureChanged ? 'bank' : 'ok';
        if (levelsChanged || riderChanged) {
            const wait = flashWait();
            for (let s = 0; s < SAVE_FLASH_WAIT_S && wait.left(); s++) {
                step(`Czekam na zapis we flash — zatrzymaj rower (${wait.seconds()} s)…`);
                let caps;
                try { caps = await discoverModel(wait.left()); } catch { break; }
                if (connectionLost(save.epoch)) return fail('połączenie przerwane');
                if (caps?.persistState === 0) { flash = 'ok'; break; }
                if (caps?.persistState === 3 || caps?.persistState === 4) { flash = 'error'; break; }
                await wait.pause();
            }
        }
        const what = changes.join(' · ');
        // The controller stores Boost by itself at standstill; b6 bit 0 says when it has.
        if (boostChanged && flash !== 'wait' && flash !== 'error') {
            await awaitBoostStored((left) => step(`Czekam na zapis Boost — zatrzymaj rower (${left} s)…`));
        }
        if (saveOutcome(save).lost) return fail('połączenie przerwane');
        if (boostChanged && saveOutcome(save).boostDiffers) return fail('sterownik ma inne ustawienia Boost (mógł się zrestartować) — zapisz jeszcze raz');
        const boostPending = boostChanged && !model.boostSaved;
        if (flash === 'error') return fail('sterownik odrzucił zapis we flash — ustawienia działają do wyłączenia');
        // Persistence not confirmed within the wait (bike still riding): not a full confirmation.
        if (flash === 'wait') return fail(`zapis na stałe niepotwierdzony w ${SAVE_FLASH_WAIT_S} s (sterownik zapisze na postoju; odczyt kontrolny był zgodny)`);
        model.saving = null;
        const bankNote = pressureChanged ? ' Progi nacisku: zapisano i sprawdzono odczytem, trwałość niepotwierdzona (sterownik zapisuje je na postoju).' : '';
        if (flash === 'bank') model.saveResult = { ok: true, text: `Progi nacisku zapisane i sprawdzone odczytem (${clockText()}); trwałość niepotwierdzona — sterownik zapisuje je na postoju.` };
        else model.saveResult = { ok: true, text: `Zapisano na stałe i sprawdzono odczytem (${clockText()}): ${what}.${bankNote}` };
        if (boostPending) model.saveResult.text = `Wysłano i sprawdzono odczytem (${clockText()}): ${what}. Boost: przyjęty, jeszcze nie zapisany na stałe — sterownik zapisze na postoju.${persisted ? ' Poziomy i rowerzysta: zapisane na stałe.' : ''}${bankNote}`;
        const late = saveOutcome(save).late.length > 0;
        if (late) model.saveResult = { ok: false, text: `${model.saveResult.text} ${lateText(saveOutcome(save).late)}` };
        if (flash === 'ok' && !pressureChanged && !boostPending && !late) clearUnsavedInRam();
        addLog('SAVE_REQ', `Zapis na rowerze: ${model.saveResult.text}`);
        endModelSave();
        renderPanel();
        return !late;
    } catch (error) {
        return fail(error.message);
    }
}

// ---- banner and view switch ----------------------------------------------------------------

function connectBanner() {
    const connected = !!state.isCanConnected;
    if (connected && readDone()) return null;
    const banner = node('div', 'evd-v3-banner');
    banner.id = 'evdV3Banner';
    banner.setAttribute('role', 'status');
    if (connected && model.discovered && !model.caps?.model && !model.caps?.rider) {
        banner.classList.add('is-warn');
        banner.append(node('span', 'evd-v3-banner-icon', '!'), node('span', '', 'Sterownik nie obsługuje profili V3 — podgląd fabryczny, zapis zablokowany.'));
        return banner;
    }
    banner.append(node('span', 'evd-v3-banner-icon', 'i'), node('span', '', 'Połącz się i naciśnij ‘Read from bike’'));
    if (connected) {
        banner.appendChild(button('Read from bike', 'btn btn-blue btn-sm', () => el('evdReadAllButton')?.click(), { title: 'Odczyt wszystkiego z roweru (przycisk na górnym pasku).' }));
    }
    return banner;
}

/** Switch between the simple and the advanced view; the choice is remembered. */
export function setProfilesView(view) {
    model.view = view === 'advanced' ? 'advanced' : 'simple';
    saveView(model.view);
    renderPanel();
}

function syncViewToggle() {
    document.querySelectorAll?.('#evdV3ViewToggle [data-view]')?.forEach((b) => {
        b.setAttribute('aria-pressed', String(b.dataset.view === model.view));
    });
    const tab = el('tab-ebics-profiles');
    if (tab) tab.dataset.evdView = model.view;
}

// ---- panel -----------------------------------------------------------------------------

export function renderPanel() {
    const root = el('evdV3Panel');
    if (!root) return;
    const advanced = isAdvanced();
    syncV3PowerSource();
    syncViewToggle();
    root.dataset.view = model.view;
    const status = el('evdV3Status');
    if (status) status.textContent = `${statusText()}${model.note ? ` ${model.note}` : ''}`;
    const stale = !model.baseline && model.caps?.model;
    markReadNeeded('profiles', !!stale);

    const grid = node('div', 'evd-v3-grid');
    model.levels.forEach((_, index) => grid.appendChild(levelCard(index)));
    const parts = [saveBar(), connectBanner(), grid, pressureSection(), boostSection()];
    if (advanced) parts.push(riderSection(), chartsSection(), hardwareSection());
    parts.push(legendSection());
    root.replaceChildren(...parts.filter(Boolean));
    model.levels.forEach((_, index) => refreshWarnings(index));
    refreshRiderState();
    refreshBoostState();
    const writeAll = el('evdV3WriteAll');
    if (writeAll) {
        writeAll.disabled = !v3ModelCanWrite();
        writeAll.title = v3ModelCanWrite() ? 'Zapis pięciu poziomów do RAM sterownika, potem odczyt kontrolny.' : 'Zablokowane: firmware nie zgłasza zapisu modelu (bit 8 i 10).';
    }
    const persist = el('evdV3Persist');
    if (persist) {
        persist.disabled = !canPersist();
        persist.title = canPersist() ? 'Sterownik zapisze model i ustawienia rowerzysty we flash na postoju (0x6037 op 1).' : 'Zablokowane: firmware nie zgłasza modelu ani obiektu 5.';
    }
    const factory = el('evdV3Factory');
    if (factory) factory.disabled = false; // works on screen always; in the controller only with the capability
}

// ---- actions ---------------------------------------------------------------------------

export async function discoverModel(limitMs) {
    if (!socketReady()) return null;
    const previousSPlus = P.modeDefaultPowerW(3);
    const answer = clientFor().discover();
    model.caps = await (limitMs === undefined ? answer : within(answer, limitMs));
    P.setAssistCap(!!model.caps?.assistCap800);
    P.setBoostCapability(!!model.caps?.boost);
    if (!model.baseline) model.levels.forEach((level) => {
        if (level.mode === 3 && level.maxPowerW === previousSPlus) level.maxPowerW = P.modeDefaultPowerW(3);
    });
    // Only an answer proves a motor too old; one lost CAPS reply must not wipe the rider edit.
    if (model.caps && !v3RiderCanWrite()) { model.rider = P.factoryRider(); model.riderBaseline = null; model.riderWire = null; }
    model.discovered = true;
    return model.caps;
}

/** Read all five levels and the rider object (RAM view). Part of the top bar's "Read from bike". */
export async function readModelFromBike() {
    // Which objects this call read fresh from the bike; the save path requires them (review B).
    model.readOk = { levels: false, rider: false, boost: false };
    const readId = model.readId = (model.readId ?? 0) + 1;
    const epoch = connectionEpoch;
    await discoverModel();
    if (model.caps && !model.caps.boost) { model.boost = P.boostDefaults(); model.boostBaseline = null; model.boostSaved = null; model.boostPending = false; }
    // No answer or a controller without Boost: our earlier write cannot complete there.
    if (!model.caps?.boost) model.boostPending = false;
    if (!model.caps?.model && !model.caps?.rider && !model.caps?.boost) {
        model.note = '';
        addLog('INFO', 'Model V3: sterownik go nie obsługuje, zostaje preset fabryczny na ekranie.');
        renderPanel();
        return false;
    }
    const notes = [];
    if (model.caps.model) {
        try {
            const back = await clientFor().read(0, P.VIEW.CONFIGURED);
            if (epoch !== connectionEpoch || !state.isCanConnected) throw new Error('Połączenie zostało przerwane');
            if (!editedSince(model.save, 'levels')) model.levels = P.cloneLevels(back.levels);
            model.baseline = P.cloneLevels(back.levels);
            model.generation = back.generation;
            model.rangeKnown = back.rangeKnown;
            model.readOk.levels = true; model.levelsRead = readId;
            notes.push(back.rangeKnown ? 'Poziomy odczytane.' : 'Poziomy odczytane (obiekt w wersji 1, bez ustawienia pełnej asysty).');
            addLog('DATA', `Model V3 odczytany (generacja ${back.generation}, wersja ${back.schemaVersion}).`);
        } catch (error) {
            notes.push(`Odczyt poziomów nie powiódł się: ${error.message}`);
            addLog('ERR', notes[notes.length - 1]);
        }
    }
    if (v3RiderCanWrite()) {
        try {
            const back = await clientFor().readRider(P.VIEW.CONFIGURED);
            if (epoch !== connectionEpoch || !state.isCanConnected) throw new Error('Połączenie zostało przerwane');
            if (!editedSince(model.save, 'rider')) model.rider = { ...back.rider };
            model.riderBaseline = { ...back.rider };
            model.riderWire = { ...back.wire };
            model.generation = back.generation;
            model.readOk.rider = true; model.riderRead = readId;
            notes.push('Rowerzysta i sprzęt odczytane.');
        } catch (error) {
            notes.push(`Odczyt „Rowerzysta i sprzęt” nie powiódł się: ${error.message}`);
            addLog('ERR', notes[notes.length - 1]);
        }
    }
    if (model.caps.boost) {
        try {
            const back = await clientFor().readBoost();
            if (epoch !== connectionEpoch || !state.isCanConnected) throw new Error('Połączenie zostało przerwane');
            // Other values than the ones we wrote: restarted or another controller, nothing is pending.
            if (model.boostBaseline && !boostEqual(boostFields(back), model.boostBaseline)) model.boostPending = false;
            if (!editedSince(model.save, 'boost')) model.boost = boostFields(back);
            model.boostBaseline = boostFields(back);
            model.boostSaved = back.saved;
            if (back.saved) model.boostPending = false;
            model.readOk.boost = true;
            notes.push('Boost odczytany.');
        } catch (error) {
            notes.push(`Odczyt Boost nie powiódł się: ${error.message}`);
            addLog('ERR', notes[notes.length - 1]);
        }
    }
    model.note = notes.join(' ');
    model.readAt = clockText();
    model.pressureBaseline = pressureSnapshot();
    renderPanel();
    return true;
}

async function writeLevels(first, count, source = model.levels) {
    if (!socketReady()) return false;
    if (!model.readOk?.levels) { addLog('ERR', 'Najpierw odczytaj poziomy z roweru.'); return false; }
    if (!baseKnown()) { addLog('ERR', BASE_MISSING); return false; }
    if (!v3ModelCanWrite()) {
        addLog('ERR', 'Model V3: zapis zablokowany — firmware nie zgłasza obsługi modelu.');
        return false;
    }
    const levels = P.cloneLevels(source.slice(first - 1, first - 1 + count));
    const epoch = connectionEpoch;
    let result;
    try {
        result = await clientFor().write(first, levels, { baseGeneration: model.generation ?? 0xFFFF });
    } catch (error) {
        result = { ok: false, text: error.message };
    }
    if (result.ok && connectionLost(epoch)) result = { ok: false, text: 'połączenie przerwane' };
    if (!result.ok) {
        model.note = `Zapis modelu nie powiódł się: ${result.text}`;
        addLog('ERR', model.note);
        renderPanel();
        return false;
    }
    model.generation = result.generation;
    model.baseline = model.baseline ? model.baseline.map((l, i) => (i >= first - 1 && i < first - 1 + count ? { ...levels[i - first + 1] } : l)) : P.cloneLevels(source);
    model.note = count === 5 ? 'Zapisano wszystkie poziomy w RAM sterownika, odczyt kontrolny zgodny.' : `Zapisano poziom ${first} w RAM sterownika, odczyt kontrolny zgodny.`;
    addLog('ACK', `Model V3: ${model.note}`);
    renderPanel();
    return true;
}

export const writeAllLevels = (source) => writeLevels(1, 5, source);

/** Write object 5 (rider and hardware) to RAM, with readback. */
export async function writeRider(values = model.rider) {
    if (!socketReady()) return false;
    if (!model.readOk?.rider) { addLog('ERR', 'Najpierw odczytaj ustawienia rowerzysty z roweru.'); return false; }
    if (!v3RiderCanWrite()) { addLog('ERR', 'Rowerzysta i sprzęt: zapis zablokowany — firmware nie zgłasza obecnych ustawień rowerzysty (potrzebny 0.761+).'); return false; }
    const sent = { ...values, riderStrengthX10kg: model.riderBaseline.riderStrengthX10kg };
    const epoch = connectionEpoch;
    let result;
    try {
        result = await clientFor().writeRider(sent, { baseGeneration: model.generation ?? 0xFFFF });
    } catch (error) {
        result = { ok: false, text: error.message };
    }
    if (result.ok && connectionLost(epoch)) result = { ok: false, text: 'połączenie przerwane' };
    if (!result.ok) {
        model.note = `Zapis „Rowerzysta i sprzęt” nie powiódł się: ${result.text}`;
        addLog('ERR', model.note);
        renderPanel();
        return false;
    }
    model.generation = result.generation;
    model.riderBaseline = sent;
    model.riderWire = { flags: P.RIDER_WIRE_FLAGS, tHold100ms: P.RIDER_WIRE_T_HOLD };
    model.note = 'Zapisano „Rowerzysta i sprzęt” w RAM sterownika, odczyt kontrolny zgodny.';
    addLog('ACK', model.note);
    renderPanel();
    return true;
}

/** Write the Boost settings (0x6038), with readback. A failure leaves the edit on screen. */
export async function writeBoost(values = model.boost) {
    if (!socketReady()) return false;
    if (!v3BoostCanWrite()) { addLog('ERR', 'Boost: zapis zablokowany — firmware nie zgłasza Boost (bit 20).'); return false; }
    if (!model.readOk?.boost) { addLog('ERR', 'Najpierw odczytaj ustawienia Boost z roweru.'); return false; }
    const sent = { ...values };
    const epoch = connectionEpoch;
    let result;
    try {
        result = await clientFor().writeBoost(sent);
    } catch (error) {
        result = { ok: false, text: error.message };
    }
    if (result.ok && connectionLost(epoch)) result = { ok: false, text: 'połączenie przerwane' };
    if (!result.ok) {
        model.note = `Zapis Boost nie powiódł się: ${result.text}`;
        addLog('ERR', model.note);
        renderPanel();
        return false;
    }
    model.boostBaseline = sent;
    model.boostSaved = !!result.saved;
    model.boostPending = !model.boostSaved;
    model.note = `Boost przyjęty, odczyt kontrolny zgodny. ${result.saved ? 'Zapisany na stałe.' : 'Sterownik zapisze go na postoju.'}`;
    addLog('ACK', model.note);
    renderPanel();
    return true;
}

/**
 * The controller stores Boost by itself at standstill. Wait for b6 bit 0, up to the flash wait of
 * the model; true only when this same connection reported it. Both save paths use it.
 */
export async function awaitBoostStored(onTick = () => {}) {
    const epoch = connectionEpoch;
    const wait = flashWait();
    for (let s = 0; s < SAVE_FLASH_WAIT_S && wait.left() && !model.boostSaved; s++) {
        onTick(wait.seconds());
        await wait.pause();
        if (epoch !== connectionEpoch || !state.isCanConnected) return false;
        if (!wait.left()) break;
        try {
            const back = await within(clientFor().readBoost(), wait.left());
            if (connectionLost(epoch)) return false; // the answer belongs to the old connection
            if (!boostEqual(boostFields(back), model.boostBaseline)) {
                // Restarted before it stored them: what is on screen is an unsaved edit again.
                model.boostBaseline = boostFields(back);
                model.boostSaved = back.saved;
                model.boostPending = false;
                return false;
            }
            model.boostSaved = back.saved;
        } catch (error) { addLog('ERR', `Odczyt Boost: ${error.message}`); }
    }
    if (model.boostSaved) model.boostPending = false;
    return !!model.boostSaved;
}

export async function persistModel() {
    if (!canPersist()) { addLog('ERR', 'Model V3: zapis trwały zablokowany — brak obsługi w firmware.'); return false; }
    const epoch = connectionEpoch;
    const source = model.save ? { levels: model.baseline ?? model.levels, rider: model.riderBaseline ?? model.rider } : model;
    const levels = model.caps?.model ? P.cloneLevels(source.levels) : null;
    const rider = v3RiderCanWrite() ? { ...source.rider } : null;
    const fail = (why) => { model.note = `Zapis trwały niepotwierdzony: ${why}`; addLog('ERR', model.note); renderPanel(); return false; };
    if ((levels && (!model.readOk?.levels || !baseKnown())) || (rider && !model.readOk?.rider)) return fail('najpierw odczytaj ustawienia z roweru');
    try {
        const result = await clientFor().persist(model.generation ?? 0xFFFF);
        if (!result.ok) return fail(result.text);
        let clean = false;
        const wait = flashWait();
        for (let s = 0; s < SAVE_FLASH_WAIT_S && wait.left(); s++) {
            let caps;
            try { caps = await discoverModel(wait.left()); } catch { break; }
            if (epoch !== connectionEpoch || !state.isCanConnected) return fail('połączenie przerwane');
            if (caps?.persistState === 0) { clean = true; break; }
            if (caps?.persistState === 3 || caps?.persistState === 4) return fail('błąd pamięci flash sterownika');
            await wait.pause();
        }
        if (!clean) return fail('brak potwierdzenia zapisu');
        if (levels) {
            const back = await clientFor().read(0, P.VIEW.SAVED);
            if (!P.levelsEqual(back.levels, levels, { schemaVersion: back.schemaVersion })) return fail('odczyt zapisanych poziomów różni się od wysłanych');
        }
        if (rider) {
            const back = await clientFor().readRider(P.VIEW.SAVED);
            if (!P.ridersEqual(back.rider, rider) || !P.riderWireCurrent(back.wire)) return fail('odczyt zapisanych ustawień różni się od wysłanych');
        }
        if (epoch !== connectionEpoch || !state.isCanConnected) return fail('połączenie przerwane');
        model.note = 'Zapis trwały potwierdzony odczytem.';
        addLog('SAVE_REQ', `Model V3: ${model.note}`);
        renderPanel();
        return true;
    } catch (error) { return fail(error.message); }
}

const FACTORY_SAVE = 'Użyj „Zapisz na rowerze”, żeby trafiły do silnika.';
async function restoreFactory() {
    if (!baseKnown()) { model.note = BASE_MISSING; renderPanel(); return; }
    const converted = levelsToBase(P.factoryLevels(), 600, motorT0());
    model.levels = converted.levels;
    markEdited(0);
    if (motorT0() === 600 && v3ModelCanWrite() && confirm('Przywrócić w silniku ustawienia fabryczne wszystkich pięciu poziomów?\nStan trwały zmieni się dopiero po "Zapisz na stałe".')) {
        const result = await clientFor().restoreFactory();
        model.note = result.ok ? 'Ustawienia fabryczne są w silniku do wyłączenia roweru.' : `Przywrócenie odrzucone: ${result.text}`;
        if (result.ok) { model.generation = result.generation; await readModelFromBike(); return; }
    } else {
        model.note = [`Ustawienia fabryczne są na ekranie, silnik jeszcze bez zmian. ${FACTORY_SAVE}`, ...conversionNotes(converted.unreachable)].join(' ');
    }
    renderPanel();
}

async function restoreLevel(level) {
    if (!v3ModelCanWrite()) return;
    if (!baseKnown()) { model.note = BASE_MISSING; renderPanel(); return; }
    if (motorT0() !== 600) {   /* the motor's own preset would give other kilograms here */
        const converted = levelsToBase(P.factoryLevels(), 600, motorT0());
        model.levels[level - 1] = converted.levels[level - 1];
        model.note = [`Fabryczne ustawienia poziomu ${level} są na ekranie. ${FACTORY_SAVE}`, ...conversionNotes(converted.unreachable.filter((x) => x.level === level))].join(' ');
        markEdited(level); renderPanel(); return;
    }
    if (!confirm(`Przywrócić w silniku ustawienia fabryczne poziomu ${level}?`)) return;
    const result = await clientFor().restoreLevel(level);
    if (!result.ok) { model.note = `Przywrócenie poziomu ${level} odrzucone: ${result.text}`; addLog('ERR', model.note); renderPanel(); return; }
    model.generation = result.generation;
    await readModelFromBike();
}

/** Top bar "Undo": screen back to what was read (or to the factory preset when never read). */
export function restoreModelFromRead() {
    model.levels = model.baseline ? P.cloneLevels(model.baseline) : P.factoryLevels();
    model.rider = model.riderBaseline ? { ...model.riderBaseline } : P.factoryRider();
    model.boost = model.boostBaseline ? { ...model.boostBaseline } : P.boostDefaults();
    for (const part of Object.keys(model.revision)) model.revision[part]++;
    renderPanel();
    return model.baseline ? 'eVistDrive Profiles (jak odczytano)' : 'eVistDrive Profiles (preset fabryczny)';
}

/** True while the Profiles tab's own save is running. */
export const v3Saving = () => !!model.saving;
/** True while a V3 read or write is running, whoever started it. */
export const v3Busy = () => v3Saving() || P.v3AnswerPending();

/** The V3 objects as last read from this bike, for the backup file; null = nothing read. */
export function modelForBackup() {
    const levels = model.baseline ? P.cloneLevels(model.baseline) : null;
    const rider = model.riderBaseline ? { ...model.riderBaseline } : null;
    if (rider && levels && fileBase() === undefined) delete rider.riderStrengthX10kg;   // the file then asks to check the kilograms
    // Without a Boost read the key is left out, so such a file never changes Boost.
    const boost = model.boostBaseline ? { ...model.boostBaseline } : null;
    return levels || rider || boost ? { levels, rider, ...(boost ? { boost } : {}) } : null;
}

/**
 * Put the V3 objects from a backup file on screen as unsaved edits. Nothing is sent. Needs a read
 * from this bike first: that says which fields its firmware has, and what counts as changed.
 * Returns { loaded: [names], skipped: [reasons] }.
 */
export function loadModelFromBackup(v3) {
    const loaded = []; const skipped = [];
    if (v3?.levels) {
        const errors = Array.isArray(v3.levels) && v3.levels.length === P.LEVEL_COUNT
            ? v3.levels.flatMap((level, i) => P.validateLevel(level).map((e) => `P${i + 1}: ${e}`)) : ['zła liczba poziomów'];
        if (!model.baseline || !baseKnown()) skipped.push('poziomy V3: najpierw odczytaj rower');
        else if (errors.length) skipped.push(`poziomy V3: ${errors.join('; ')}`);
        else {
            const sourceT0 = v3.rider?.riderStrengthX10kg;
            if (Number.isInteger(sourceT0) && sourceT0 >= P.RIDER_LIMITS.strengthMin && sourceT0 <= P.RIDER_LIMITS.strengthMax) {
                const converted = levelsToBase(v3.levels, sourceT0, motorT0());
                model.levels = converted.levels;
                skipped.push(...conversionNotes(converted.unreachable));
            } else {
                model.levels = P.cloneLevels(v3.levels);
                skipped.push(FILE_KG_UNKNOWN);
            }
            model.revision.levels++; loaded.push('poziomy V3');
        }
    }
    if (v3?.rider) {
        const old = v3.rider;
        if (old.legacy || 'lowAssistOffIq' in old || 'lowAssistOnIq' in old) skipped.push('rowerzysta V3: dawny układ C1; pominięto dawne opcje');
        else if (old.effortMap === false || old.mapV2 === false || old.holdModel === false || old.hardMin === true || old.legacyRange === true || (old.tHold100ms !== undefined && old.tHold100ms !== P.RIDER_WIRE_T_HOLD)) skipped.push('rowerzysta V3: pominięto włączone dawne opcje');
        const base = model.riderBaseline;
        const rider = base && { ...base, iqMinLow: old.iqMinLow ?? base.iqMinLow, iqMinHigh: old.iqMinHigh ?? base.iqMinHigh };
        const errors = base ? P.validateRider(rider) : [];
        if (!base) skipped.push('rowerzysta V3: najpierw odczytaj rower');
        else if (errors.length) skipped.push(`rowerzysta V3: ${errors.join('; ')}`);
        else { model.rider = rider; model.revision.rider++; loaded.push('rowerzysta V3'); }
    }
    if (v3?.boost) {
        const source = v3.boost.currentDeciamp !== undefined ? { ...v3.boost, schema: 1, extraDeciamp: null, legacyCurrent: v3.boost.currentDeciamp } : v3.boost;
        const errors = P.validateBoost(source);
        if (model.caps && !model.caps.boost) skipped.push('Boost: ten sterownik go nie obsługuje');
        else if (!model.boostBaseline) skipped.push('Boost: najpierw odczytaj rower');
        else if (errors.length) skipped.push(`Boost: ${errors.join('; ')}`);
        else if (model.save?.locked) skipped.push('Boost: trwa zapis — wczytaj jeszcze raz po nim');
        else {
            const next = { ...boostFields(source) };
            delete next.currentDeciamp;
            if (model.boost.schema === 1) { next.schema = 1; next.extraDeciamp = null; next.legacyCurrent = model.boostBaseline.legacyCurrent; }
            else if (source.schema === 1) {
                next.schema = 2; delete next.legacyCurrent;
                next.extraDeciamp = source.legacyCurrent === 0 ? 0 : source.legacyCurrent === 160 ? 20 : model.boostBaseline.extraDeciamp;
                if (source.legacyCurrent !== 0 && source.legacyCurrent !== 160) skipped.push('Boost: zachowano obecny dodatkowy prąd silnika');
            }
            model.boost = next; model.revision.boost++; loaded.push('Boost');
        }
    }
    model.saveResult = null;
    if (loaded.length) markUnsavedInRam();
    renderPanel();
    return { loaded, skipped };
}

/** What the top bar's Save… may send for the model and the rider object. */
export const v3ModelScope = () => {
    const writable = v3ModelCanWrite() && !!model.readOk?.levels && baseKnown();
    const riderWritable = v3RiderCanWrite() && !!model.readOk?.rider;
    const boostWritable = v3BoostCanWrite() && !!model.readOk?.boost;
    return {
        writable, dirty: v3ModelIsDirty() || !model.baseline,
        riderWritable, riderDirty: riderDirty(),
        boostWritable, boostDirty: boostDirty(),
        // b6 bit 0 = 0. Pending: our accepted write, the controller stores it by itself. Otherwise
        // nothing will store it until it is written (a new controller, defaults loaded in RAM).
        boostUnstored: !!model.boostBaseline && model.boostSaved === false,
        boostPending: model.boostPending,
        // Edits of something read before that cannot be written now (reconnected, not read again).
        held: [!writable && v3ModelIsDirty() && 'V3 modes', !riderWritable && !!model.riderBaseline && riderDirty() && 'V3 rider',
            !boostWritable && (boostDirty() || model.boostPending) && 'V3 Boost'].filter(Boolean),
    };
};

// ---- preset file (same model, same file for people with a different bike) ---------------

// Preset format and validation live in the protocol module (pure, unit-tested).

function bindPresetButtons() {
    el('evdV3PresetExport')?.addEventListener('click', () => {
        const preset = P.buildPreset(model.levels, el('evdV3PresetName')?.value || '', el('evdV3PresetNote')?.value || '', fileBase());
        const blob = new Blob([JSON.stringify(preset, null, 2)], { type: 'application/json' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `${(preset.name || 'evistdrive-profiles').replace(/[^\w.-]+/g, '_')}.json`;
        link.click();
        URL.revokeObjectURL(link.href);
    });
    const input = el('evdV3PresetFile');
    el('evdV3PresetImport')?.addEventListener('click', () => input?.click());
    input?.addEventListener('change', async () => {
        const file = input.files?.[0];
        input.value = '';
        if (!file) return;
        try {
            const preset = P.parsePreset(await file.text());
            if (!baseKnown()) throw new Error(BASE_MISSING);
            const base = preset.riderStrengthX10kg;
            const converted = base === undefined ? { levels: preset.levels, unreachable: [] } : levelsToBase(preset.levels, base, motorT0());
            model.levels = converted.levels;
            model.note = [`Wczytano preset${preset.name ? ` „${preset.name}”` : ''} na ekran. Nic nie wysłano do sterownika.`, ...(base === undefined ? [FILE_KG_UNKNOWN] : conversionNotes(converted.unreachable))].join(' ');
            markEdited(0);
        } catch (error) {
            model.note = `Preset odrzucony: ${error.message}`;
        }
        renderPanel();
    });
}

export function bindModelPanel() {
    window.addEventListener('evd-edited', () => refreshSaveBar());
    window.addEventListener('evd-limits-changed', () => { onPowerSourceChanged(); renderBoostCurrent(); });
    window.addEventListener('beforeunload', (event) => {
        if (readDone() && pendingChanges().length) { event.preventDefault(); event.returnValue = ''; }
    });
    el('evdV3Read')?.addEventListener('click', () => { void readModelFromBike(); });
    el('evdV3WriteAll')?.addEventListener('click', () => { void writeAllLevels(); });
    el('evdV3Persist')?.addEventListener('click', () => { void persistModel(); });
    el('evdV3Factory')?.addEventListener('click', () => { void restoreFactory(); });
    el('evdV3Discover')?.addEventListener('click', async () => { await discoverModel(); renderPanel(); });
    document.querySelectorAll('#evdV3ViewToggle [data-view]').forEach((b) => {
        b.addEventListener('click', () => setProfilesView(b.dataset.view));
    });
    bindPresetButtons();
    // The panel owns no CAN event: it redraws when the model is read, edited or the tab opens.
    window.addEventListener('app-tab-changed', (event) => {
        if (event.detail?.tab === 'ebics-profiles' || event.detail === 'ebics-profiles') renderPanel();
    });
    window.addEventListener('resize', () => refreshCharts());
    renderPanel();
}

// Exposed for the browser render check and for debugging in the console.
export const _modelForTests = model;
export const _loadViewForTests = loadView;

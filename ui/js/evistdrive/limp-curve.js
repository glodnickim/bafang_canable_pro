// evistdrive/limp-curve.js — low-SoC battery-current limit, as the firmware computes it.
//
// Mirrors soc_current_cap_update() in the firmware's src/soc_core.c: full limit down to stage 1,
// a straight line to `powerPct` at stage 2, then constant until the undervoltage cutoff. Without
// a usable stage 2 the line runs on to 0 % SoC. It caps the BATTERY current; it does not scale
// the assist levels. Pure, tested in tests/limp_curve.js.

export const LIMP_DISABLED = 0xFF;
export const LIMP_POWER_DEFAULT = 50;

const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);

export const limpOn = (stage1) => isNumber(stage1) && stage1 >= 1 && stage1 <= 100;

export const limpStage2Active = (stage1, stage2) => limpOn(stage1)
    && isNumber(stage2) && stage2 > 0 && stage2 < stage1;

/** A value outside 5–100 is replaced by the default, as in the firmware. */
export const limpPower = (powerPct) => (isNumber(powerPct) && powerPct >= 5 && powerPct <= 100
    ? powerPct : LIMP_POWER_DEFAULT);

/** Battery-current limit in percent of "Maximum battery current" at this SoC. */
export function limpLimitPct(soc, stage1, stage2, powerPct) {
    if (!limpOn(stage1) || soc >= stage1) return 100;
    const floor = limpPower(powerPct);
    const low = limpStage2Active(stage1, stage2) ? stage2 : 0;
    if (soc <= low) return floor;
    return floor + (100 - floor) * (soc - low) / (stage1 - low);
}

/**
 * CHRONICLE — src/rules.js
 * -----------------------------------------------------------
 * Generic, pure rule primitives for preset definitions.
 * No SillyTavern APIs, no FF-specific names. A preset declares
 * rules in tracker `config.rules`; this module interprets them.
 * Anything a rule cannot express falls back to the LLM via the
 * tracker `prompt` — the LLM proposes, code validates/clamps.
 */

import { debug } from "./log.js";

export function clamp(value, min, max) {
  let n = Number(value);
  if (!Number.isFinite(n)) { debug("clamp", `value=${value} non-finite -> ${min ?? max ?? 0}`); return min ?? max ?? 0; }
  if (min !== undefined) n = Math.max(min, n);
  if (max !== undefined) n = Math.min(max, n);
  debug("clamp", `value=${value} -> ${n} (min=${min} max=${max})`);
  return n;
}

export function clampInt(value, min, max) {
  return Math.round(clamp(value, min, max));
}

const MONTHS = ["January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Roll a die. `rand` is injectable for tests. */
export function rollDice(sides, rand = Math.random) {
  const roll = Math.floor(rand() * sides) + 1;
  debug("rollDice", `d${sides} -> ${roll}`);
  return roll;
}

export function rollDiceMany(count, sides, rand = Math.random) {
  return Array.from({ length: count }, () => rollDice(sides, rand));
}

/* ---------- Dice / DC ---------- */

// Canonical bands (DnD module set). The BOLT CoT's overlapping
// bands are not used.
export const DC_BANDS = [
  { label: "Easy", min: 1, max: 5 },
  { label: "Mod", min: 6, max: 10 },
  { label: "Hard", min: 11, max: 15 },
  { label: "Impossible", min: 16, max: 20 },
];

export function dcBand(dc, bands = DC_BANDS) {
  return bands.find((b) => dc >= b.min && dc <= b.max) ?? null;
}

/** Outcome from a roll against a locked DC. Pure roll vs DC (mods
 *  only shift the threshold): 1 = Crit Failure, max roll = Crit Success,
 *  roll + mods >= DC = Success, otherwise Failure. */
export function diceOutcome(roll, dc, mods = 0, sides = 20) {
  const delta = roll + mods - dc;
  const result = roll === 1 ? { tier: "Crit Failure", delta }
    : roll === sides ? { tier: "Crit Success", delta }
    : delta >= 0 ? { tier: "Success", delta } : { tier: "Failure", delta };
  debug("diceOutcome", `roll=${roll} dc=${dc} mods=${mods} -> ${result.tier} (delta=${delta})`);
  return result;
}

/** Parse a 12-hour clock ("04:20 PM") to minutes since midnight, or null. */
export function parseClock(value) {
  const m = String(value ?? "").trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!m) return null;
  let h = Number(m[1]) % 12;
  if (/pm/i.test(m[3])) h += 12;
  return h * 60 + Number(m[2]);
}

/** Format minutes since midnight back to 12-hour clock. */
export function formatClock(minutes) {
  const m = ((minutes % 1440) + 1440) % 1440;
  const h24 = Math.floor(m / 60);
  const h = h24 % 12 || 12;
  return `${String(h).padStart(2, "0")}:${String(m % 60).padStart(2, "0")} ${h24 < 12 ? "AM" : "PM"}`;
}

/** Advance a clock string by elapsed minutes (forward only). */
export function advanceClock(value, minutes) {
  const base = parseClock(value);
  if (base === null || !Number.isFinite(Number(minutes))) { debug("advanceClock", `unparseable: ${value} +${minutes}`); return value; }
  debug("advanceClock", `${value} +${minutes}min -> ${formatClock(base + Math.max(0, Number(minutes)))}`);
  return formatClock(base + Math.max(0, Number(minutes)));
}

/** Parse "Month DD, YYYY" (optionally preceded by "Day N -") into parts, or null. */
export function parseDateParts(value) {
  const m = String(value ?? "").trim().match(/([A-Z][a-z]+)\s+(\d{1,2}),\s*(\d{4})/);
  if (!m) return null;
  const mi = MONTHS.indexOf(m[1]);
  if (mi === -1) return null;
  return { month: mi, day: Number(m[2]), year: Number(m[3]) };
}

/** Is this value a parseable date (ISO or Month DD, YYYY)? */
export function isDateValue(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value ?? "").trim()) || parseDateParts(value) !== null;
}

/** Advance a date by whole days (forward only). Preserves "Day N - Weekday,
 *  Month DD, YYYY" format when present; ISO otherwise. */
export function advanceDate(value, days) {
  const n = Number.isFinite(Number(days)) ? Math.max(0, Number(days)) : 0;
  const parts = parseDateParts(value);
  if (parts) {
    const d = new Date(Date.UTC(parts.year, parts.month, parts.day) + n * 86400000);
    const dayMatch = String(value ?? "").trim().match(/^Day\s+(\d+)/);
    const datePart = `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
    return dayMatch
      ? `Day ${Number(dayMatch[1]) + n} - ${WEEKDAYS[d.getUTCDay()]}, ${datePart}`
      : datePart;
  }
  const base = Date.parse(String(value ?? "").trim());
  if (!Number.isFinite(base)) return value;
  const d = new Date(base + n * 86400000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/** Clock/date detection: explicit rule, or the canonical tracker name. */
export function isClock(t) { return t?.config?.rules?.clock || t?.name === "Time"; }
export function isDate(t) { return t?.config?.rules?.date || t?.name === "Date"; }

/** Modifier from a bounded score (e.g. Bond -> DC mod). */
export function scoreModifier(value, tiers) {
  for (const t of tiers) {
    if (t.min !== undefined && value >= t.min) return t.mod;
    if (t.max !== undefined && value <= t.max) return t.mod;
  }
  return 0;
}

/* ---------- Periodic checks ---------- */

/**
 * rule: { every, threshold, field, target, delta, reset, decay }
 * On ct % every == 0: if field >= threshold, target += delta and
 * field resets. Else if decay, field decays by 1 (caller decides
 * whether decay applies, e.g. no positive interaction this cycle).
 * `bounds` = { target: { min, max } } for clamping.
 */
export function applyPeriodic(row, rule, ct, bounds = {}) {
  if (!rule || ct % rule.every !== 0) { debug("applyPeriodic", `no trigger (ct=${ct} every=${rule?.every})`); return row; }
  debug("applyPeriodic", `ct=${ct} every=${rule.every} field=${rule.field} threshold=${rule.threshold} delta=${rule.delta}`);
  const fieldVal = Number(row[rule.field] ?? 0);
  if (fieldVal >= rule.threshold) {
    const target = rule.target ?? rule.field;
    const b = bounds[target] ?? {};
    return {
      ...row,
      [target]: clampInt((Number(row[target] ?? 0) + rule.delta), b.min ?? -Infinity, b.max ?? Infinity),
      [rule.field]: rule.reset ?? 0,
    };
  }
  if (rule.decay && fieldVal > 0) return { ...row, [rule.field]: fieldVal - 1 };
  return row;
}

/* ---------- Conversion-only fields ---------- */

/**
 * Apply a delta to a field. If the field is conversion-only
 * (`rules[field].onlyVia`) and the delta is positive but `via`
 * is not the allowed source, the increase is blocked.
 * `rules` = { field: { min, max, onlyVia } }.
 */
export function applyDelta(row, field, delta, via, rules = {}) {
  const r = rules[field] ?? {};
  debug("applyDelta", `field=${field} delta=${delta} via=${via} onlyVia=${r.onlyVia ?? "-"}`);
  if (delta > 0 && r.onlyVia && via !== r.onlyVia) { debug("applyDelta", `blocked by onlyVia=${r.onlyVia}`); return row; }
  return {
    ...row,
    [field]: clampInt((Number(row[field] ?? 0) + delta), r.min ?? -Infinity, r.max ?? Infinity),
  };
}

/* ---------- Aging / caps (list bullets) ---------- */

/** Age bullets by `by`; delete unlocked at age >= deleteAt. Locked stay
 *  frozen (age unchanged) but count lockTurns and are deleted after
 *  `lockDeleteAt` turns. Fired bullets pass through unchanged. */
export function ageBullets(bullets, { by = 1, deleteAt = 10, lockedFrozen = true, lockDeleteAt = 12 } = {}) {
  debug("ageBullets", `${bullets.length} bullets, by=${by} deleteAt=${deleteAt} lockDeleteAt=${lockDeleteAt}`);
  return bullets
    .map((b) => {
      if (b.fired) return b;
      if (b.locked && lockedFrozen) return { ...b, lockTurns: (Number(b.lockTurns) || 0) + 1 };
      return { ...b, age: (Number(b.age) || 0) + by };
    })
    .filter((b) => {
      if (b.fired) return true;
      if (b.locked && lockedFrozen) return (Number(b.lockTurns) || 0) < lockDeleteAt;
      return (Number(b.age) || 0) < deleteAt;
    });
}

/** Keep only the last `max` items (array order = oldest first). */
export function capList(items, max) {
  if (max <= 0) return items;
  return items.slice(-max);
}

/* ---------- Table selection ---------- */

/** Duo table when few named NPCs or no off-screen NPCs; else standard. */
export function selectTable(namedCount, offScreenCount, tables) {
  debug("selectTable", `named=${namedCount} offScreen=${offScreenCount} -> ${namedCount <= 2 || offScreenCount === 0 ? "duo" : "standard"}`);
  if (namedCount <= 2 || offScreenCount === 0) return tables.duo ?? tables.standard;
  return tables.standard ?? tables.duo;
}

/** Look up an event for a roll in a [{min,max,event}] table. */
export function eventFromTable(table, roll) {
  const event = table.find((e) => roll >= e.min && roll <= e.max)?.event ?? "CALM";
  debug("eventFromTable", `roll=${roll} -> ${event}`);
  return event;
}

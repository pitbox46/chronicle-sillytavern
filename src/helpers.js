/**
 * CHRONICLE — src/helpers.js
 * -----------------------------------------------------------
 * Pure helpers shared by generate.js (LLM updates) and tools.js
 * (tool application). No SillyTavern APIs except via store.js
 * (sceneCounts); everything else is plain data manipulation.
 */

import * as store from "./store.js";
import {
  clampInt, applyPeriodic, ageBullets, capList, parseClock, rollDiceMany,
} from "./rules.js";
import { currentLocation } from "./codex.js";
import { debug } from "./log.js";

/* ---------- answer cleaning ---------- */

const PLACEHOLDER = /^\(?(unknown|empty|none|n\/a|no change|same|not (mentioned|specified|stated|known))\)?\.?$/i;

function stripLabel(line) {
  // "Mira's Appearance: red hair" → "red hair" — but never eat times like "04:20".
  return line.replace(/^(?=[^:\n]{0,28}[A-Za-z])[\w'"’ .-]{1,28}:\s*/, "").trim();
}

/**
 * Prose-safe cleaner for the editor: strip leaked thinking blocks and
 * stray fences, but PRESERVE paragraph breaks — unlike clean(), which
 * stops at the first blank line (correct for single-value answers).
 */
export function cleanEdited(text) {
  debug("cleanEdited", `input len=${String(text ?? "").length}`);
  let v = text.trim();
  v = v.replace(/<think>[\s\S]*?<\/think>/gi, "");
  v = v.replace(/<thinking>[\s\S]*?<\/thinking>/gi, "");
  v = v.replace(/<\|channel\|>[\s\S]*?<\|message\|>/gi, "");
  v = v.replace(/<\|[^|>]{1,30}\|>/g, "");
  v = v.replace(/<\/?[a-z][\w-]{0,24}>/gi, "");
  v = v.replace(/^```[\s\S]*?\n|```$/g, "");
  return v.trim();
}

/** Clean a raw model reply into a value. */
export function clean(text) {
  debug("clean", `input len=${String(text ?? "").length}`);
  let v = text.trim();
  // Reasoning models (thinking blocks) — amputate before anything else.
  v = v.replace(/<think>[\s\S]*?<\/think>/gi, "");
  v = v.replace(/<thinking>[\s\S]*?<\/thinking>/gi, "");
  v = v.replace(/<\|channel\|>[\s\S]*?<\|message\|>/gi, "");
  v = v.replace(/<\|[^|>]{1,30}\|>/g, "");
  v = v.replace(/<\/?[a-z][\w-]{0,24}>/gi, "");        // leaked tags like <answer>
  v = v.split(/\nQuestion:|\nRecent scene:/)[0];      // cut prompt echoes
  v = v.replace(/^```[\s\S]*?\n|```$/g, "");          // stray code fences

  const good = [];
  const timeOnly = [];  // bare timestamps: junk for most fields, THE answer for a Time field
  for (let line of v.split("\n")) {
    line = line.trim();
    if (!line) { if (good.length) break; else continue; } // stop at blank after answer
    if (/^answer[:\s]*$/i.test(line)) { if (good.length) break; else continue; }
    if (/^[_*~=#-]{3,}/.test(line)) continue;            // junk decoration
    let c = line.replace(/^answer\s*[:=]\s*/i, "");
    c = stripLabel(c);
    c = c.replace(/^[:\-–—\s]+/, "");
    c = c.replace(/^["'`*\[\(]+|["'`*\]\)]+$/g, "");  // quotes/asterisks/brackets
    c = c.trim();
    if (!c || /^[\W_]+$/.test(c) || PLACEHOLDER.test(c)) continue;
    if (/^\d{1,2}:\d{2}\s*(AM|PM)?$/i.test(c)) { timeOnly.push(c); continue; }
    good.push(c);
  }
  if (good.length) return good.join("\n").trim();
  return timeOnly[0] ?? "";
}

export const firstNumber = (v, fallback) => {
  const m = String(v).match(/-?\d+(\.\d+)?/);
  return m ? parseFloat(m[0]) : fallback;
};
export const firstLine = (v) => v.split("\n")[0].trim();

/* ---------- current-value phrasing ---------- */

/**
 * Phrase the "current value" part of a question. When the value
 * is empty or junk we DON'T show a placeholder — models echo
 * "(unknown)" back instead of thinking. We just ask directly.
 */
export function currentLine(label, value) {
  const sv = String(value ?? "").trim();
  const isJunk = sv === "" || /^[\W_]+$/.test(sv) || /^\(?(unknown|empty|none|n\/a)\)?$/i.test(sv);
  debug("currentLine", `label=${label} value=${JSON.stringify(sv)} junk=${isJunk}`);
  return isJunk
    ? `Based on the recent scene, what is "${label}"?`
    : `Current "${label}": ${sv}\nWhat is "${label}" now?`;
}

/* ---------- table column bounds ---------- */

function colBoundsFromCol(col) {
  return {
    min: col.min ?? (col.kind === "percent" ? 0 : -Infinity),
    max: col.max ?? (col.kind === "percent" ? 100 : Infinity),
  };
}

/** Clamp a numeric answer to a column's bounds. */
export function clampColumn(col, value, fallback) {
  if (!Number.isFinite(Number(value))) return fallback;
  const b = colBoundsFromCol(col);
  return clampInt(value, b.min, b.max);
}

/** Bounds map for periodic rules, from rules.fields + column definitions. */
function fieldBoundsMap(t, columns) {
  const map = {};
  for (const c of columns) {
    const r = t.config?.rules?.fields?.[c.name] ?? {};
    map[c.name] = { min: c.min ?? r.min ?? -Infinity, max: c.max ?? r.max ?? Infinity };
  }
  return map;
}

/** Apply all declared periodic rules to a table row for the current turn. */
export function applyPeriodicRules(t, row, columns) {
  const ct = store.getTurn();
  debug("applyPeriodicRules", `tracker=${t.name} ct=${ct} periodic=${t.config?.rules?.periodic?.length ?? 0}`);
  let r = row;
  for (const rule of t.config?.rules?.periodic ?? []) {
    r = applyPeriodic(r, rule, ct, fieldBoundsMap(t, columns));
  }
  return r;
}

/** Tick a table row's Step when the tracker declares a tick rule.
 *  Code owns Step: +by each turn, reset to 0 when it reaches Max
 *  (the task is complete — the model then inputs the next task). */
export function tickRow(t, row) {
  const tick = t.config?.rules?.tick;
  debug("tickRow", `tracker=${t.name} tick=${tick ? JSON.stringify(tick) : "none"} row=${row?.name}`);
  if (!tick) return row;
  if (tick.offScreenOnly && row.present !== false) return row;
  const field = tick.field ?? "Step";
  const step = (Number(row.fields?.[field]) || 0) + (tick.by ?? 1);
  const max = tick.max ?? row.fields?.Max ?? Number.MAX_SAFE_INTEGER;
  return { ...row, step: step >= max ? 0 : step };
}

/** Deterministic post-rules for a table value (tick + periodic). */
export function applyTablePostRules(t, value, columns) {
  debug("applyTablePostRules", `tracker=${t.name} rows=${value?.rows?.length ?? 0}`);
  for (const row of value.rows) {
    const ticked = tickRow(t, row);
    if (ticked !== row) {
      row.fields ??= {};
      if (ticked.step !== undefined) row.fields[t.config.rules.tick.field ?? "Step"] = ticked.step;
    }
    if (t.config?.rules?.periodic?.length) {
      const fields = row.fields ?? {};
      const periodicRow = applyPeriodicRules(t, fields, columns);
      if (periodicRow !== fields) row.fields = periodicRow;
    }
  }
  return value;
}

/* ---------- bullet lists ---------- */

/** Truncate to `max` words (formal cap: ≤8 for bullets, ≤6 for fired). */
function limitWords(text, max) {
  return String(text ?? "").trim().split(/\s+/).filter(Boolean).slice(0, max).join(" ");
}

/** Parse a bullet string "[desc] (w1-3, a0/10) [dep: ...] [secret]
 *  [LOCKED: TYPE: target (tN)]" into a structured bullet. */
export function parseBullet(s) {
  const raw = String(s ?? "");
  const fired = /^FIRED\s*:\s*/i.test(raw) || /^\s*\[FIRED\]/i.test(raw);
  const body = raw.replace(/^FIRED\s*:\s*/i, "").replace(/^\s*\[FIRED\]\s*/, "");
  const m = body.match(/^\s*(.+?)\s*\(w(\d)\s*,\s*a(\d+)\/?\d*\)/);
  const rest = m ? body.slice(m[0].length) : "";
  const depM = rest.match(/\[dep:\s*([^\]]+)\]/i);
  const lockedM = rest.match(/\[LOCKED(?:\s*:?\s*([^\]]+))?\]/i);
  let lockType = "", lockTarget = "", lockTurns = undefined;
  if (lockedM) {
    const inner = (lockedM[1] ?? "").trim();
    const colon = inner.indexOf(":");
    if (colon >= 0) {
      lockType = inner.slice(0, colon).trim().toUpperCase();
      lockTarget = inner.slice(colon + 1).trim().replace(/\s*\(t\d+\)$/, "");
    } else if (inner) {
      lockType = inner.trim().toUpperCase();
    }
  }
  const turnsM = rest.match(/\(t(\d+)\)/);
  if (turnsM) lockTurns = Number(turnsM[1]);
  if (!m) {
    return { text: body.trim(), weight: 1, age: 0, locked: !!lockedM, lockType, lockTarget, lockTurns, dep: depM ? depM[1].trim() : "", secret: /\[secret\]/i.test(rest), fired, calamity: /\[CALAMITY\]/i.test(rest) };
  }
  return {
    text: m[1].trim(), weight: Number(m[2]) || 1, age: Number(m[3]) || 0,
    locked: !!lockedM, lockType, lockTarget, lockTurns,
    dep: depM ? depM[1].trim() : "", secret: /\[secret\]/i.test(rest), fired, calamity: /\[CALAMITY\]/i.test(rest),
  };
}

function serializeBullet(b) {
  let out = `${b.text} (w${b.weight}, a${b.age}/10)`;
  if (b.dep) out += ` [dep: ${b.dep}]`;
  if (b.secret) out += " [secret]";
  if (b.locked) {
    out += ` [LOCKED${b.lockType ? `: ${b.lockType}${b.lockTarget ? ": " + b.lockTarget : ""}` : ""}]`;
    if (b.lockTurns != null) out += ` (t${b.lockTurns})`;
  }
  if (b.calamity) out += " [CALAMITY]";
  return b.fired ? `FIRED: ${out}` : out;
}

export function isChekhov(t) {
  return !!t?.config?.rules?.chekhov || /chekhov/i.test(String(t?.name ?? ""));
}

/** Normalized identity of a bullet: its description only, lowercased
 *  with punctuation/whitespace collapsed and possessives dropped —
 *  so "Mira's sword", "Mira's sword." and "Mira sword" (or w/a
 *  variants) count as the same gun. */
export function normalizeBulletKey(text) {
  return String(text ?? "")
    .replace(/['’]s\b/gi, "")
    .toLowerCase()
    .replace(/[^\w\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Keep the first bullet per normalized description, dropping later
 *  near-duplicates (same description, different w/a values). */
export function dedupBulletObjects(bullets) {
  const seen = new Set();
  const kept = [];
  for (const b of bullets) {
    const key = normalizeBulletKey(b.text);
    if (!key) continue;
    if (seen.has(key)) { debug("dedupBulletObjects", `dropped duplicate: ${JSON.stringify(b.text)}`); continue; }
    seen.add(key);
    kept.push(b);
  }
  return kept;
}

/** Cap a bullet list (active/locked/fired split) WITHOUT aging.
 *  Defaults: 6 active + 4 locked + 3 fired; rules.cap overrides. */
export function capBullets(t, bullets) {
  const cap = t.config?.rules?.cap ?? {};
  const firedMax = t.config?.rules?.chekhov?.firedMax ?? cap.firedMax ?? 3;
  const active = bullets.filter((b) => !b.fired && !b.locked);
  const locked = bullets.filter((b) => !b.fired && b.locked);
  const fired = bullets.filter((b) => b.fired);
  return [...capList(active, cap.maxActive ?? 6).map(serializeBullet),
          ...capList(locked, cap.maxLocked ?? 4).map(serializeBullet),
          ...capList(fired, firedMax).map(serializeBullet)];
}

/** Dedup + cap a list of bullet strings, WITHOUT aging. Used after
 *  aging has already been applied once, so a newly added bullet
 *  does not get aged a second time. */
export function dedupAndCapBullets(t, items) {
  debug("dedupAndCapBullets", `tracker=${t.name} items=${items.length}`);
  return capBullets(t, dedupBulletObjects(items.map(parseBullet)));
}

/** Add ONE bullet to a list of bullet strings. New bullets start at
 *  age 0 (the model reports w, code owns age — like Agenda's tick).
 *  A bullet whose description already exists is ignored — no duplicate. */
export function addBullet(items, raw) {
  let parsed;
  if (raw && typeof raw === "object") {
    // Structured initial details only — code owns age (a0).
    parsed = {
      text: limitWords(raw.desc ?? raw.text ?? "", 8),
      weight: Math.min(3, Math.max(1, Number(raw.w ?? raw.weight) || 1)),
      age: 0, locked: !!raw.locked,
      lockType: String(raw.lockType ?? "").trim().toUpperCase(),
      lockTarget: String(raw.lockTarget ?? raw.deadline ?? "").trim(),
      lockTurns: raw.locked ? 0 : undefined,
      dep: String(raw.dep ?? "").trim(), secret: !!raw.secret, fired: false, calamity: false,
    };
  } else {
    parsed = parseBullet(raw);
    parsed.text = limitWords(parsed.text, 8);
    parsed.age = 0;
    parsed.weight = Math.min(3, Math.max(1, Number(parsed.weight) || 1));
    parsed.lockTurns = parsed.locked ? 0 : undefined;
  }
  if (!parsed.text) return items;
  const key = normalizeBulletKey(parsed.text);
  if (items.some((i) => normalizeBulletKey(parseBullet(i).text) === key)) {
    debug("addBullet", `duplicate ignored: ${JSON.stringify(parsed.text)}`);
    return items;
  }
  debug("addBullet", `added: ${JSON.stringify(parsed.text)} (w${parsed.weight}, a0)`);
  return [...items, serializeBullet(parsed)];
}

/** Age + cap a bullet list (active/locked split by rules.cap).
 *  Dedups first, so pre-existing duplicates never survive an update.
 *  IMMUTABLE while aging: existing bullets keep their description,
 *  weight and locked flag — only age increments (locked bullets
 *  stay frozen, via ageBullets). The model never rewrites them;
 *  it only adds genuinely new bullets (see addBullet). */
export function ageAndCapBullets(t, items) {
  const rules = t.config?.rules ?? {};
  debug("ageAndCapBullets", `tracker=${t.name} items=${items.length} rules=${JSON.stringify(rules)}`);
  const aged = ageBullets(dedupBulletObjects(items.map(parseBullet)),
    { ...(rules.aging ?? { by: 1, deleteAt: 10, lockedFrozen: true }),
      lockDeleteAt: rules.chekhov?.lockDeleteAt ?? rules.aging?.lockDeleteAt ?? 12 });
  return capBullets(t, aged);
}

/** Remove ONE bullet by normalized description (exact wording only
 *  up to case/punctuation/possessives — never rewrites a bullet). */
export function removeBullet(items, rawDesc) {
  const key = normalizeBulletKey(rawDesc);
  if (!key) return items;
  return items.filter((i) => normalizeBulletKey(parseBullet(i).text) !== key);
}

/* ---------- Chekhov firing (code-owned) ---------- */

/** Current scene context code can verify: clock, present names, location.
 *  Speaking/mood/pace are not in Chronicle state, so they are not
 *  evaluated — thresholds stay higher (conservative). */
export function chekhovContext() {
  const timeTracker = store.trackers().find((x) => x.name === "Time" || x.config?.rules?.clock);
  const present = new Set();
  for (const [name, isPresent] of store.presentByName() ?? []) {
    if (isPresent) present.add(name);
  }
  const loc = currentLocation()?.name ?? "";
  debug("chekhovContext", `now=${parseClock(timeTracker?.value)} present=${[...present].join(",")} location=${loc}`);
  return { nowMinutes: parseClock(timeTracker?.value), presentNames: present, locationName: loc };
}

export function unlockBullet(b, ctx) {
  if (!b.locked || b.fired) return b;
  const target = String(b.lockTarget ?? "").trim();
  const lower = target.toLowerCase();
  let eligible = false;
  if (b.lockType === "TIME") {
    const deadline = parseClock(target);
    if (deadline != null && ctx.nowMinutes != null && ctx.nowMinutes >= deadline) eligible = true;
  } else if (b.lockType === "CHAR") {
    eligible = !!lower && ctx.presentNames.has(lower);
  } else if (b.lockType === "CROWD") {
    eligible = ctx.presentNames.size > 2;
  } else if (b.lockType === "DEP") {
    const hay = `${b.text} ${b.dep ?? ""} ${target}`.toLowerCase();
    eligible = [...ctx.presentNames].some((n) => hay.includes(n)) ||
      (!!ctx.locationName && hay.includes(ctx.locationName.toLowerCase()));
  }
  // STATE / CONDITION / CONTRADICTION are subjective — stay locked
  // until the model removes them (stale/contradiction).
  if (!eligible) return b;
  debug("unlockBullet", `unlocked: ${JSON.stringify(b.text)} (${b.lockType})`);
  return { ...b, locked: false, lockType: "", lockTarget: "", lockTurns: undefined };
}

/** Effective fire threshold: base (w1=18, w2=13, w3=8) − age
 *  −1 present −1 location −2 urgency (deadline within 2 mins). */
export function chekhovThreshold(b, ctx) {
  const base = { 1: 18, 2: 13, 3: 8 }[Math.min(3, Math.max(1, Number(b.weight) || 1))] ?? 18;
  let threshold = base - (Number(b.age) || 0);
  const hay = `${b.text} ${b.dep ?? ""} ${b.lockTarget ?? ""}`.toLowerCase();
  if ([...ctx.presentNames].some((n) => hay.includes(n))) threshold -= 1;
  if (ctx.locationName && hay.includes(ctx.locationName.toLowerCase())) threshold -= 1;
  const deadline = parseClock(b.lockTarget);
  if (deadline != null && ctx.nowMinutes != null && deadline >= ctx.nowMinutes && deadline - ctx.nowMinutes <= 2) {
    threshold -= 2;
  }
  return Math.max(1, threshold);
}

/** Evaluate one Chekhov turn (after aging): unlock eligible locks,
 *  then roll 5 d20 seeds against eligible (age ≥ 4, unlocked)
 *  bullets. Nat 1 jams (delete); Nat 20 with ≥2 fires grants −4
 *  to the remaining eligible; Nat 1 with ≥2 fires flags calamity.
 *  Fired bullets move to the fired list (last 3, ≤6 words). */
export function evaluateChekhov(t, items, ctx = chekhovContext(), seeds = rollDiceMany(5, 20)) {
  debug("evaluateChekhov", `tracker=${t.name} items=${items.length} seeds=${seeds.join(",")}`);
  const unlocked = items.map((i) => unlockBullet(parseBullet(i), ctx));
  const eligibleIdx = unlocked.map((b, i) => ({ b, i })).filter(({ b }) => !b.fired && !b.locked && (Number(b.age) || 0) >= 4);
  const fired = [];
  const jammed = [];
  const firedIdx = new Set();
  const jammedIdx = new Set();
  eligibleIdx.slice(0, 5).forEach(({ b, i }, k) => {
    const roll = seeds[k];
    if (roll === 1) { jammed.push(b); jammedIdx.add(i); return; }
    if (roll >= chekhovThreshold(b, ctx)) { fired.push(b); firedIdx.add(i); }
  });
  if (seeds.some((s) => s === 20) && fired.length >= 2) {
    eligibleIdx.slice(0, 5).forEach(({ b, i }, k) => {
      if (firedIdx.has(i) || jammedIdx.has(i)) return;
      if (seeds[k] >= chekhovThreshold(b, ctx) - 4) { fired.push(b); firedIdx.add(i); }
    });
  }
  const calamity = seeds.some((s) => s === 1) && fired.length >= 2;
  const kept = unlocked.filter((_, i) => !firedIdx.has(i) && !jammedIdx.has(i));
  const firedEntries = fired.map((b) => ({ ...b, text: limitWords(b.text, 6), fired: true, locked: false, lockType: "", lockTarget: "", lockTurns: undefined, calamity }));
  const result = dedupAndCapBullets(t, [...kept.map(serializeBullet), ...firedEntries.map(serializeBullet)]);
  debug("evaluateChekhov", `fired=${firedEntries.length} jammed=${jammed.length} calamity=${calamity}`);
  return { items: result, fired: firedEntries.map(serializeBullet), jammed: jammed.map((b) => b.text), calamity };
}

/** Prune a list to max entries, preserving items with the given prefix.
 *  Drops the OLDEST non-preserved entry first, one at a time, until
 *  at max — preserved entries are never dropped, even if they
 *  alone exceed max. Order is preserved. */
export function prunePreserving(items, max, prefix) {
  const result = [...items];
  while (result.length > max) {
    const idx = result.findIndex((i) => !String(i).trim().startsWith(prefix));
    if (idx < 0) break; // all preserved — never prune them
    result.splice(idx, 1);
  }
  return result;
}

/** Whether a notebook entry is tagged [R], [T], or [D]. */
export function isNotebookTagged(entry) {
  return /^\s*\[(R|T|D)\]\s+\S/.test(String(entry ?? ""));
}

/** Normalized identity of a notebook entry: content after the tag,
 *  case/punctuation/possessive-insensitive — so "[T] Mira's sword"
 *  and "[D] Mira sword" count as the same entry. */
export function normalizeNotebookKey(entry) {
  return normalizeBulletKey(String(entry ?? "").replace(/^\s*\[(?:R|T|D)\]\s*/, ""));
}

/** Enforce the notebook invariant on a list: drop untagged entries,
 *  dedup by content (first occurrence wins), then prune non-[R]
 *  entries oldest-first when over max (never prune [R]). */
export function normalizeNotebookEntries(items, max, preservePrefix = "[R]") {
  debug("normalizeNotebookEntries", `items=${items.length} max=${max}`);
  const seen = new Set();
  const deduped = [];
  for (const raw of items) {
    const entry = String(raw ?? "").trim();
    if (!entry || !isNotebookTagged(entry)) {
      debug("normalizeNotebookEntries", `dropped untagged: ${JSON.stringify(entry)}`);
      continue;
    }
    const key = normalizeNotebookKey(entry);
    if (!key || seen.has(key)) {
      debug("normalizeNotebookEntries", `dropped duplicate: ${JSON.stringify(entry)}`);
      continue;
    }
    seen.add(key);
    deduped.push(entry);
  }
  return prunePreserving(deduped, max, preservePrefix);
}

/** Notebook invariant for a tracker: tagged, deduped, pruned. */
export function applyNotebookRules(t, items) {
  const nb = t.config?.rules?.notebook;
  return normalizeNotebookEntries(items, nb?.max ?? t.config?.keepLast ?? 10, nb?.preservePrefix ?? "[R]");
}

/* ---------- scene / ordering ---------- */

/** Count present/off-screen rows — roster only (presence is defined once). */
export function sceneCounts() {
  let named = 0, offScreen = 0;
  const roster = store.rosterTracker();
  debug("sceneCounts", `roster=${roster?.name ?? "none"} rows=${roster?.value?.rows?.length ?? 0}`);
  if (!roster) return { named: 0, offScreen: 0 };
  for (const r of roster.value?.rows ?? []) {
    if (r.name) named++;
    if (r.present === false) offScreen++;
  }
  return { named, offScreen };
}

/** Trackers in updateOrder (unlisted ones keep their natural order). */
export function orderedTrackers() {
  const order = store.state()?.updateOrder ?? [];
  debug("orderedTrackers", `order=${JSON.stringify(order)} trackers=${store.trackers().length}`);
  return [...store.trackers()].sort((a, b) => {
    const ia = order.indexOf(a.name), ib = order.indexOf(b.name);
    if (ia === -1 && ib === -1) return 0;
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
}

/** Slug for a tracker (or name) -> tool name. */
export function toolName(trackerOrName) {
  const name = typeof trackerOrName === "string" ? trackerOrName : trackerOrName?.name ?? "";
  return "chronicle_" + String(name).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

/** Short summary of a tracker's current value, for the tool prompt. */
export function currentSummary(t) {
  const v = t.value;
  debug("currentSummary", `tracker=${t.name} type=${t.type}`);
  if (v == null || v === "") return "";
  if (Array.isArray(v)) return v.join(", ");
  if (v && typeof v === "object" && Array.isArray(v.rows)) return v.rows.map((r) => r.name).join(", ");
  if (v && typeof v === "object" && "current" in v) return `${v.current}/${v.max}`;
  return String(v);
}

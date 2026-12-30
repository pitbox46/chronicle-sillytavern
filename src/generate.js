/**
 * CHRONICLE — src/generate.js
 * -----------------------------------------------------------
 * Tracker generation: a batch tool-calling prompt — one follow-up
 * generation after the main reply asks the model to call every
 * Chronicle tool once (stealth, src/tools.js), plus deterministic
 * rule handling (dice, tableSelect, locked, periodic, tick,
 * bullet aging/cap). The model proposes values; code validates
 * and clamps them.
 */

import { ctx, settingsRoot, withAgentBody } from "./ctx.js";
import { normCol } from "./schema.js";
import * as cx from "./codex.js";
import * as store from "./store.js";
import {
  clampInt, rollDice, applyPeriodic, ageBullets, capList,
  selectTable, eventFromTable, diceOutcome, advanceClock, advanceDate,
} from "./rules.js";

/** Code-only resolution: dice rolls, World Sim Event (tableSelect),
 *  and DnD Outcome — no tools, the model never rolls or decides these.
 *  Runs in updateOrder; a tableSelect tracker picks from its rollFrom
 *  dice tracker rolled here. */
export function resolveCodeOnly(onProgress = () => {}) {
  const order = store.state()?.updateOrder ?? [];
  const ordered = [...store.trackers()].sort((a, b) => {
    const ia = order.indexOf(a.name), ib = order.indexOf(b.name);
    if (ia === -1 && ib === -1) return 0;
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
  const rolls = new Map();
  for (const t of ordered) {
    const r = t.config?.rules ?? {};
    if (r.dice) {
      const sides = r.dice.sides ?? 20;
      const roll = rollDice(sides);
      rolls.set(t.name, roll);
      store.setValue(t.id, clampInt(roll, t.config.min ?? 1, t.config.max ?? sides));
    } else if (r.tableSelect) {
      const roll = rolls.get(r.tableSelect.rollFrom) ?? (Number(
        store.trackers().find((x) => x.name === r.tableSelect.rollFrom)?.value) || 0);
      if (!roll) continue;
      const { named, offScreen } = sceneCounts();
      const table = selectTable(named, offScreen, r.tableSelect.tables);
      store.setValue(t.id, eventFromTable(table, roll));
    } else if (r.diceOutcome) {
      const dc = Number(store.trackers().find((x) => x.name === r.diceOutcome.dcFrom)?.value) || 0;
      if (!dc) continue;
      const sides = r.diceOutcome.sides ?? 20;
      const roll = rollDice(sides);
      const o = diceOutcome(roll, dc, 0, sides);
      store.setValue(t.id, `${o.tier} (delta ${o.delta})`);
    }
  }
}

/** The player's name (persona), so presence discovery can exclude them. */
function playerName() {
  return ctx().name1 || "the player";
}

/* ---------- context snippet ---------- */

/** Last N chat messages as plain text (HTML stripped). */
export function recentSceneText() {
  const n = settingsRoot().gen?.contextMessages ?? 6;
  const chat = ctx().chat ?? [];
  return chat
    .filter((m) => m?.mes && !m.is_system)
    .slice(-n)
    .map((m) => `${m.name}: ${String(m.mes).replace(/<[^>]*>/g, "").trim()}`)
    .join("\n\n");
}

/* ---------- the one true LLM call ---------- */

export const DEFAULT_GEN_PROMPT =
  "You maintain a roleplay state tracker. Answer with ONLY the requested value — " +
  "no explanations, no labels, no quotes, no punctuation around it, nothing else. " +
  "If something is not directly stated, infer the most plausible value from the scene. " +
  "Never answer with unknown, none, or an empty reply.";

export const DEFAULT_EDITOR_PROMPT =
  "You are an editor. Rewrite the message below so it reads naturally: remove " +
  "LLMisms (crutch phrases, overly formal hedging, repetitive constructions) and " +
  "banned words/phrases, replacing them with natural equivalents. Keep the scene, " +
  "dialogue, actions, and meaning exactly — change only wording and style. " +
  "Output ONLY the rewritten message, nothing else.";

function genConfig() {
  const root = settingsRoot();
  root.gen ??= {};
  return {
    systemPrompt: root.gen.systemPrompt || DEFAULT_GEN_PROMPT,
    useInstruct: root.gen.useInstruct ?? false,
    reasoningEffort: root.gen.reasoningEffort || "auto",
  };
}

/** Resolve a tracker's "belongs to" subject into a display label. */
function subjectLabel(t) {
  let s = (t.config?.subject || "").trim();
  if (!s) return t.name;
  s = s.replace(/\{\{user\}\}/gi, ctx().name1 || "the player")
       .replace(/\{\{char\}\}/gi, ctx().name2 || "the character");
  return `${s}'s ${t.name}`;
}

/** One line telling the model whose story this is — prevents
 *  lore-prior guesses (inventing famous characters the card never mentions). */
function castLine() {
  const name2 = ctx().name2;
  return name2 ? `This roleplay's main character: ${name2}.\n` : "";
}

/**
 * Append a tracker's rule prose (config.prompt) and genHint to a
 * hint. Used for numeric/scalar fills only — presence discovery
 * and text columns use format-only hints (see fillRowFields).
 */
function trackerHint(t, base) {
  return [base, t.config?.genHint, t.config?.prompt].filter(Boolean).join(" ");
}

/**
 * Ask the model one tiny question; returns the cleaned reply.
 * IMPORTANT: instructOverride=true bypasses ST's instruct template.
 * Without it, ST wraps the question in the roleplay format with
 * character names, and the model just keeps roleplaying instead
 * of answering. Plain "Question/Answer:" completion works with
 * every instruct-tuned model and never triggers the character.
 */
export async function askValue(question, hint) {
  const scene = recentSceneText();

  const cfg = genConfig();
  const ask = async (extraNudge) => {
    const body =
      `${castLine()}Recent scene:\n${scene}\n\n` +
      `Question: ${question}\n${hint}${extraNudge}\nAnswer:`;
    // Plain mode: instructions inline, no template. Instruct mode:
    // ST's active instruct template wraps the call (for models that
    // only behave inside their chat template).
    const prompt = cfg.useInstruct ? body : `${cfg.systemPrompt}\n\n${body}`;
    const c = ctx();
    console.debug("[Chronicle] ask:\n" + prompt.slice(-600));
    let raw;
    try {
      // No responseLength: the model decides how long to think/answer.
      // Chronicle's agent body (ctx.withAgentBody): own or inherited
      // custom_include_body, defined in the body itself.
      raw = await withAgentBody(() => c.generateRaw({
        prompt,
        systemPrompt: cfg.useInstruct ? cfg.systemPrompt : "",
        instructOverride: !cfg.useInstruct,
        quietToLoud: false,
        responseLength: null,
      }));
    } catch (err) {
      // Older positional signature: (prompt, api, instructOverride, quietToLoud, systemPrompt, responseLength)
      raw = await withAgentBody(() => c.generateRaw(prompt, null, !cfg.useInstruct, false,
        cfg.useInstruct ? cfg.systemPrompt : "", null));
    }
    const cleaned = clean(String(raw ?? ""));
    console.debug(`[Chronicle] raw: ${JSON.stringify(String(raw ?? "").slice(0, 200))} -> cleaned: ${JSON.stringify(cleaned)}`);
    return cleaned;
  };

  let v = await ask("");
  // Some models EOS instantly on an open question — one nudged retry.
  if (!v) v = await ask(" You must give your best answer based on the scene; never reply with unknown or nothing.");
  return v;
}


/** Deterministic post-rules for a table value (tick + periodic). */
export function applyTablePostRules(t, value, columns) {
  for (const row of value.rows) {
    const ticked = tickRow(t, row);
    if (ticked !== row) {
      row.fields ??= {};
      if (ticked.step !== undefined) row.fields.Step = ticked.step;
    }
    if (t.config?.rules?.periodic?.length) {
      const fields = row.fields ?? {};
      const periodicRow = applyPeriodicRules(t, { ...fields }, columns);
      if (periodicRow !== fields) row.fields = periodicRow;
    }
  }
  return value;
}

/**
 * Phrase the "current value" part of a question. When the value
 * is empty or junk we DON'T show a placeholder — models echo
 * "(unknown)" back instead of thinking. We just ask directly.
 */
function currentLine(label, value) {
  const sv = String(value ?? "").trim();
  const isJunk = sv === "" || /^[\W_]+$/.test(sv) || /^\(?(unknown|empty|none|n\/a)\)?$/i.test(sv);
  return isJunk
    ? `Based on the recent scene, what is "${label}"?`
    : `Current "${label}": ${sv}\nWhat is "${label}" now?`;
}

/**
 * Clean a raw model reply into a value.
 * Strategy: strip reasoning blocks, split into lines, strip a
 * leading "Label:" from each line, then return the first line(s)
 * that aren't placeholders, echoes, or junk. Multi-line survives
 * for notes; short fields take the first line via firstLine().
 */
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
function cleanEdited(text) {
  let v = text.trim();
  v = v.replace(/<think>[\s\S]*?<\/think>/gi, "");
  v = v.replace(/<thinking>[\s\S]*?<\/thinking>/gi, "");
  v = v.replace(/<\|channel\|>[\s\S]*?<\|message\|>/gi, "");
  v = v.replace(/<\|[^|>]{1,30}\|>/g, "");
  v = v.replace(/<\/?[a-z][\w-]{0,24}>/gi, "");
  v = v.replace(/^```[\s\S]*?\n|```$/g, "");
  return v.trim();
}

function clean(text) {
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

const firstNumber = (v, fallback) => {
  const m = String(v).match(/-?\d+(\.\d+)?/);
  return m ? parseFloat(m[0]) : fallback;
};
const firstLine = (v) => v.split("\n")[0].trim();

/* ---------- generic rule helpers ---------- */

/** Bounds for a column: column min/max, falling back to rules.fields. */
function colBounds(t, col) {
  const r = t.config?.rules?.fields?.[col.name] ?? {};
  return {
    min: col.min ?? r.min ?? (col.kind === "percent" ? 0 : -Infinity),
    max: col.max ?? r.max ?? (col.kind === "percent" ? 100 : Infinity),
  };
}

/** Clamp a numeric answer to a column's bounds. */
export function clampColumn(col, value, fallback) {
  const b = colBoundsFromCol(col);
  return clampInt(value, b.min, b.max);
}
function colBoundsFromCol(col) {
  return {
    min: col.min ?? (col.kind === "percent" ? 0 : -Infinity),
    max: col.max ?? (col.kind === "percent" ? 100 : Infinity),
  };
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
function applyPeriodicRules(t, row, columns) {
  const ct = store.getTurn();
  let r = row;
  for (const rule of t.config?.rules?.periodic ?? []) {
    r = applyPeriodic(r, rule, ct, fieldBoundsMap(t, columns));
  }
  return r;
}

/** Tick a table row's Step when the tracker declares a tick rule. */
function tickRow(t, row) {
  const tick = t.config?.rules?.tick;
  if (!tick) return row;
  if (tick.offScreenOnly && row.present !== false) return row;
  return { ...row, step: (Number(row.fields?.Step) || 0) + (tick.by ?? 1) };
}

/** Parse a bullet string "[desc] (w1-3, a0/10) ..." into {text, weight, age, locked}. */
function parseBullet(s) {
  const m = String(s).match(/^\s*(.+?)\s*\(w(\d)\s*,\s*a(\d+)\/?\d*\)/);
  if (!m) return { text: String(s).trim(), weight: 1, age: 0, locked: /locked/i.test(s) };
  return { text: m[1].trim(), weight: Number(m[2]) || 1, age: Number(m[3]) || 0, locked: /locked/i.test(s) };
}

function serializeBullet(b) {
  const suffix = b.locked ? " [LOCKED]" : "";
  return `${b.text} (w${b.weight}, a${b.age}/10)${suffix}`;
}

/** Age + cap a bullet list (active/locked split by rules.cap). */
export function ageAndCapBullets(t, items) {
  const rules = t.config?.rules ?? {};
  const bullets = items.map(parseBullet);
  const aged = ageBullets(bullets, rules.aging ?? { by: 1, deleteAt: 10, lockedFrozen: true });
  const cap = rules.cap;
  if (!cap) return aged.map(serializeBullet);
  const active = aged.filter((b) => !b.locked);
  const locked = aged.filter((b) => b.locked);
  return [...capList(active, cap.maxActive ?? 6).map(serializeBullet),
          ...capList(locked, cap.maxLocked ?? 4).map(serializeBullet)];
}

/** Prune a list to max entries, preserving items with the given prefix. */
export function prunePreserving(items, max, prefix) {
  if (items.length <= max) return items;
  const kept = items.filter((i) => String(i).startsWith(prefix));
  const rest = items.filter((i) => !String(i).startsWith(prefix));
  const overflow = items.length - max;
  return [...kept, ...rest.slice(overflow)];
}

/** Count present/off-screen rows — roster only (presence is defined once). */
export function sceneCounts() {
  let named = 0, offScreen = 0;
  const roster = store.rosterTracker();
  if (!roster) return { named: 0, offScreen: 0 };
  for (const r of roster.value?.rows ?? []) {
    if (r.name) named++;
    if (r.present === false) offScreen++;
  }
  return { named, offScreen };
}

/* ---------- per-type update logic ---------- */

/**
 * Update one tracker from the scene. Sequential micro-calls;
 * onProgress(label) fires before each call so the UI can show it.
 * Returns true if anything was updated.
 */
export async function updateTracker(t, onProgress = () => {}, autoOnly = false) {
  const name = subjectLabel(t);

  switch (t.type) {
    case "text": {
      // Clock/date: initial value once, then only elapsed minutes / days.
      if (t.config?.rules?.clock) {
        onProgress(name);
        if (!String(t.value ?? "").trim()) {
          const v = await askValue(
            `Set the initial ${name} for this story.`,
            trackerHint(t, `Reply with ONLY the initial ${name} in 12-hour clock format (e.g. 04:20 PM), no explanation.`));
          if (v) store.setValue(t.id, firstLine(v));
          return !!v;
        }
        const v = await askValue(
          `Current ${name}: ${t.value}\nHow much time has passed since ${t.value} in the recent scene?`,
          trackerHint(t, `Reply with a single number only — minutes elapsed (0 or more), no explanation.`));
        if (Number.isFinite(Number(v))) store.setValue(t.id, advanceClock(t.value, Math.max(0, Number(v))));
        return Number.isFinite(Number(v));
      }
      if (t.config?.rules?.date) {
        onProgress(name);
        if (!String(t.value ?? "").trim()) {
          const v = await askValue(
            `Set the initial ${name} for this story.`,
            trackerHint(t, `Reply with ONLY the initial ${name} in ISO YYYY-MM-DD format (e.g. 2026-01-01), no explanation.`));
          if (v) store.setValue(t.id, firstLine(v));
          return !!v;
        }
        const v = await askValue(
          `Current ${name}: ${t.value}\nHow many days have passed since ${t.value} in the recent scene?`,
          trackerHint(t, `Reply with a single number only — days elapsed (0 or more), no explanation.`));
        if (Number.isFinite(Number(v))) store.setValue(t.id, advanceDate(t.value, Math.max(0, Number(v))));
        return Number.isFinite(Number(v));
      }
      // diceOutcome (e.g. DnD Outcome): code rolls against the locked DC.
      if (t.config?.rules?.diceOutcome) {
        const dc = Number(store.trackers().find((x) => x.name === t.config.rules.diceOutcome.dcFrom)?.value) || 0;
        if (!dc) return false;
        const sides = t.config.rules.diceOutcome.sides ?? 20;
        const roll = rollDice(sides);
        const o = diceOutcome(roll, dc, 0, sides);
        store.setValue(t.id, `${o.tier} (delta ${o.delta})`);
        return true;
      }
      // tableSelect: code picks the event from the roll + off-screen count.
      if (t.config?.rules?.tableSelect) {
        onProgress(name);
        const rollTracker = store.trackers().find((x) => x.name === t.config.rules.tableSelect.rollFrom);
        const roll = Number(rollTracker?.value) || 0;
        const { named, offScreen } = sceneCounts();
        const table = selectTable(named, offScreen, t.config.rules.tableSelect.tables);
        const event = eventFromTable(table, roll);
        store.setValue(t.id, event);
        return true;
      }
      onProgress(name);
      const v = await askValue(
        currentLine(name, t.value),
        trackerHint(t,`Reply with ONLY the current value of "${name}", no explanation.`));
      if (v) store.setValue(t.id, firstLine(v));
      return !!v;
    }
    case "note": {
      onProgress(name);
      const v = await askValue(
        currentLine(name, t.value),
        trackerHint(t,`Reply with 1-3 short sentences only — the current state of "${name}", no preamble.`));
      if (v) store.setValue(t.id, v);
      return !!v;
    }
    case "number": {
      onProgress(name);
      // Dice trackers roll in code — the LLM never rolls.
      if (t.config?.rules?.dice) {
        const sides = t.config.rules.dice.sides ?? 20;
        const roll = rollDice(sides);
        store.setValue(t.id, clampInt(roll, t.config.min ?? 1, t.config.max ?? sides));
        return true;
      }
      // Locked trackers (e.g. DC) keep their value until the task ends.
      if (t.config?.rules?.locked && t.value != null && t.value !== "") return false;
      if (t.config?.rules?.delta) {
        const v = await askValue(
          `Current "${name}": ${t.value}${t.config.unit ? " " + t.config.unit : ""}\nHow much has "${name}" changed in the recent scene?`,
          trackerHint(t, `Reply with a single signed integer only — the change (${t.config.rules.delta.forwardOnly ? "0 or more" : "positive or negative"}). 0 if unchanged.`));
        if (!Number.isFinite(Number(v))) return false;
        const d = t.config.rules.delta.forwardOnly ? Math.max(0, Number(v)) : Number(v);
        store.setValue(t.id, clampInt((Number(t.value) || 0) + d, t.config.min ?? -Infinity, t.config.max ?? Infinity));
        return true;
      }
      const v = await askValue(
        `Current "${name}": ${t.value}${t.config.unit ? " " + t.config.unit : ""}\nWhat is "${name}" now?`,
        trackerHint(t,`Reply with a single number only — the current value of "${name}". Repeat the current value if nothing changed.`));
      const min = t.config.min ?? -Infinity;
      const max = t.config.max ?? Infinity;
      store.setValue(t.id, clampInt(firstNumber(v, t.value), min, max));
      return true;
    }
    case "percent": {
      onProgress(name);
      if (t.config?.rules?.delta) {
        const v = await askValue(
          `Current "${name}": ${t.value}%\nHow much has "${name}" changed in the recent scene?`,
          trackerHint(t, `Reply with a single signed integer only — the change (${t.config.rules.delta.forwardOnly ? "0 or more" : "positive or negative"}). 0 if unchanged.`));
        if (!Number.isFinite(Number(v))) return false;
        const d = t.config.rules.delta.forwardOnly ? Math.max(0, Number(v)) : Number(v);
        store.setValue(t.id, clampInt((Number(t.value) || 0) + d, t.config.min ?? 0, t.config.max ?? 100));
        return true;
      }
      const v = await askValue(
        `Current "${name}": ${t.value}%\nWhat is "${name}" now?`,
        trackerHint(t,`Reply with a single number between 0 and 100 only — the current percentage for "${name}". Repeat the current value if nothing changed.`));
      store.setValue(t.id, clampInt(firstNumber(v, t.value), t.config.min ?? 0, t.config.max ?? 100));
      return true;
    }
    case "progress": {
      onProgress(name);
      const cur = t.value ?? { current: 0, max: 100 };
      if (t.config?.rules?.delta) {
        const v = await askValue(
          `Current "${name}": ${cur.current} out of ${cur.max}\nHow much has "${name}" changed in the recent scene?`,
          trackerHint(t, `Reply with a single signed integer only — the change (${t.config.rules.delta.forwardOnly ? "0 or more" : "positive or negative"}). 0 if unchanged.`));
        if (!Number.isFinite(Number(v))) return false;
        const d = t.config.rules.delta.forwardOnly ? Math.max(0, Number(v)) : Number(v);
        store.setValue(t.id, { ...cur, current: clampInt((cur.current || 0) + d, 0, cur.max || 100) });
        return true;
      }
      const v = await askValue(
        `Current "${name}": ${cur.current} out of ${cur.max}\nWhat is the current amount of "${name}" now (not the maximum)?`,
        trackerHint(t,`Reply with a single number only — the current amount of "${name}" (not the maximum). Repeat the current value if nothing changed.`));
      store.setValue(t.id, { ...cur, current: clampInt(firstNumber(v, cur.current), 0, cur.max || 100) });
      return true;
    }
    case "list": {
      onProgress(name);
      // Aging/cap lists (e.g. Chekhov bullets): code ages and caps,
      // the LLM only adds a new entry.
      if (t.config?.rules?.aging) {
        const aged = ageAndCapBullets(t, t.value ?? []);
        store.setValue(t.id, aged);
        const v = await askValue(
          `Current "${name}": ${aged.join(" | ") || "(empty)"}\nAdd ONE new bullet if a strong, consequential hook was set up in the recent scene, otherwise reply none.`,
          trackerHint(t,"Reply with one bullet in the format [desc] (w1-3, a0/10) only, or the word none."));
        if (v && !/^none$/i.test(v.trim())) {
          const updated = [...aged, firstLine(v).trim()];
          store.setValue(t.id, ageAndCapBullets(t, updated));
        }
        return true;
      }
      const items = (t.value ?? []).join(", ") || "(empty)";
      const v = await askValue(
        `Current "${name}": ${items}\nWhat is the updated "${name}" after the recent scene?`,
        trackerHint(t,`Reply with a comma-separated list only — the current items of "${name}". Keep unchanged items, remove lost ones, add new ones.`));
      if (v) {
        let updated = firstLine(v).split(",").map((s) => s.trim()).filter(Boolean);
        const nb = t.config?.rules?.notebook;
        if (nb) updated = prunePreserving(updated, nb.max ?? t.config.keepLast ?? 10, nb.preservePrefix ?? "[R]");
        store.setValue(t.id, updated);
      }
      return !!v;
    }
    case "stats": {
      const stats = structuredClone(t.value ?? []);
      for (const s of stats) {
        onProgress(`${name} · ${s.name}`);
        const label = s.max !== undefined && s.max !== "" ? `${s.value}/${s.max}` : s.value;
        const v = await askValue(
          `Current "${s.name}" (${name}): ${label}\nWhat is "${s.name}" now?`,
          trackerHint(t,`Reply with a single number only — the current value of "${s.name}". Repeat the current value if nothing changed.`));
        s.value = firstNumber(v, s.value);
      }
      store.setValue(t.id, stats);
      return true;
    }
    case "table": {
      const value = structuredClone(t.value ?? { rows: [] });
      const columns = (t.config.columns ?? []).map(normCol);

      // Step 1 — presence discovery: who is actually in the scene?
      // Only the roster discovers presence; other tables derive it
      // by character name from the roster (defined once).
      const roster = store.rosterTracker();
      if (roster && roster.id !== t.id) {
        const map = store.presentByName();
        for (const row of value.rows) {
          row.present = map?.has(String(row.name).toLowerCase())
            ? map.get(String(row.name).toLowerCase()) : row.present !== false;
        }
      } else {
      onProgress(`${name} · who is present?`);
      const known = value.rows.map((r) => r.name).join(", ") || "(none yet)";
      // Presence discovery is generic — it must not carry the tracker's
      // rule prose (e.g. Lust tiers) or column hints.
      const namesRaw = await askValue(
        `Known characters so far: ${known}\nList every character physically present in the current scene — on-screen and visible in the recent scene, not off-screen or merely mentioned. Include new characters not yet known. Do not include ${playerName()}.`,
        "Reply with comma-separated character names only, or the word none if no one is present.");
      const names = firstLine(namesRaw).split(",")
        .map((n) => n.trim().replace(/^(and|&)\s+/i, ""))
        .filter((n) => n && n.length < 40 && n.toLowerCase() !== playerName().toLowerCase() && !/^none$/i.test(n));

      if (names.length) {
        // Merge: never delete a row — mark missing ones absent, add new ones.
        for (const row of value.rows) {
          row.present = names.some((n) => n.toLowerCase() === row.name.toLowerCase());
        }
        for (const n of names) {
          if (!value.rows.some((r) => r.name.toLowerCase() === n.toLowerCase())) {
            value.rows.push({ name: n, present: true, fields: {} });
          }
          // Link to the Codex: everyone present has, by definition, been met.
          try { cx.ensurePerson(n, true); } catch (e) { console.error("[Chronicle] codex link:", e); }
        }
      }
      }

      for (const row of value.rows) {
        if (row.present === false) continue;
        if (autoOnly && row.autoUpdate === false) continue; // per-character 🔁 off
        await fillRowFields(t, row, columns, onProgress);
      }
      // Deterministic rules: periodic checks (ct-based) and off-screen ticks.
      applyTablePostRules(t, value, columns);
      store.setValue(t.id, value);
      return true;
    }
    default:
      return false;
  }
}

/** Fill one character row's fields (used by table update and per-row \u21bb). */
async function fillRowFields(t, row, columns, onProgress) {
  // Shared table columns + this character's private extra fields.
  const allCols = [...columns, ...((row.extraCols ?? []).map(normCol))];
  for (const col of allCols) {
    if (row.fields?.[col.name] === null) continue; // switched off for this character
    // onlyVia columns (e.g. Bond) never change directly — code converts
    // the via field (Sparks/Grudge) via periodic rules. Asking the LLM
    // for them contradicts the rule prose.
    if (col.onlyVia) continue;
    onProgress(`${row.name} \u00b7 ${col.name}`);
    if (col.kind === "int" || col.kind === "percent") {
      // Numeric columns only: the tracker's rule prose (Lust tiers,
      // Sparks/Grudge caps) belongs here.
      const cur = Number(row.fields?.[col.name]) || 0;
      const shown = cur > 0 ? `+${cur}` : String(cur);
      const bounds = col.min != null && col.max != null ? ` Value is between ${col.min} and ${col.max}.` : "";
      const v = await askValue(
        `Character: ${row.name}\nCurrent "${row.name}'s ${col.name}": ${shown}\nWhat is it now?`,
        trackerHint(t,`Reply with a single signed integer only (e.g. +15, -8, 0).${bounds} ` +
        "Change it only if a meaningful interaction happened in the recent scene; " +
        "otherwise repeat the current value exactly."));
      const m2 = String(v).match(/[+-]?\d+/);
      if (m2) {
        row.fields ??= {};
        row.fields[col.name] = clampColumn(col, parseInt(m2[0], 10), cur);
      }
    } else {
      // Text columns get a format-only hint — no rule prose (e.g. Lust
      // tiers) belongs in a Signal/Appearance/Thoughts question.
      const Ht = (base) => t.config?.genHint ? `${base} ${t.config.genHint}` : base;
      const v = await askValue(
        `Character: ${row.name}\n` + currentLine(`${row.name}'s ${col.name}`, row.fields?.[col.name]),
        col.name.toLowerCase() === "thoughts"
          ? Ht(`Reply with ONE short sentence (max 15 words) of ${row.name}'s current internal thought. Nothing longer.`)
          : Ht(`Reply with a few words only — just the current value of "${col.name}", no explanation.`));
      if (v) { row.fields ??= {}; row.fields[col.name] = firstLine(v); }
    }
  }
}

/** Update ONE character row of a table tracker (the per-row \u21bb). */
export async function updateTableRow(t, rowName, onProgress = () => {}) {
  const value = structuredClone(t.value ?? { rows: [] });
  const columns = (t.config.columns ?? []).map(normCol);
  const row = value.rows.find((r) => r.name === rowName);
  if (!row) return;
  await fillRowFields(t, row, columns, onProgress);
  store.setValue(t.id, value);
}

/* =====================================================
   CODEX GENERATION — discovery & per-entry updates.
   Same law as trackers: the model speaks names and short
   descriptions only; the app owns all structure.
   ===================================================== */

/** Split a comma list answer into clean names. */
function nameList(raw, excludeUser = true) {
  const user = playerName().toLowerCase();
  return firstLine(raw).split(",")
    .map((n) => n.trim().replace(/^(and|&)\s+/i, ""))
    .filter((n) => n && n.length < 40)
    .filter((n) => !excludeUser || n.toLowerCase() !== user);
}

/** World discovery: find places mentioned in the scene, add as "known". */
export async function discoverLocations(onProgress = () => {}) {
  onProgress("World \u00b7 looking for places");
  const known = cx.locations().map((l) => l.name).join(", ") || "(none yet)";
  const raw = await askValue(
    `Known places so far: ${known}\nWhich specific places are mentioned or visible in the recent scene that are NOT in that list? Named places or clear landmarks only (a village, a log house, a road\u2026).`,
    "Reply with a short comma-separated list of place names only, or the word none.");
  let added = 0;
  for (const n of nameList(raw, false)) {
    if (n.toLowerCase() === "none") continue;
    if (cx.ensureLocation(n, "known")) added++;
  }
  return added;
}

/** People discovery: find people mentioned in the scene, add unmet. */
export async function discoverPeople(onProgress = () => {}) {
  onProgress("People \u00b7 looking for people");
  const known = cx.people().map((p) => p.name).join(", ") || "(none yet)";
  const raw = await askValue(
    `Known people so far: ${known}\nWhich characters are mentioned or appear in the recent scene that are NOT in that list? Do not include ${playerName()}.`,
    "Reply with a short comma-separated list of character names only, or the word none.");
  let added = 0;
  for (const n of nameList(raw)) {
    if (n.toLowerCase() === "none") continue;
    if (cx.ensurePerson(n, false)) added++;
  }
  return added;
}

/** Update one location's description from the scene. */
export async function updateLocationDesc(loc, onProgress = () => {}) {
  onProgress(`${loc.name} \u00b7 description`);
  const v = await askValue(
    `Place: ${cx.locationPath(loc.id)}\nCurrent description: ${loc.desc || "(none)"}\nDescribe this place based on everything the scene shows.`,
    "Reply with 1-2 short sentences only — describe only what is shown in the scene, no speculation.");
  if (v) cx.updateLocation(loc.id, { desc: v });
  return !!v;
}

/** Update one person's description from the scene. */
export async function updatePersonDesc(p, onProgress = () => {}) {
  onProgress(`${p.name} \u00b7 description`);
  const v = await askValue(
    `Character: ${p.name}\nCurrent description: ${p.desc || "(none)"}\nDescribe them (appearance, role, manner) based on the scene.`,
    "Reply with 1-2 short sentences only — describe only what is shown in the scene, no speculation.");
  if (v) cx.updatePerson(p.id, { desc: v });
  return !!v;
}

/** Update one custom-section entry's note from the scene. */
export async function updateEntryDesc(entry, onProgress = () => {}) {
  onProgress(`${entry.name} \u00b7 update`);
  const v = await askValue(
    `Item: ${cx.entryPath(entry.id)}\nCurrent note: ${entry.desc || "(none)"}\nWrite the updated note for it based on the recent scene.`,
    "Reply with 1-2 short sentences only — update only what the recent scene shows, no speculation.");
  if (v) cx.updateEntry(entry.id, { desc: v });
  return !!v;
}

/** Update every 👁 entry of one custom section. */
export async function updateSectionEntries(sectionId, onProgress = () => {}) {
  for (const e of cx.entryTree(sectionId)) {
    if (e.sendToAI === false) continue;
    await updateEntryDesc(e, onProgress);
  }
}

/** The auto pass for the Codex (each part opt-in, off by default). */
export async function updateCodexAuto(onProgress = () => {}) {
  const c = cx.codex();
  if (!c) return;
  try {
    if (c.worldAuto) await discoverLocations(onProgress);
    if (c.peopleAuto) await discoverPeople(onProgress);
    for (const s of cx.sections()) {
      if (s.autoUpdate) await updateSectionEntries(s.id, onProgress);
    }
  } catch (err) {
    console.error("[Chronicle] codex auto:", err);
  }
}

/** Slug for a tracker name -> tool name (same as src/tools.js). */
const toolSlug = (name) =>
  "chronicle_" + String(name).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

/** Short summary of a tracker's current value, for the tool prompt. */
function currentSummary(t) {
  const v = t.value;
  if (v == null || v === "") return "";
  if (Array.isArray(v)) return v.join(", ");
  if (v && typeof v === "object" && Array.isArray(v.rows)) return v.rows.map((r) => r.name).join(", ");
  if (v && typeof v === "object" && "current" in v) return `${v.current}/${v.max}`;
  return String(v);
}

/**
 * The batch tool-calling prompt: one follow-up generation after the
 * main reply, asking the model to call every Chronicle tool once.
 * Replaces the old askBatch JSON pass — the model makes real tool
 * calls (stealth), and applyToolCall validates/clamps them in code.
 * autoOnly: skip trackers with autoUpdate off. skipIds: already
 * invoked this turn (partial-fill).
 */
/**
 * Editor agent: rewrite the last assistant message to remove LLMisms and
 * banned words, using its own custom_include_body (gen.editor*) when
 * enabled. Runs after the reply, before the tool batch. generateRaw
 * never adds a chat message; the edited text replaces the last message
 * in place.
 */
export async function editMessage(onProgress = () => {}) {
  const gen = settingsRoot().gen ?? {};
  if (!gen.editorEnabled) return;
  const chat = ctx().chat ?? [];
  const last = chat[chat.length - 1];
  if (!last || last.is_user || last.is_system || !String(last.mes ?? "").trim()) return;
  onProgress("editor · cleaning reply");
  const prompt = `${gen.editorPrompt || DEFAULT_EDITOR_PROMPT}\n\n---\n${last.mes}`;
  let raw;
  try {
    raw = await withAgentBody(() => ctx().generateRaw({
      prompt,
      systemPrompt: "",
      instructOverride: false,
      quietToLoud: false,
      responseLength: null,
    }), { useOwnBody: gen.editorUseOwnBody, bodyText: gen.editorCustomIncludeBody });
  } catch (err) {
    console.error("[Chronicle] editor failed:", err);
    return;
  }
  const edited = cleanEdited(String(raw ?? ""));
  if (!edited || edited === last.mes) return;
  last.mes = edited;
  ctx().updateMessageBlock?.(chat.length - 1, last);
  await ctx().saveChat?.();
}

export async function runToolBatch(onProgress = () => {}, autoOnly = false, skipIds = null) {
  const order = store.state()?.updateOrder ?? [];
  const ordered = [...store.trackers()].sort((a, b) => {
    const ia = order.indexOf(a.name), ib = order.indexOf(b.name);
    if (ia === -1 && ib === -1) return 0;
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
  const todo = ordered.filter((t) => {
    const r = t.config?.rules ?? {};
    return t.aiCanUpdate && !(autoOnly && t.autoUpdate === false) && !skipIds?.has(t.id)
      && !(r.dice || r.tableSelect || r.diceOutcome); // code-only: no tool
  });
  if (!todo.length) { resolveCodeOnly(onProgress); return; }
  const lines = todo.map((t, i) => {
    const cur = currentSummary(t);
    const hint = t.config?.genHint ? ` ${t.config.genHint}` : "";
    const r = t.config?.rules ?? {};
    const inc = r.delta || r.clock || r.date ? " (incremental: report the change only)" : "";
    return `${i + 1}. ${toolSlug(t.name)} (${t.name})${cur ? ` — current: ${cur}` : ""}${hint}${inc}`;
  }).join("\n");
  // Context is limited to the last exchange plus current state.
  // The prompt is framed as a System task (quietToLoud: false) so
  // Generate does not append a character continuation header.
  const lastChat = ctx().chat ?? [];
  const lastUser = [...lastChat].reverse().find((m) => m?.is_user && String(m.mes ?? "").trim());
  const lastAssistant = [...lastChat].reverse().find((m) => !m?.is_user && !m?.is_system && String(m.mes ?? "").trim());
  const prompt =
    `<<END OF THE STORY — DO NOT CONTINUE IT>>\n\n` +
    `[Chronicle state update — a separate task, not a reply]\n\n` +
    `Last user message:\n${lastUser?.mes ?? "(none)"}\n\n` +
    `Last assistant message:\n${lastAssistant?.mes ?? "(none)"}\n\n` +
    `Current state:\n${lines}\n\n` +
    `Use only these three inputs (last user message, last assistant message, current state). ` +
    `Do not use earlier messages, and do not invent events, actions, or dialogue. ` +
    `Do not write prose, and do not output any XML tags or internal-state blocks. ` +
    `Call every tool below exactly once, in this order, with typed parameters ` +
    `(integers within their declared ranges). Incremental tools report only the change; ` +
    `code applies it to the current value. Emit all tool calls in one response, in ` +
    `that order — no reasoning, prose, or text between calls.\n\n` +
    `If a tool is not present in the available tools list, skip it — do not guess or invent it. ` +
    `Code-only trackers (dice rolls, World Sim Event, DnD Outcome) are resolved by code after the batch — do not call them. ` +
    `Call all of the listed tools — a skipped tool leaves its tracker stale.`;
  onProgress(`tool batch · ${todo.length} tools`);
  console.debug("[Chronicle] tool batch:\n" + prompt);
  // The batch must stay "normal" so ST runs its tool calls; the
  // generated message is then removed so the agent never shows up
  // in the main chat (quiet would skip tool execution).
  const beforeLen = (ctx().chat ?? []).length;
  try {
    // Agent call: own or inherited custom_include_body (thinking_budget_tokens
    // is defined in the body itself, not injected here).
    await withAgentBody(() => ctx().generate("normal", { quiet_prompt: prompt, quietToLoud: false, quietName: "System", depth: 1 }));
  } catch (err) {
    console.error("[Chronicle] tool batch failed:", err);
  }
  const chat = ctx().chat ?? [];
  if (chat.length > beforeLen && chat[chat.length - 1]?.is_user === false) {
    await ctx().deleteLastMessage?.();
    await ctx().saveChat?.();
  }
  // Code-only trackers (dice, World Sim Event, DnD Outcome) resolve in code.
  resolveCodeOnly(onProgress);
  // Codex joins the auto pass only through its own opt-in flags.
  if (autoOnly) await updateCodexAuto(onProgress);
}

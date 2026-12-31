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

import { ctx, settingsRoot, withAgentBody, subscribeOnce } from "./ctx.js";
import { normCol, isTemperature } from "./schema.js";
import {
  clean, cleanEdited, firstNumber, firstLine, currentLine, clampColumn,
  applyTablePostRules, ageAndCapBullets, dedupAndCapBullets, addBullet, removeBullet, applyNotebookRules, isChekhov, evaluateChekhov, sceneCounts,
  orderedTrackers, toolName, currentSummary,
} from "./helpers.js";
import * as cx from "./codex.js";
import * as store from "./store.js";
import { clampInt, rollDice, selectTable, eventFromTable, advanceClock, advanceDate,
  isClock, isDate,
} from "./rules.js";
import { debug, error, chatPreview } from "./log.js";

/** Code-only resolution: dice rolls and World Sim Event (tableSelect)
 *  — no tools, the model never rolls or decides these. Runs in
 *  updateOrder; a tableSelect tracker rolls a hidden die here. */
export function resolveCodeOnly(onProgress = () => {}) {
  debug("resolveCodeOnly", `ordered=${orderedTrackers().map((t) => t.name).join(",")}`);
  const ordered = orderedTrackers();
  const rolls = new Map();
  for (const t of ordered) {
    const r = t.config?.rules ?? {};
    if (r.dice) {
      const sides = r.dice.sides ?? 20;
      const roll = rollDice(sides);
      rolls.set(t.name, roll);
      store.setValue(t.id, clampInt(roll, t.config.min ?? 1, t.config.max ?? sides));
    } else if (r.tableSelect) {
      // Hidden roll: no rollFrom tracker — Chronicle rolls here.
      const roll = rolls.get(r.tableSelect.rollFrom)
        ?? rollDice(r.tableSelect.sides ?? 20);
      const { named, offScreen } = sceneCounts();
      const table = selectTable(named, offScreen, r.tableSelect.tables);
      store.setValue(t.id, eventFromTable(table, roll));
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
  debug("recentSceneText", `n=${n} chat=${chatPreview(chat)}`);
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
  debug("askValue:ask", `useInstruct=${cfg.useInstruct} prompt tail:\n${prompt.slice(-600)}`);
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
      debug("askValue:ask", `generateRaw object form failed (${err}) — falling back to positional form`);
      raw = await withAgentBody(() => c.generateRaw(prompt, null, !cfg.useInstruct, false,
        cfg.useInstruct ? cfg.systemPrompt : "", null));
    }
    const cleaned = clean(String(raw ?? ""));
    debug("askValue:ask", `raw=${JSON.stringify(String(raw ?? "").slice(0, 200))} -> cleaned=${JSON.stringify(cleaned)}`);
    return cleaned;
  };

  let v = await ask("");
  debug("askValue", `question=${JSON.stringify(question)} first attempt=${JSON.stringify(v)}`);
  // Some models EOS instantly on an open question — one nudged retry.
  if (!v) { debug("askValue", "empty first answer — retrying with nudge"); v = await ask(" You must give your best answer based on the scene; never reply with unknown or nothing."); }
  debug("askValue", `final=${JSON.stringify(v)}`);
  return v;
}






/* ---------- per-type update logic ---------- */

/**
 * Update one tracker from the scene. Sequential micro-calls;
 * onProgress(label) fires before each call so the UI can show it.
 * Returns true if anything was updated.
 */
export async function updateTracker(t, onProgress = () => {}, autoOnly = false) {
  const name = subjectLabel(t);
  debug("updateTracker", `tracker=${t.name} type=${t.type} autoOnly=${autoOnly} value=${JSON.stringify(t.value)}`);
  switch (t.type) {
    case "text": {
      // Clock/date: initial value once, then only elapsed minutes / days.
      if (isClock(t)) {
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
      if (isDate(t)) {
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
      // tableSelect: hidden roll + off-screen count picks the event.
      if (t.config?.rules?.tableSelect) {
        onProgress(name);
        const rollTracker = store.trackers().find((x) => x.name === t.config.rules.tableSelect.rollFrom);
        const roll = Number(rollTracker?.value) || rollDice(t.config.rules.tableSelect.sides ?? 20);
        const { named, offScreen } = sceneCounts();
        const table = selectTable(named, offScreen, t.config.rules.tableSelect.tables);
        const event = eventFromTable(table, roll);
        store.setValue(t.id, event);
        return true;
      }
      if (isTemperature(t)) {
        onProgress(name);
        const v = await askValue(
          currentLine(name, t.value),
          trackerHint(t, `Reply with a single number only — temperature in °F, no unit symbol (e.g. 72).`));
        const n = Number(firstNumber(v, NaN));
        if (Number.isFinite(n)) store.setValue(t.id, String(n));
        return Number.isFinite(n);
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
      const v = await askValue(
        `Current "${name}": ${t.value}${t.config.unit ? " " + t.config.unit : ""}\nHow much has "${name}" changed in the recent scene?`,
        trackerHint(t, `Reply with a single signed integer only — the change (${t.config.rules?.delta?.forwardOnly ? "0 or more" : "positive or negative"}). 0 if unchanged.`));
      if (!Number.isFinite(Number(v))) return false;
      const d = t.config.rules?.delta?.forwardOnly ? Math.max(0, Number(v)) : Number(v);
      store.setValue(t.id, clampInt((Number(t.value) || 0) + d, t.config.min ?? -Infinity, t.config.max ?? Infinity));
      return true;
    }
    case "percent": {
      onProgress(name);
      const v = await askValue(
        `Current "${name}": ${t.value}%\nHow much has "${name}" changed in the recent scene?`,
        trackerHint(t, `Reply with a single signed integer only — the change (${t.config.rules?.delta?.forwardOnly ? "0 or more" : "positive or negative"}). 0 if unchanged.`));
      if (!Number.isFinite(Number(v))) return false;
      const d = t.config.rules?.delta?.forwardOnly ? Math.max(0, Number(v)) : Number(v);
      store.setValue(t.id, clampInt((Number(t.value) || 0) + d, t.config.min ?? 0, t.config.max ?? 100));
      return true;
    }
    case "progress": {
      onProgress(name);
      const cur = t.value ?? { current: 0, max: 100 };
      const v = await askValue(
        `Current "${name}": ${cur.current} out of ${cur.max}\nHow much has "${name}" changed in the recent scene?`,
        trackerHint(t, `Reply with a single signed integer only — the change (${t.config.rules?.delta?.forwardOnly ? "0 or more" : "positive or negative"}). 0 if unchanged.`));
      if (!Number.isFinite(Number(v))) return false;
      const d = t.config.rules?.delta?.forwardOnly ? Math.max(0, Number(v)) : Number(v);
      store.setValue(t.id, { ...cur, current: clampInt((cur.current || 0) + d, 0, cur.max || 100) });
      return true;
    }
    case "list": {
      onProgress(name);
      // Aging/cap lists (e.g. Chekhov bullets): code ages and caps,
      // the LLM only adds a new entry.
      if (t.config?.rules?.aging) {
        // Code ages once; the LLM only supplies ONE new bullet's
        // initial details (desc/w/dep/secret/lock) or a removal.
        // Code then unlocks eligible locks and rolls to fire.
        const aged = ageAndCapBullets(t, t.value ?? []);
        const v = await askValue(
          `Current "${name}": ${aged.join(" | ") || "(empty)"}\nAdd ONE new bullet if a strong, consequential hook was set up in the recent scene, or reply "remove: <desc>" if a bullet is no longer relevant, otherwise reply none.`,
          trackerHint(t,'Reply with ONE line of initial details only: [desc ≤8 words] (w1-3, a0/10) [dep: prereq] [secret] [LOCKED: TYPE: target] — or "remove: <desc>" for a stale bullet, or the word none. Existing bullets are immutable — do not rewrite, re-weight, or re-age them; code owns age, unlocking, and firing.'));
        let current = aged;
        if (v && !/^none$/i.test(v.trim())) {
          const raw = firstLine(v).trim();
          if (/^remove:\s*(.+)$/i.test(raw)) {
            current = removeBullet(current, raw.replace(/^remove:\s*/i, ""));
          } else {
            current = dedupAndCapBullets(t, addBullet(current, raw));
          }
        }
        if (isChekhov(t)) current = evaluateChekhov(t, current).items;
        store.setValue(t.id, current);
        return true;
      }
      const items = (t.value ?? []).join(", ") || "(empty)";
      const nb = t.config?.rules?.notebook;
      const v = await askValue(
        `Current "${name}": ${items}\nWhat is the updated "${name}" after the recent scene?`,
        trackerHint(t,`Reply with a comma-separated list only — the current items of "${name}". Keep unchanged items, remove lost ones, add new ones.${nb ? " Every entry must start with [R], [T], or [D] followed by a space; code drops untagged and duplicate entries and prunes non-[R] entries over the limit." : ""}`));
      if (v) {
        let updated = firstLine(v).split(",").map((s) => s.trim()).filter(Boolean);
        if (nb) updated = applyNotebookRules(t, updated);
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
      debug("updateTracker:table", `tracker=${t.name} rows=${value.rows.length} columns=${columns.map((c) => c.name).join(",")}`);
      // Step 1 — presence discovery: who is actually in the scene?
      // Only the roster discovers presence; other tables derive it
      // by character name from the roster (defined once).
      const roster = store.rosterTracker();
      debug("updateTracker:table", `roster=${roster?.name ?? "none"} (this is roster: ${roster?.id === t.id})`);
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

      const newNames = [];
      debug("updateTracker:table", `presence discovery raw names=${JSON.stringify(names)}`);
      if (names.length) {
        // Merge: never delete a row — mark missing ones absent, add new ones.
        for (const row of value.rows) {
          row.present = names.some((n) => n.toLowerCase() === row.name.toLowerCase());
        }
        for (const n of names) {
          if (!value.rows.some((r) => r.name.toLowerCase() === n.toLowerCase())) {
            value.rows.push({ name: n, present: true, fields: {} });
            newNames.push(n);
          }
          // Link to the Codex: everyone present has, by definition, been met.
          try { cx.ensurePerson(n, true); } catch (e) { error("codex link", e); }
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
      // Character set is global: discovered characters appear in every table.
      for (const n of newNames) store.propagateAddCharacter(t.id, n);
      return true;
    }
    default:
      debug("updateTracker", `unknown type=${t.type} — no update`);
      return false;
  }
}

/** Fill one character row's fields (used by table update and per-row \u21bb). */
async function fillRowFields(t, row, columns, onProgress) {
  // Shared table columns + this character's private extra fields.
  const allCols = [...columns, ...((row.extraCols ?? []).map(normCol))];
  debug("fillRowFields", `tracker=${t.name} row=${row.name} columns=${allCols.map((c) => c.name).join(",")} fields=${JSON.stringify(row.fields ?? {})}`);
  for (const col of allCols) {
    if (row.fields?.[col.name] === null) continue; // switched off for this character
    // onlyVia columns (e.g. Bond) never change directly — code converts
    // the via field (Sparks/Grudge) via periodic rules. Asking the LLM
    // for them contradicts the rule prose.
    if (col.onlyVia) continue;
    // Ticked columns (e.g. Agenda Step) are code-only — the model
    // only inputs the task; code increments Step each turn.
    if (t.config?.rules?.tick && col.name === (t.config.rules.tick.field ?? "Step")) continue;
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
  debug("updateTableRow", `tracker=${t.name} row=${rowName}`);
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
  debug("discoverLocations", `known=${cx.locations().map((l) => l.name).join(",")}`);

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
  debug("discoverPeople", `known=${cx.people().map((p) => p.name).join(",")}`);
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
  debug("updateCodexAuto", `codex=${!!c} worldAuto=${c?.worldAuto} peopleAuto=${c?.peopleAuto} sections=${cx.sections().map((s) => `${s.name}:${s.autoUpdate}`).join(",")}`);
  if (!c) return;
  try {
    if (c.worldAuto) await discoverLocations(onProgress);
    if (c.peopleAuto) await discoverPeople(onProgress);
    for (const s of cx.sections()) {
      if (s.autoUpdate) await updateSectionEntries(s.id, onProgress);
    }
  } catch (err) {
    error("updateCodexAuto", err);
  }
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
  debug("editMessage", `editorEnabled=${gen.editorEnabled} editorUseOwnBody=${gen.editorUseOwnBody}`);
  if (!gen.editorEnabled) { debug("editMessage", "editor off — skipping"); return; }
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
    error("editMessage", err);
    return;
  }
  const edited = cleanEdited(String(raw ?? ""));
  debug("editMessage", `raw len=${String(raw ?? "").length} edited=${JSON.stringify(edited.slice(0, 120))} unchanged=${edited === last.mes}`);
  if (!edited || edited === last.mes) return;
  last.mes = edited;
  ctx().updateMessageBlock?.(chat.length - 1, last);
  await ctx().saveChat?.();
}

export async function runToolBatch(onProgress = () => {}, autoOnly = false, skipIds = null) {
  debug("runToolBatch", `autoOnly=${autoOnly} skipIds=${skipIds ? [...skipIds].join(",") : "none"}`);
  const ordered = orderedTrackers();
  debug("runToolBatch", `ordered=${ordered.map((t) => t.name).join(",")} todo=${ordered.filter((t) => t.aiCanUpdate && !(autoOnly && t.autoUpdate === false) && !skipIds?.has(t.id) && !(t.config?.rules?.dice || t.config?.rules?.tableSelect)).map((t) => t.name).join(",")}`);
  const todo = ordered.filter((t) => {
    const r = t.config?.rules ?? {};
    return t.aiCanUpdate && !(autoOnly && t.autoUpdate === false) && !skipIds?.has(t.id)
      && !(r.dice || r.tableSelect); // code-only: no tool
  });
  if (!todo.length) { debug("runToolBatch", "no tools to call — resolveCodeOnly only"); resolveCodeOnly(onProgress); return; }
  const lines = todo.map((t, i) => {
    const cur = currentSummary(t);
    const hint = t.config?.genHint ? ` ${t.config.genHint}` : "";
    const r = t.config?.rules ?? {};
    const inc = r.delta || isClock(t) || isDate(t) || ["number", "percent", "progress"].includes(t.type) && !r.locked && !r.dice
      ? " (incremental: report the change only)" : "";
    return `${i + 1}. ${toolName(t.name)} (${t.name})${cur ? ` — current: ${cur}` : ""}${hint}${inc}`;
  }).join("\n");
  // Context is limited to the last exchange plus current state.
  // Generate('normal') assembles the FULL chat history + system
  // prompt + world info and only appends quiet_prompt at the end,
  // so the tracker agent would see every earlier message despite
  // this prompt's instructions. Rewrite the chat-completion prompt
  // in place on CHAT_COMPLETION_PROMPT_READY (the same array
  // prepareOpenAIMessages returns) to exactly: tracker prompt,
  // last user, last assistant, current state. One-shot: the
  // handler removes itself so tool follow-up generations keep
  // their tool results. Text-completion APIs don't support tools
  // (registerTools guards isToolCallingSupported), so quiet_prompt
  // is only a fallback there.
  const lastChat = ctx().chat ?? [];
  debug("runToolBatch", `chat before batch=${chatPreview(lastChat)}`);
  const lastUser = [...lastChat].reverse().find((m) => m?.is_user && String(m.mes ?? "").trim());
  const lastAssistant = [...lastChat].reverse().find((m) => !m?.is_user && !m?.is_system && String(m.mes ?? "").trim());
  debug("runToolBatch", `lastUser=${lastUser ? `${lastUser.name}: ${String(lastUser.mes).slice(0, 120)}` : "(none)"} lastAssistant=${lastAssistant ? `${lastAssistant.name}: ${String(lastAssistant.mes).slice(0, 120)}` : "(none)"}`);
  const statePrompt =
    `<<END OF THE STORY — DO NOT CONTINUE IT>>\n\n` +
    `[Chronicle state update — a separate task, not a reply]\n\n` +
    `Current state:\n${lines}\n\n` +
    `Use only these three inputs (last user message, last assistant message, current state). ` +
    `Do not use earlier messages, and do not invent events, actions, or dialogue. ` +
    `Do not write prose, and do not output any XML tags or internal-state blocks. ` +
    `Call every tool below exactly once, in this order, with typed parameters ` +
    `(integers within their declared ranges). Incremental tools report only the change; ` +
    `code applies it to the current value. Emit all tool calls in one response, in ` +
    `that order — no reasoning, prose, or text between calls.\n\n` +
    `If a tool is not present in the available tools list, skip it — do not guess or invent it. ` +
    `Code-only trackers (dice rolls, World Sim Event) are resolved by code after the batch — do not call them. ` +
    `Call all of the listed tools — a skipped tool leaves its tracker stale.`;
  const batchMessages = [
    { role: "system", content: genConfig().systemPrompt },
    { role: "user", content: lastUser?.mes ?? "(none)" },
    { role: "assistant", content: lastAssistant?.mes ?? "(none)" },
    { role: "system", content: statePrompt },
  ];
  onProgress(`tool batch · ${todo.length} tools`);
  debug("runToolBatch", `batchMessages=${JSON.stringify(batchMessages)}`);
  let rewritten = false;
  const unsubscribe = subscribeOnce("CHAT_COMPLETION_PROMPT_READY", (eventData) => {
    unsubscribe();
    debug("CHAT_COMPLETION_PROMPT_READY", `eventData.chat=${Array.isArray(eventData?.chat) ? eventData.chat.length : "not array"}`);
    if (Array.isArray(eventData?.chat)) {
      const before = eventData.chat.length;
      eventData.chat.splice(0, eventData.chat.length, ...batchMessages);
      rewritten = true;
      debug("CHAT_COMPLETION_PROMPT_READY", `rewritten: ${before} -> ${eventData.chat.length} messages`);
    }
  });
  // Snapshot the chat so the batch's appended message(s) can be
  // dropped afterwards. Do NOT truncate the chat itself: the
  // CHAT_COMPLETION_PROMPT_READY rewrite above already limits
  // the prompt, and truncating removes the writer's message from
  // the live chat (and from any save that runs during the window).
  const chatRef = ctx().chat ?? [];
  const savedChat = [...chatRef];
  debug("runToolBatch", `snapshot: chatRef=${chatPreview(chatRef)} savedChat[${savedChat.length}] — same array as global chat? ${chatRef === ctx().chat}`);
  // The batch must stay "normal" so ST runs its tool calls; the
  // generated message is then removed so the agent never shows up
  // in the main chat (quiet would skip tool execution).
  try {
    // Agent call: own or inherited custom_include_body (thinking_budget_tokens
    // is defined in the body itself, not injected here).
    await withAgentBody(() => ctx().generate("normal", { quiet_prompt: statePrompt, quietToLoud: false, quietName: "System", depth: 1 }));
  } catch (err) {
    error("runToolBatch", err);
  } finally {
    debug("runToolBatch:finally", `before restore chatRef=${chatPreview(chatRef)} savedChat[${savedChat.length}]`);
    unsubscribe();
    // Always restore: the generated batch message appended during
    // the truncated window must be dropped, not just when the
    // lengths happen to differ. Re-render the chat DOM from the
    // restored array — Generate's addOneMessage already rendered
    // the batch message, so without this the user sees it as a
    // recreated response.
    chatRef.splice(0, chatRef.length, ...savedChat);
    debug("runToolBatch:finally", `after restore chatRef=${chatPreview(chatRef)} (savedChat[${savedChat.length}] — writer's last assistant still present: ${savedChat.some((m) => m === lastAssistant)})`);
    await ctx().saveChat?.();
    debug("runToolBatch:finally", `after saveChat chatRef=${chatPreview(chatRef)}`);
    await ctx().printMessages?.();
    debug("runToolBatch:finally", `after printMessages chatRef=${chatPreview(chatRef)} prompt rewritten=${rewritten}`);
  }
  // Code-only trackers (dice, World Sim Event) resolve in code.
  resolveCodeOnly(onProgress);
  // Codex joins the auto pass only through its own opt-in flags.
  if (autoOnly) await updateCodexAuto(onProgress);
}

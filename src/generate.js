/**
 * CHRONICLE — src/generate.js
 * -----------------------------------------------------------
 * Tracker generation: batch LLM values (one askBatch call for
 * all trackers) with a per-field fallback, plus deterministic
 * rule handling (dice, tableSelect, locked, periodic, tick,
 * bullet aging/cap). The model proposes values; code validates
 * and clamps them. Stealth tools (src/tools.js) use the same
 * helpers for the in-generation path.
 */

import { ctx, settingsRoot, withGenerationParams } from "./ctx.js";
import { normCol } from "./schema.js";
import * as cx from "./codex.js";
import * as store from "./store.js";
import {
  clampInt, rollDice, applyPeriodic, ageBullets, capList,
  selectTable, eventFromTable,
} from "./rules.js";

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

function genConfig() {
  const root = settingsRoot();
  root.gen ??= {};
  return {
    systemPrompt: root.gen.systemPrompt || DEFAULT_GEN_PROMPT,
    useInstruct: root.gen.useInstruct ?? false,
    thinkingBudget: root.gen.thinkingBudget ?? 0,   // 0 = unset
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
      // Chronicle's reasoning budget/effort settings (ctx.withGenerationParams)
      // control that instead.
      raw = await withGenerationParams(() => c.generateRaw({
        prompt,
        systemPrompt: cfg.useInstruct ? cfg.systemPrompt : "",
        instructOverride: !cfg.useInstruct,
        quietToLoud: false,
        responseLength: null,
      }));
    } catch (err) {
      // Older positional signature: (prompt, api, instructOverride, quietToLoud, systemPrompt, responseLength)
      raw = await withGenerationParams(() => c.generateRaw(prompt, null, !cfg.useInstruct, false,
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

/**
 * Parse a batch answer: a JSON array of {"id", "value"} objects.
 * Tolerates surrounding prose by extracting the [...] substring.
 */
function parseBatchResponse(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return new Map();
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return new Map(parsed.map((p) => [String(p.id), String(p.value ?? "")]));
  } catch { /* fall through */ }
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1));
      if (Array.isArray(parsed)) return new Map(parsed.map((p) => [String(p.id), String(p.value ?? "")]));
    } catch { /* fall through */ }
  }
  return new Map();
}

/**
 * One mega-call for ALL requests: the scene is processed once and the
 * model answers every value in one JSON array. Returns Map id -> value.
 */
export async function askBatch(requests, onProgress = () => {}) {
  if (!requests.length) return new Map();
  const cfg = genConfig();
  const scene = recentSceneText();
  const lines = requests.map((r, i) =>
    `${i + 1}. id=${r.id}\nQuestion: ${r.question}\n${r.hint}`).join("\n\n");
  const body =
    `${castLine()}Recent scene:\n${scene}\n\n` +
    `Answer ALL of the following requests. Reply with ONLY a JSON array, ` +
    `one object per request: [{"id": "...", "value": "..."}]. ` +
    `Every value must be exactly the requested format — no explanations, ` +
    `no extra text. If a request cannot be answered from the scene, ` +
    `repeat its current value exactly.\n\n${lines}\n\nAnswer:`;
  const prompt = cfg.useInstruct ? body : `${cfg.systemPrompt}\n\n${body}`;
  onProgress(`batch · ${requests.length} values`);
  const c = ctx();
  console.debug("[Chronicle] batch:\n" + prompt.slice(-800));
  let raw;
  try {
    raw = await withGenerationParams(() => c.generateRaw({
      prompt,
      systemPrompt: cfg.useInstruct ? cfg.systemPrompt : "",
      instructOverride: !cfg.useInstruct,
      quietToLoud: false,
      responseLength: null,
    }));
  } catch (err) {
    raw = await withGenerationParams(() => c.generateRaw(prompt, null, !cfg.useInstruct, false,
      cfg.useInstruct ? cfg.systemPrompt : "", null));
  }
  const parsed = parseBatchResponse(raw);
  console.debug(`[Chronicle] batch: ${parsed.size}/${requests.length} answers`);
  return parsed;
}

function isCodeOnly(t) {
  return !!(t.config?.rules?.dice || t.config?.rules?.tableSelect || t.config?.rules?.diceOutcome ||
    (t.config?.rules?.locked && t.value != null && t.value !== ""));
}

/**
 * Build all LLM requests for one tracker (presence + fields for tables).
 */
function buildRequests(t) {
  const name = subjectLabel(t);
  const reqs = [];
  if (t.config?.rules?.diceOutcome) return reqs; // computed in code from a tool roll
  switch (t.type) {
    case "text":
      reqs.push({ id: t.id, question: currentLine(name, t.value),
        hint: trackerHint(t,`Reply with ONLY the current value of "${name}", no explanation.`) });
      break;
    case "note":
      reqs.push({ id: t.id, question: currentLine(name, t.value),
        hint: trackerHint(t,`Reply with 1-3 short sentences only — the current state of "${name}", no preamble.`) });
      break;
    case "number":
      reqs.push({ id: t.id, question: `Current "${name}": ${t.value}${t.config.unit ? " " + t.config.unit : ""}\nWhat is "${name}" now?`,
        hint: trackerHint(t,`Reply with a single number only — the current value of "${name}". Repeat the current value if nothing changed.`) });
      break;
    case "percent":
      reqs.push({ id: t.id, question: `Current "${name}": ${t.value}%\nWhat is "${name}" now?`,
        hint: trackerHint(t,`Reply with a single number between 0 and 100 only — the current percentage for "${name}". Repeat the current value if nothing changed.`) });
      break;
    case "progress": {
      const cur = t.value ?? { current: 0, max: 100 };
      reqs.push({ id: t.id, question: `Current "${name}": ${cur.current} out of ${cur.max}\nWhat is the current amount of "${name}" now (not the maximum)?`,
        hint: trackerHint(t,`Reply with a single number only — the current amount of "${name}" (not the maximum). Repeat the current value if nothing changed.`) });
      break;
    }
    case "list": {
      if (t.config?.rules?.aging) {
        const aged = ageAndCapBullets(t, t.value ?? []);
        reqs.push({ id: t.id, question: `Current "${name}": ${aged.join(" | ") || "(empty)"}\nAdd ONE new bullet if a strong, consequential hook was set up in the recent scene, otherwise reply none.`,
          hint: trackerHint(t,"Reply with one bullet in the format [desc] (w1-3, a0/10) only, or the word none.") });
      } else {
        reqs.push({ id: t.id, question: `Current "${name}": ${(t.value ?? []).join(", ") || "(empty)"}\nWhat is the updated "${name}" after the recent scene?`,
          hint: trackerHint(t,`Reply with a comma-separated list only — the current items of "${name}". Keep unchanged items, remove lost ones, add new ones.`) });
      }
      break;
    }
    case "stats":
      for (const s of t.value ?? []) {
        const label = s.max !== undefined && s.max !== "" ? `${s.value}/${s.max}` : s.value;
        reqs.push({ id: `${t.id}:${s.name}`, question: `Current "${s.name}" (${name}): ${label}\nWhat is "${s.name}" now?`,
          hint: trackerHint(t,`Reply with a single number only — the current value of "${s.name}". Repeat the current value if nothing changed.`) });
      }
      break;
    case "table": {
      const known = (t.value?.rows ?? []).map((r) => r.name).join(", ") || "(none yet)";
      reqs.push({ id: `${t.id}:presence`, question: `Known characters so far: ${known}\nList every character physically present in the current scene — on-screen and visible in the recent scene, not off-screen or merely mentioned. Include new characters not yet known. Do not include ${playerName()}.`,
        hint: "Reply with comma-separated character names only, or the word none if no one is present." });
      const columns = (t.config.columns ?? []).map(normCol);
      for (const row of t.value?.rows ?? []) {
        if (row.present === false) continue;
        for (const col of [...columns, ...((row.extraCols ?? []).map(normCol))]) {
          if (row.fields?.[col.name] === null || col.onlyVia) continue;
          const numeric = col.kind === "int" || col.kind === "percent";
          const cur = Number(row.fields?.[col.name]) || 0;
          const bounds = col.min != null && col.max != null ? ` Value is between ${col.min} and ${col.max}.` : "";
          reqs.push({
            id: `${t.id}:${row.name}:${col.name}`,
            question: numeric
              ? `Character: ${row.name}\nCurrent "${row.name}'s ${col.name}": ${cur > 0 ? `+${cur}` : String(cur)}\nWhat is it now?`
              : `Character: ${row.name}\n` + currentLine(`${row.name}'s ${col.name}`, row.fields?.[col.name]),
            hint: numeric
              ? trackerHint(t,`Reply with a single signed integer only (e.g. +15, -8, 0).${bounds} Change it only if a meaningful interaction happened in the recent scene; otherwise repeat the current value exactly.`)
              : (col.name.toLowerCase() === "thoughts"
                  ? `Reply with ONE short sentence (max 15 words) of ${row.name}'s current internal thought. Nothing longer.`
                  : `Reply with a few words only — just the current value of "${col.name}", no explanation.`) });
        }
      }
      break;
    }
  }
  return reqs;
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
 * Apply one tracker from batch answers. Returns {applied, newRequests}:
 * applied = number of answers applied (0 -> per-field fallback);
 * newRequests = field requests for newly discovered rows, for a
 * second batch pass instead of per-field fills.
 */
async function applyBatch(t, answers, onProgress) {
  const name = subjectLabel(t);
  let applied = 0;
  switch (t.type) {
    case "text": {
      const v = answers.get(t.id);
      if (v) { store.setValue(t.id, firstLine(v)); applied++; }
      break;
    }
    case "note": {
      const v = answers.get(t.id);
      if (v) { store.setValue(t.id, v); applied++; }
      break;
    }
    case "number": {
      const v = answers.get(t.id);
      if (v) { store.setValue(t.id, clampInt(firstNumber(v, t.value), t.config.min ?? -Infinity, t.config.max ?? Infinity)); applied++; }
      break;
    }
    case "percent": {
      const v = answers.get(t.id);
      if (v) { store.setValue(t.id, clampInt(firstNumber(v, t.value), t.config.min ?? 0, t.config.max ?? 100)); applied++; }
      break;
    }
    case "progress": {
      const cur = t.value ?? { current: 0, max: 100 };
      const v = answers.get(t.id);
      if (v) { store.setValue(t.id, { ...cur, current: clampInt(firstNumber(v, cur.current), 0, cur.max || 100) }); applied++; }
      break;
    }
    case "list": {
      if (t.config?.rules?.aging) {
        const aged = ageAndCapBullets(t, t.value ?? []);
        store.setValue(t.id, aged);
        const v = answers.get(t.id);
        if (v && !/^none$/i.test(v.trim())) {
          store.setValue(t.id, ageAndCapBullets(t, [...aged, firstLine(v).trim()]));
          applied++;
        }
        return { applied, newRequests: [] };
      }
      const v = answers.get(t.id);
      if (v) {
        let updated = firstLine(v).split(",").map((s) => s.trim()).filter(Boolean);
        const nb = t.config?.rules?.notebook;
        if (nb) updated = prunePreserving(updated, nb.max ?? t.config.keepLast ?? 10, nb.preservePrefix ?? "[R]");
        store.setValue(t.id, updated);
        applied++;
      }
      break;
    }
    case "stats": {
      const stats = structuredClone(t.value ?? []);
      for (const s of stats) {
        const v = answers.get(`${t.id}:${s.name}`);
        if (v) { s.value = firstNumber(v, s.value); applied++; }
      }
      store.setValue(t.id, stats);
      break;
    }
    case "table": {
      const value = structuredClone(t.value ?? { rows: [] });
      const columns = (t.config.columns ?? []).map(normCol);
      const raw = answers.get(`${t.id}:presence`) ?? "";
      if (raw) applied++;
      const names = firstLine(raw).split(",")
        .map((n) => n.trim().replace(/^(and|&)\s+/i, ""))
        .filter((n) => n && n.length < 40 && n.toLowerCase() !== playerName().toLowerCase() && !/^none$/i.test(n));
      for (const row of value.rows) row.present = names.some((n) => n.toLowerCase() === row.name.toLowerCase());
      const newRows = [];
      for (const n of names) {
        if (!value.rows.some((r) => r.name.toLowerCase() === n.toLowerCase())) {
          value.rows.push({ name: n, present: true, fields: {} });
          newRows.push(n);
          try { cx.ensurePerson(n, true); } catch (e) { console.error("[Chronicle] codex link:", e); }
        }
      }
      for (const row of value.rows) {
        if (row.present === false) continue;
        for (const col of [...columns, ...((row.extraCols ?? []).map(normCol))]) {
          if (row.fields?.[col.name] === null || col.onlyVia) continue;
          const v = answers.get(`${t.id}:${row.name}:${col.name}`);
          if (!v) continue;
          if (col.kind === "int" || col.kind === "percent") {
            const m2 = String(v).match(/[+-]?\d+/);
            if (m2) { row.fields ??= {}; row.fields[col.name] = clampColumn(col, parseInt(m2[0], 10), Number(row.fields?.[col.name]) || 0); applied++; }
          } else {
            row.fields ??= {}; row.fields[col.name] = firstLine(v); applied++;
          }
        }
      }
      // New rows have no batch answers yet — queue their field
      // requests for a second batch pass (not per-field calls).
      const newRequests = [];
      for (const n of newRows) {
        for (const col of columns) {
          if (col.onlyVia) continue;
          const numeric = col.kind === "int" || col.kind === "percent";
          const bounds = col.min != null && col.max != null ? ` Value is between ${col.min} and ${col.max}.` : "";
          newRequests.push({
            id: `${t.id}:${n}:${col.name}`,
            question: numeric
              ? `Character: ${n}\nCurrent "${n}'s ${col.name}": 0\nWhat is it now?`
              : `Character: ${n}\n` + currentLine(`${n}'s ${col.name}`, ""),
            hint: numeric
              ? trackerHint(t,`Reply with a single signed integer only (e.g. +15, -8, 0).${bounds} Change it only if a meaningful interaction happened in the recent scene; otherwise repeat the current value exactly.`)
              : (col.name.toLowerCase() === "thoughts"
                  ? `Reply with ONE short sentence (max 15 words) of ${n}'s current internal thought. Nothing longer.`
                  : `Reply with a few words only — just the current value of "${col.name}", no explanation.`),
          });
        }
      }
      applyTablePostRules(t, value, columns);
      store.setValue(t.id, value);
      return { applied, newRequests };
    }
  }
  return { applied, newRequests: [] };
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

/** Count present/off-screen rows across table trackers (for tableSelect). */
export function sceneCounts() {
  let named = 0, offScreen = 0;
  for (const t of store.trackers()) {
    if (t.type !== "table") continue;
    for (const r of t.value?.rows ?? []) {
      if (r.name) named++;
      if (r.present === false) offScreen++;
    }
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
      // diceOutcome (e.g. DnD Outcome): code computes it from a roll + the
      // locked DC via the tool — the batch path has no roll, so skip.
      if (t.config?.rules?.diceOutcome) return false;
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
      const v = await askValue(
        `Current "${name}": ${t.value}%\nWhat is "${name}" now?`,
        trackerHint(t,`Reply with a single number between 0 and 100 only — the current percentage for "${name}". Repeat the current value if nothing changed.`));
      store.setValue(t.id, clampInt(firstNumber(v, t.value), t.config.min ?? 0, t.config.max ?? 100));
      return true;
    }
    case "progress": {
      onProgress(name);
      const cur = t.value ?? { current: 0, max: 100 };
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

/**
 * Update every tracker marked "AI can update", one micro-call
 * at a time. onProgress(label) narrates; returns when done.
 */
export async function updateAll(onProgress = () => {}, autoOnly = false, skipIds = null) {
  // skipIds: tracker ids already updated by tool calls this turn —
  // partial-fill only processes the trackers the model skipped.
  const order = store.state()?.updateOrder ?? [];
  const ordered = [...store.trackers()].sort((a, b) => {
    const ia = order.indexOf(a.name), ib = order.indexOf(b.name);
    if (ia === -1 && ib === -1) return 0;
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
  // Phase 1: code-only trackers (dice rolls, tableSelect, locked DC)
  // in updateOrder — e.g. World Sim Roll must roll before World Sim Event.
  for (const t of ordered) {
    if (skipIds?.has(t.id)) continue;
    if (!t.aiCanUpdate || !isCodeOnly(t)) continue;
    if (autoOnly && t.autoUpdate === false) continue;
    await updateTracker(t, onProgress, autoOnly);
  }
  // Phase 2: every LLM value in ONE batch call — the scene is
  // processed once instead of once per field.
  const requests = [];
  for (const t of ordered) {
    if (skipIds?.has(t.id)) continue;
    if (!t.aiCanUpdate || isCodeOnly(t)) continue;
    if (autoOnly && t.autoUpdate === false) continue;
    requests.push(...buildRequests(t));
  }
  if (requests.length) {
    const answers = await askBatch(requests, onProgress);
    const newRequests = [];
    for (const t of ordered) {
      if (skipIds?.has(t.id)) continue;
      if (!t.aiCanUpdate || isCodeOnly(t)) continue;
      if (autoOnly && t.autoUpdate === false) continue;
      const { applied, newRequests: nr } = await applyBatch(t, answers, onProgress);
      if (applied === 0) await updateTracker(t, onProgress, autoOnly); // per-field fallback
      else newRequests.push(...nr);
    }
    // Second batch: fields for newly discovered rows (still one call).
    if (newRequests.length) {
      const answers2 = await askBatch(newRequests, onProgress);
      for (const t of ordered) {
        if (skipIds?.has(t.id)) continue;
        if (t.type !== "table") continue;
        const columns = (t.config.columns ?? []).map(normCol);
        const value = structuredClone(t.value ?? { rows: [] });
        for (const row of value.rows) {
          for (const col of columns) {
            if (col.onlyVia) continue;
            const v = answers2.get(`${t.id}:${row.name}:${col.name}`);
            if (!v) continue;
            if (col.kind === "int" || col.kind === "percent") {
              const m2 = String(v).match(/[+-]?\d+/);
              if (m2) { row.fields ??= {}; row.fields[col.name] = clampColumn(col, parseInt(m2[0], 10), Number(row.fields?.[col.name]) || 0); }
            } else {
              row.fields ??= {}; row.fields[col.name] = firstLine(v);
            }
          }
        }
        store.setValue(t.id, value);
      }
    }
  }
  // Codex joins the auto pass only through its own opt-in flags.
  if (autoOnly) await updateCodexAuto(onProgress);
}

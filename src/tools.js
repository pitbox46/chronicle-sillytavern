/**
 * CHRONICLE — src/tools.js
 * -----------------------------------------------------------
 * Tool calling: the model updates state by calling stealth tools
 * during the main generation, instead of Chronicle re-reading the
 * scene afterwards. Tools are built from the loaded preset's
 * trackers — typed parameters (integer min/max, string, rows,
 * items) so the server constrains arguments by schema.
 *
 * Rules stay in code: numeric values are clamped, periodic/tick
 * rules run, dice/tableSelect are computed by code, lists are
 * aged/capped. The model proposes values; code validates them.
 */

import * as store from "./store.js";
import { ToolManager } from "../../../../tool-calling.js";
import { normCol, isTemperature } from "./schema.js";
import { clampInt, parseClock, isDateValue, advanceClock, advanceDate, isClock, isDate } from "./rules.js";
import { clampColumn, applyTablePostRules, ageAndCapBullets, dedupAndCapBullets, addBullet, removeBullet, applyNotebookRules, isNotebookTagged, normalizeNotebookKey, normalizeBulletKey, isChekhov, evaluateChekhov, toolName } from "./helpers.js";
import { emit } from "./bus.js";
import { debug } from "./log.js";

/** Whether any Chronicle tool was invoked since the last reset,
 *  and how many invocations have run (for quiescence polling:
 *  the batch decision waits until the count stops changing). */
let toolsUsed = false;
let toolCount = 0;
let invokedIds = new Set();
export function resetToolsUsed() {
  debug("resetToolsUsed", `prev used=${toolsUsed} count=${toolCount} invoked=${[...invokedIds].join(",")}`);
  toolsUsed = false; toolCount = 0; invokedIds.clear();
}
export function toolsUsedThisTurn() { return toolsUsed; }
export function toolCountThisTurn() { return toolCount; }
/** Tracker ids invoked since the last reset — used to fill only
 *  the trackers the model skipped, instead of re-running everything. */
export function invokedTrackerIds() { return invokedIds; }


/** The ticked column (e.g. Agenda Step) is code-only: never asked from the model. */
function isTickedColumn(t, col) {
  const tick = t.config?.rules?.tick;
  return !!tick && col.name === (tick.field ?? "Step");
}

/** A typed parameter spec for one column. */
function columnParam(col) {
  if (col.kind === "int" || col.kind === "percent") {
    const p = { type: "integer", description: `${col.name} value` };
    if (col.min != null) p.minimum = col.min;
    if (col.max != null) p.maximum = col.max;
    return p;
  }
  return { type: "string", description: `${col.name} value` };
}

/**
 * Build the JSON-schema parameters for one tracker tool, from its
 * type and rules. Dice/tableSelect tools take no
 * guessable value (code computes them); locked tools take one
 * integer, clamped by min/max; table tools take rows.
 */
export function buildParameters(t) {
  debug("buildParameters", `tracker=${t.name} type=${t.type} value=${JSON.stringify(t.value)}`);
  const r = t.config?.rules ?? {};
  // Clock/date: initial value once, then only elapsed minutes / days.
  if (isClock(t)) {
    if (!String(t.value ?? "").trim()) return { type: "object", additionalProperties: false, properties: {
      value: { type: "string", pattern: "^\\d{1,2}:\\d{2} (AM|PM)$", description: `Initial ${t.name} — 12-hour clock only, e.g. 04:20 PM` } }, required: ["value"] };
    return { type: "object", additionalProperties: false, properties: {
      elapsedMinutes: { type: "integer", minimum: 0, description: "Incremental: minutes elapsed since the current time (forward only)" } }, required: ["elapsedMinutes"] };
  }
  if (isDate(t)) {
    if (!String(t.value ?? "").trim()) return { type: "object", additionalProperties: false, properties: {
      value: { type: "string", description: `Initial ${t.name} — ISO YYYY-MM-DD or Day # - Weekday, Month DD, YYYY only` } }, required: ["value"] };
    return { type: "object", additionalProperties: false, properties: {
      days: { type: "integer", minimum: 0, description: "Incremental: days elapsed since the current date (forward only)" } }, required: ["days"] };
  }
  // Numeric trackers are incremental by default (rules.delta opts in
  // forward-only); the model reports a change, code applies it.
  if (["number", "percent", "progress"].includes(t.type) && !r.locked && !r.dice) {
    const delta = { type: "integer", description: `Incremental change to ${t.name} — report the delta only (${r.delta?.forwardOnly ? "forward only" : "forward or backward"}); code adds it to the current value` };
    if (r.delta?.forwardOnly) delta.minimum = 0;
    return { type: "object", additionalProperties: false, properties: { delta }, required: ["delta"] };
  }
  switch (t.type) {
    case "text":
      // Temperature is numeric-only: a plain number in °F, no unit symbol.
      if (isTemperature(t)) {
        return { type: "object", additionalProperties: false, properties: {
          value: { type: "integer", description: `Temperature in °F — number only, no unit symbol (e.g. 72)` } }, required: ["value"] };
      }
      return { type: "object", properties: { value: { type: "string", description: `Current ${t.name}` } }, required: ["value"] };
    case "note": return { type: "object", properties: { value: { type: "string", description: `Current ${t.name} (1-3 short sentences)` } }, required: ["value"] };
    case "number":
      if (r.dice) return { type: "object", properties: {}, required: [] };
      if (r.locked) {
        return { type: "object", additionalProperties: false, properties: { value: { type: "integer", minimum: t.config.min ?? 1, maximum: t.config.max ?? 20, description: `Locked ${t.name} (set once)` } }, required: ["value"] };
      }
      return { type: "object", additionalProperties: false, properties: { delta: { type: "integer", description: `Incremental change to ${t.name} — report the delta only; code adds it to the current value` } }, required: ["delta"] };
    case "percent": return { type: "object", additionalProperties: false, properties: { delta: { type: "integer", description: `Incremental change to ${t.name} (0-100) — report the delta only; code adds it to the current value` } }, required: ["delta"] };
    case "progress": return { type: "object", additionalProperties: false, properties: { delta: { type: "integer", description: `Incremental change to ${t.name} amount — report the delta only; code adds it to the current value` } }, required: ["delta"] };
    case "list":
      if (r.aging && isChekhov(t)) return { type: "object", properties: {
        desc: { type: "string", description: `ONE new ${t.name} bullet description (≤8 words) — initial details only. Code owns age (a0), aging, unlocking, and firing.` },
        w: { type: "integer", minimum: 1, maximum: 3, description: "Bullet weight 1-3" },
        dep: { type: "string", description: "Optional prereq (e.g. a character or place) the bullet depends on" },
        secret: { type: "boolean", description: "True if the bullet is a secret" },
        locked: { type: "boolean", description: "True if the bullet is locked until its condition is met" },
        lockType: { type: "string", enum: ["TIME", "CHAR", "STATE", "DEP", "CROWD", "CONDITION", "CONTRADICTION"], description: "Lock type (TIME/CHAR/STATE/DEP/CROWD/CONDITION/CONTRADICTION)" },
        lockTarget: { type: "string", description: "Lock target: HH:MM for TIME, character name for CHAR/CROWD, or the condition for others" },
        remove: { type: "array", items: { type: "string" }, description: `Descriptions of stale ${t.name} bullets to remove (exact description only). Existing bullets are never rewritten.` },
      }, required: [] };
      if (r.aging) return { type: "object", properties: {
        bullet: { type: "string", description: `One NEW ${t.name} bullet in format [desc] (w1-3, a0/10), or omit if none. Existing bullets are immutable — code ages them automatically; never rewrite or re-weight them` },
        remove: { type: "array", items: { type: "string" }, description: `Descriptions of stale ${t.name} bullets to remove (exact description only). Code matches by normalized description; existing bullets are never rewritten.` },
      }, required: [] };
      if (r.notebook) return { type: "object", additionalProperties: false, properties: {
        add: { type: "array", items: { type: "string", pattern: "^\\[(R|T|D)\\]\\s+" }, description: `Only new ${t.name} entries, each starting with [R] (reminder), [T] (thread), or [D] (debug) followed by a space. Untagged entries are rejected by code.` },
        remove: { type: "array", items: { type: "string" }, description: `Only ${t.name} entries to remove (exact entry text)` },
      }, required: [] };
      // Partial: only additions/removals — omitted items keep their current values.
      return { type: "object", additionalProperties: false, properties: {
        add: { type: "array", items: { type: "string" }, description: `Only new ${t.name} items to add` },
        remove: { type: "array", items: { type: "string" }, description: `Only ${t.name} items to remove` },
      }, required: [] };
    case "stats": return { type: "object", properties: { values: { type: "array", items: { type: "object", properties: { name: { type: "string" }, value: { type: "integer" } }, required: ["name", "value"] }, description: `Only changed ${t.name} entries — omitted entries keep their current values` } }, required: ["values"] };
    case "table": {
      const props = { name: { type: "string", description: "Character name" }, present: { type: "boolean", description: "Physically present in the current scene" } };
      for (const col of (t.config.columns ?? []).map(normCol)) {
        if (col.onlyVia || isTickedColumn(t, col)) continue; // code-only columns
        props[col.name] = columnParam(col);
      }
      return { type: "object", properties: { rows: { type: "array", items: { type: "object", properties: props, required: ["name"] }, description: `Only rows that changed — omitted rows keep their current values and presence` } }, required: ["rows"] };
    }
    default: return { type: "object", properties: {}, required: [] };
  }
}

/**
 * Apply one tool invocation: validate/clamp the arguments and
 * write the tracker value. Code-only rules (dice, tableSelect,
 * locked) compute the value here; the model only
 * proposes roll/values. Returns true if a value was written.
 */
export function applyToolCall(t, args = {}) {
  debug("applyToolCall", `tracker=${t.name} type=${t.type} args=${JSON.stringify(args)}`);
  const r = t.config?.rules ?? {};
  const columns = (t.config.columns ?? []).map(normCol);
  toolsUsed = true;
  toolCount++;
  invokedIds.add(t.id);
  debug("applyToolCall", `count=${toolCount} invoked=${[...invokedIds].join(",")}`);

  // Clock: initial value once, then forward-only elapsed minutes.
  if (isClock(t)) {
    if (!String(t.value ?? "").trim()) {
      if (typeof args.value === "string" && parseClock(args.value.trim()) !== null) store.setValue(t.id, args.value.trim());
      return true;
    }
    if (Number.isFinite(Number(args.elapsedMinutes))) {
      store.setValue(t.id, advanceClock(t.value, Math.max(0, Number(args.elapsedMinutes))));
    }
    return true;
  }
  // Date: initial value once, then forward-only days.
  if (isDate(t)) {
    if (!String(t.value ?? "").trim()) {
      if (typeof args.value === "string" && isDateValue(args.value.trim())) store.setValue(t.id, args.value.trim());
      return true;
    }
    if (Number.isFinite(Number(args.days))) {
      store.setValue(t.id, advanceDate(t.value, Math.max(0, Number(args.days))));
    }
    return true;
  }

  switch (t.type) {
    case "text": {
      if (isTemperature(t)) {
        // Strictly numeric: accept a number or a numeric string,
        // strip any trailing °F, and store the plain number.
        const n = Number(String(args.value ?? "").trim().replace(/°F$/, ""));
        if (Number.isFinite(n)) store.setValue(t.id, String(n));
        return true;
      }
      if (typeof args.value === "string" && args.value.trim()) store.setValue(t.id, args.value.trim().split("\n")[0].trim());
      return true;
    }
    case "note": {
      if (typeof args.value === "string" && args.value.trim()) store.setValue(t.id, args.value.trim());
      return true;
    }
    case "number": {
      if (r.locked && Number(t.value) > 0) return false; // locked: keep once set
      if (Number.isFinite(Number(args.delta))) {
        const d = r.delta?.forwardOnly ? Math.max(0, Number(args.delta)) : Number(args.delta);
        store.setValue(t.id, clampInt((Number(t.value) || 0) + d, t.config.min ?? -Infinity, t.config.max ?? Infinity));
        return true;
      }
      if (r.locked && Number.isFinite(Number(args.value))) store.setValue(t.id, clampInt(Number(args.value), t.config.min ?? -Infinity, t.config.max ?? Infinity));
      return true;
    }
    case "percent": {
      if (Number.isFinite(Number(args.delta))) {
        const d = r.delta?.forwardOnly ? Math.max(0, Number(args.delta)) : Number(args.delta);
        store.setValue(t.id, clampInt((Number(t.value) || 0) + d, t.config.min ?? 0, t.config.max ?? 100));
        return true;
      }
      return true;
    }
    case "progress": {
      const cur = t.value ?? { current: 0, max: 100 };
      if (Number.isFinite(Number(args.delta))) {
        const d = r.delta?.forwardOnly ? Math.max(0, Number(args.delta)) : Number(args.delta);
        store.setValue(t.id, { ...cur, current: clampInt((cur.current || 0) + d, 0, cur.max || t.config.max || 100) });
        return true;
      }
      return true;
    }
    case "list": {
      if (r.aging) {
        // Age once; remove stale bullets, add ONE new bullet (a0),
        // then code unlocks eligible locks and rolls to fire.
        let current = ageAndCapBullets(t, t.value ?? []);
        for (const rem of (Array.isArray(args.remove) ? args.remove : []).map((i) => String(i).trim()).filter(Boolean)) {
          current = removeBullet(current, rem);
        }
        if (isChekhov(t)) {
          const hasNew = typeof args.desc === "string" && args.desc.trim() && !/^none$/i.test(args.desc.trim());
          if (hasNew) current = dedupAndCapBullets(t, addBullet(current, {
            desc: args.desc, w: args.w, dep: args.dep, secret: args.secret,
            locked: args.locked, lockType: args.lockType, lockTarget: args.lockTarget,
          }));
          current = evaluateChekhov(t, current).items;
        } else {
          const bullet = typeof args.bullet === "string" ? args.bullet.trim() : "";
          if (bullet && !/^none$/i.test(bullet)) current = dedupAndCapBullets(t, addBullet(current, bullet));
        }
        store.setValue(t.id, current);
        return true;
      }
      // Partial: merge only the reported changes; untouched items stay.
      if (Array.isArray(args.add) || Array.isArray(args.remove)) {
        let items = [...(t.value ?? [])];
        for (const rem of (args.remove ?? []).map((i) => String(i).trim()).filter(Boolean)) {
          // Notebook removals match by content (tag-insensitive);
          // other lists match by exact text.
          if (r.notebook) {
            const key = normalizeNotebookKey(rem);
            items = items.filter((x) => normalizeNotebookKey(x) !== key);
          } else {
            items = items.filter((x) => String(x).trim() !== rem);
          }
        }
        for (const add of (args.add ?? []).map((i) => String(i).trim()).filter(Boolean)) {
          // Notebook: untagged adds are rejected (schema + code);
          // dedup by content. Other lists: dedup by normalized text.
          if (r.notebook) {
            if (!isNotebookTagged(add)) { debug("applyToolCall:list", `rejected untagged notebook add: ${JSON.stringify(add)}`); continue; }
            if (items.some((x) => normalizeNotebookKey(x) === normalizeNotebookKey(add))) continue;
            items.push(add);
          } else if (!items.some((x) => normalizeBulletKey(x) === normalizeBulletKey(add))) {
            items.push(add);
          }
        }
        if (r.notebook) items = applyNotebookRules(t, items);
        store.setValue(t.id, items);
      } else if (Array.isArray(args.items)) {
        // Legacy full-array fallback (initial set only).
        let items = args.items.map((i) => String(i).trim()).filter(Boolean);
        if (r.notebook) items = applyNotebookRules(t, items);
        store.setValue(t.id, items);
      }
      return true;
    }
    case "stats": {
      if (Array.isArray(args.values)) {
        const stats = structuredClone(t.value ?? []);
        for (const v of args.values) {
          const s = stats.find((x) => x.name === v.name);
          if (s && Number.isFinite(Number(v.value))) s.value = Number(v.value);
        }
        store.setValue(t.id, stats);
      }
      return true;
    }
    case "table": {
      debug("applyToolCall:table", `tracker=${t.name} rows=${Array.isArray(args.rows) ? args.rows.length : "not array"}`);
      if (!Array.isArray(args.rows)) return false;
      const value = structuredClone(t.value ?? { rows: [] });
      const newNames = [];
      // Partial: only rows supplied are touched; omitted rows keep
      // their values and presence.
      for (const r of args.rows) {
        if (!r || !r.name) continue;
        let row = value.rows.find((x) => x.name.toLowerCase() === String(r.name).toLowerCase());
        if (!row) { row = { name: String(r.name), present: true, fields: {} }; value.rows.push(row); newNames.push(String(r.name)); }
        if (r.present !== undefined) row.present = r.present !== false;
        row.fields ??= {};
        for (const col of columns) {
          if (col.onlyVia || isTickedColumn(t, col)) continue;
          const v = r[col.name];
          if (v === undefined || v === null) continue;
          if (col.kind === "int" || col.kind === "percent") {
            if (Number.isFinite(Number(v))) row.fields[col.name] = clampColumn(col, Number(v), Number(row.fields?.[col.name]) || 0);
          } else if (typeof v === "string" && v.trim()) {
            row.fields[col.name] = v.trim();
          }
        }
      }
      applyTablePostRules(t, value, columns);
      store.setValue(t.id, value);
      // Character set is global: new characters appear in every table.
      for (const n of newNames) store.propagateAddCharacter(t.id, n);
      return true;
    }
    default: return false;
  }
}

/** Names currently registered, so re-registering after a preset
 *  load removes stale tools for trackers that no longer exist. */
let registeredNames = new Set();

/**
 * Register one stealth tool per aiCanUpdate tracker. Stealth
 * tools run during the main generation with no follow-up
 * generation; formatMessage returns null to suppress the
 * per-invocation toast flood.
 */
export function registerTools() {
  unregisterTools(); // clear previous set first (register overwrites, but stale names linger)
  debug("registerTools", `isToolCallingSupported=${ToolManager.isToolCallingSupported()} trackers=${store.trackers().length}`);
  for (const t of store.trackers()) {
    if (!t.aiCanUpdate) continue;
    // Code-only trackers (dice rolls, tableSelect) are
    // resolved by code in generate.js — no tool for the model to call.
    const r = t.config?.rules ?? {};
    if (r.dice || r.tableSelect) continue;
    registeredNames.add(toolName(t));
    const inc = r.delta || isClock(t) || isDate(t) || (["number", "percent", "progress"].includes(t.type) && !r.locked && !r.dice)
      ? "Incremental update — report only the change; code applies it to the current value. " : "";
    ToolManager.registerFunctionTool({
      name: toolName(t),
      displayName: `Chronicle: ${t.name}`,
      description: `${inc}Update the "${t.name}" tracker. ${t.config?.genHint || ""}`,
      parameters: buildParameters(t),
      action: async (args) => { debug("tool invoked", `name=${toolName(t)} args=${JSON.stringify(args)}`); applyToolCall(t, args); emit("chronicle-updated"); emit("codex-render"); return "ok"; },
      // Stealth: no toast per invocation (19 toasts flooded the UI).
      formatMessage: () => null,
      stealth: true,
    });
  }
  debug("registerTools", `registered ${store.trackers().filter((t) => t.aiCanUpdate).length} tools (names=${[...registeredNames].join(",")})`);
}

export function unregisterTools() {
  debug("unregisterTools", `names=${[...registeredNames].join(",")}`);
  for (const name of registeredNames) ToolManager.unregisterFunctionTool(name);
  registeredNames.clear();
}

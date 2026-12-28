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
import { normCol } from "./schema.js";
import { clampInt, rollDice, selectTable, eventFromTable, diceOutcome } from "./rules.js";
import { clampColumn, applyTablePostRules, ageAndCapBullets, prunePreserving, sceneCounts } from "./generate.js";
import { emit } from "./bus.js";

/** Whether any Chronicle tool was invoked since the last reset,
 *  and how many invocations have run (for quiescence polling:
 *  the batch decision waits until the count stops changing). */
let toolsUsed = false;
let toolCount = 0;
let invokedIds = new Set();
export function resetToolsUsed() { toolsUsed = false; toolCount = 0; invokedIds.clear(); }
export function toolsUsedThisTurn() { return toolsUsed; }
export function toolCountThisTurn() { return toolCount; }
/** Tracker ids invoked since the last reset — used to fill only
 *  the trackers the model skipped, instead of re-running everything. */
export function invokedTrackerIds() { return invokedIds; }

/** Slug for a tracker name -> tool name. */
export function toolName(t) {
  return "chronicle_" + String(t.name).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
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
 * type and rules. Dice/tableSelect/diceOutcome tools take no
 * guessable value (code computes them); locked tools take one
 * integer, clamped by min/max; table tools take rows.
 */
export function buildParameters(t) {
  const r = t.config?.rules ?? {};
  if (r.diceOutcome) {
    const sides = r.diceOutcome.sides ?? 20;
    return { type: "object", properties: {
      roll: { type: "integer", minimum: 1, maximum: sides, description: `Roll against the locked ${r.diceOutcome.dcFrom ?? "DC"}` },
      mods: { type: "integer", description: "Modifiers applied to the roll" },
    }, required: ["roll"] };
  }
  switch (t.type) {
    case "text": return { type: "object", properties: { value: { type: "string", description: `Current ${t.name}` } }, required: ["value"] };
    case "note": return { type: "object", properties: { value: { type: "string", description: `Current ${t.name} (1-3 short sentences)` } }, required: ["value"] };
    case "number":
      if (r.dice) return { type: "object", properties: {}, required: [] };
      if (r.locked) {
        return { type: "object", properties: { value: { type: "integer", minimum: t.config.min ?? 1, maximum: t.config.max ?? 20, description: `Locked ${t.name} (set once)` } }, required: ["value"] };
      }
      return { type: "object", properties: { value: { type: "integer", minimum: t.config.min, maximum: t.config.max, description: `Current ${t.name}` } }, required: ["value"] };
    case "percent": return { type: "object", properties: { value: { type: "integer", minimum: t.config.min ?? 0, maximum: t.config.max ?? 100, description: `Current ${t.name} (0-100)` } }, required: ["value"] };
    case "progress": return { type: "object", properties: { value: { type: "integer", minimum: 0, maximum: t.config.max ?? 100, description: `Current ${t.name} amount` } }, required: ["value"] };
    case "list":
      if (r.aging) return { type: "object", properties: { bullet: { type: "string", description: `One new ${t.name} bullet in format [desc] (w1-3, a0/10), or omit if none` } }, required: [] };
      return { type: "object", properties: { items: { type: "array", items: { type: "string" }, description: `Updated ${t.name} items` } }, required: ["items"] };
    case "stats": return { type: "object", properties: { values: { type: "array", items: { type: "object", properties: { name: { type: "string" }, value: { type: "integer" } }, required: ["name", "value"] }, description: `Updated ${t.name} values` } }, required: ["values"] };
    case "table": {
      const props = { name: { type: "string", description: "Character name" }, present: { type: "boolean", description: "Physically present in the current scene" } };
      for (const col of (t.config.columns ?? []).map(normCol)) props[col.name] = columnParam(col);
      return { type: "object", properties: { rows: { type: "array", items: { type: "object", properties: props, required: ["name"] }, description: `Rows for ${t.name} — include every character present` } }, required: ["rows"] };
    }
    default: return { type: "object", properties: {}, required: [] };
  }
}

/**
 * Apply one tool invocation: validate/clamp the arguments and
 * write the tracker value. Code-only rules (dice, tableSelect,
 * diceOutcome, locked) compute the value here; the model only
 * proposes roll/values. Returns true if a value was written.
 */
export function applyToolCall(t, args = {}) {
  const r = t.config?.rules ?? {};
  const columns = (t.config.columns ?? []).map(normCol);
  toolsUsed = true;
  toolCount++;
  invokedIds.add(t.id);

  // Code-only: dice roll (World Sim Roll) — roll in code.
  if (r.dice) {
    const sides = r.dice.sides ?? 20;
    const roll = rollDice(sides);
    store.setValue(t.id, clampInt(roll, t.config.min ?? 1, t.config.max ?? sides));
    // Atomic follow-through: a tableSelect tracker that rolls from this
    // tracker picks its event now, in updateOrder sequence.
    const ev = store.trackers().find((x) => x.config?.rules?.tableSelect?.rollFrom === t.name);
    if (ev) applyToolCall(ev, { roll });
    return true;
  }
  // Code-only: tableSelect (World Sim Event) — pick from roll + off-screen count.
  if (r.tableSelect) {
    const rollTracker = store.trackers().find((x) => x.name === r.tableSelect.rollFrom);
    const roll = Number(args.roll) || Number(rollTracker?.value) || 0;
    const { named, offScreen } = sceneCounts();
    const table = selectTable(named, offScreen, r.tableSelect.tables);
    store.setValue(t.id, eventFromTable(table, roll));
    return true;
  }
  // Code-only: diceOutcome — compute from a roll + the locked DC
  // named by rules.diceOutcome.dcFrom (generic, not tracker-name based).
  if (r.diceOutcome) {
    const dcT = store.trackers().find((x) => x.name === r.diceOutcome.dcFrom);
    const dc = Number(dcT?.value) || 0;
    const roll = Number(args.roll);
    if (!roll || !dc) return false;
    const o = diceOutcome(roll, dc, Number(args.mods) || 0, r.diceOutcome.sides ?? 20);
    store.setValue(t.id, `${o.tier} (delta ${o.delta})`);
    return true;
  }

  switch (t.type) {
    case "text": {
      if (typeof args.value === "string" && args.value.trim()) store.setValue(t.id, args.value.trim().split("\n")[0].trim());
      return true;
    }
    case "note": {
      if (typeof args.value === "string" && args.value.trim()) store.setValue(t.id, args.value.trim());
      return true;
    }
    case "number": {
      if (r.locked && Number(t.value) > 0) return false; // locked: keep once set
      if (Number.isFinite(Number(args.value))) store.setValue(t.id, clampInt(Number(args.value), t.config.min ?? -Infinity, t.config.max ?? Infinity));
      return true;
    }
    case "percent": {
      if (Number.isFinite(Number(args.value))) store.setValue(t.id, clampInt(Number(args.value), t.config.min ?? 0, t.config.max ?? 100));
      return true;
    }
    case "progress": {
      const cur = t.value ?? { current: 0, max: 100 };
      if (Number.isFinite(Number(args.value))) store.setValue(t.id, { ...cur, current: clampInt(Number(args.value), 0, cur.max || t.config.max || 100) });
      return true;
    }
    case "list": {
      if (r.aging) {
        const aged = ageAndCapBullets(t, t.value ?? []);
        const bullet = typeof args.bullet === "string" ? args.bullet.trim() : "";
        store.setValue(t.id, bullet && !/^none$/i.test(bullet) ? ageAndCapBullets(t, [...aged, bullet]) : aged);
        return true;
      }
      if (Array.isArray(args.items)) {
        let items = args.items.map((i) => String(i).trim()).filter(Boolean);
        const nb = r.notebook;
        if (nb) items = prunePreserving(items, nb.max ?? t.config.keepLast ?? 10, nb.preservePrefix ?? "[R]");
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
      if (!Array.isArray(args.rows)) return false;
      const value = structuredClone(t.value ?? { rows: [] });
      for (const row of value.rows) row.present = args.rows.some((r) => String(r.name).toLowerCase() === row.name.toLowerCase());
      for (const r of args.rows) {
        if (!r || !r.name) continue;
        let row = value.rows.find((x) => x.name.toLowerCase() === String(r.name).toLowerCase());
        if (!row) { row = { name: String(r.name), present: true, fields: {} }; value.rows.push(row); }
        row.present = r.present !== false;
        row.fields ??= {};
        for (const col of columns) {
          if (col.onlyVia) continue;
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
  console.log("[Chronicle] ToolManager.isToolCallingSupported:", ToolManager.isToolCallingSupported());
  for (const t of store.trackers()) {
    if (!t.aiCanUpdate) continue;
    registeredNames.add(toolName(t));
    ToolManager.registerFunctionTool({
      name: toolName(t),
      displayName: `Chronicle: ${t.name}`,
      description: `Update the "${t.name}" tracker. ${t.config?.genHint || ""} Call after writing prose; do not print this tracker in prose.`,
      parameters: buildParameters(t),
      action: async (args) => { console.log("[Chronicle] tool invoked:", toolName(t), args); applyToolCall(t, args); emit("chronicle-updated"); emit("codex-render"); return "ok"; },
      // Stealth: no toast per invocation (19 toasts flooded the UI).
      formatMessage: () => null,
      stealth: true,
    });
  }
  console.log("[Chronicle] registered", store.trackers().filter((t) => t.aiCanUpdate).length, "tools");
}

export function unregisterTools() {
  for (const name of registeredNames) ToolManager.unregisterFunctionTool(name);
  registeredNames.clear();
}

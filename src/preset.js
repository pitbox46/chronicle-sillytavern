/**
 * CHRONICLE — src/preset.js
 * -----------------------------------------------------------
 * Preset definitions are data (JSON), not logic. This module
 * turns a definition into tracker definitions via createTracker()
 * and turns current trackers back into JSON. Preserves the
 * Codex and the turn counter on load.
 */

import { createTracker, isTemperature } from "./schema.js";
import { state, persist, trackers } from "./store.js";
import { debug, error } from "./log.js";

/** Load a preset definition (parsed JSON) into the chat. */
export function loadPresetDefinition(def) {
  const s = state();
  debug("loadPresetDefinition", `state=${!!s} def.trackers=${Array.isArray(def?.trackers) ? def.trackers.length : "missing"}`);
  if (!s || !def || !Array.isArray(def.trackers)) {
    error("loadPresetDefinition", "rejected: no chat open or no trackers array");
    return false;
  }
  s.trackers = def.trackers.map((t) => createTracker(t.name, t.type, {
    unit: t.unit ?? (isTemperature({ name: t.name }) ? "°F" : ""),
    genHint: t.prompt ?? "",
    min: t.min ?? null,
    max: t.max ?? 100,
    keepLast: t.keepLast ?? 0,
    columns: t.columns ?? [],
    subject: t.subject ?? "",
    rules: t.rules ?? {},
  }));
  s.updateOrder = def.updateOrder ?? [];
  persist();
  return true;
}

/** Export current trackers as a preset definition JSON string. */
export function exportPreset() {
  const s = state();
  debug("exportPreset", `state=${!!s} trackers=${trackers().length}`);
  return JSON.stringify({
    name: "Chronicle preset",
    version: 1,
    turn: { enabled: true, key: "ct" },
    updateOrder: s?.updateOrder ?? [],
    trackers: trackers().map((t) => ({
      name: t.name,
      type: t.type,
      columns: t.config.columns ?? [],
      prompt: t.config.genHint ?? "",
      min: t.config.min ?? null,
      max: t.config.max ?? 100,
      keepLast: t.config.keepLast ?? 0,
      unit: t.config.unit ?? "",
      subject: t.config.subject ?? "",
      rules: t.config.rules ?? {},
    })),
  }, null, 2);
}


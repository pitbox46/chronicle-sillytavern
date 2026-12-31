/**
 * CHRONICLE — src/schema.js
 * -----------------------------------------------------------
 * What a tracker IS. Types, fresh values, and the default set.
 * Adding a new tracker type = add one entry to TYPES here and
 * one renderer in src/ui/cards.js. Nothing else.
 *
 * A tracker:
 * { id, name, type, sendToAI, aiCanUpdate, visible, config: {...}, value }
 */

export const TYPES = {
  text:     { label: "Text (one line)",     fresh: () => "" },
  number:   { label: "Number",              fresh: () => 0 },            // config.unit
  percent:  { label: "Percent (bar)",       fresh: () => 0 },
  progress: { label: "Progress X / Y",      fresh: (cfg) => ({ current: 0, max: cfg?.max ?? 100 }) },
  list:     { label: "List",                fresh: () => [] },           // config.keepLast (0 = unlimited)
  note:     { label: "Note (free text)",    fresh: () => "" },
  stats:    { label: "Stats grid",          fresh: () => [] },           // [{name, value, max?}]
  table:    { label: "Character table",     fresh: () => ({ rows: [] }) }, // config.columns[], rows: [{name, present, fields{}}]
};

/**
 * Table columns can be a plain string (text) or {name, kind}.
 * kind: "text" (default), "int" (signed number, e.g. Relationship +15/-8),
 * or "percent" (0-100, rendered with %).
 */
/** Temperature is a numeric text tracker: the model reports a plain
 *  number in °F and code renders the unit suffix. */
import { debug } from "./log.js";

export function isTemperature(t) { return t?.name === "Temperature"; }

export function normCol(c) {
  debug("normCol", JSON.stringify(c));
  return typeof c === "string" ? { name: c, kind: "text" } : { kind: "text", ...c };
}

let counter = 0;
export function newId() {
  return `tr_${Date.now().toString(36)}_${(counter++).toString(36)}`;
}

/**
 * Create a tracker of a given type with sane config.
 * Rule fields pass through untouched: min, subject, rules.
 * `rules` is a declarative rule bag interpreted by rules.js.
 */
export function createTracker(name, type, config = {}, visible = true) {
  const meta = TYPES[type];
  if (!meta) { debug("createTracker", `unknown type=${type}`); throw new Error(`Unknown tracker type: ${type}`); }
  debug("createTracker", `name=${name} type=${type} visible=${visible} config=${JSON.stringify(config)}`);
  return {
    id: newId(),
    name: name || "Unnamed",
    type,
    sendToAI: true,
    aiCanUpdate: true,
    visible, // shown in the panel by default (the six aware states)
    autoUpdate: true,   // included in the \ud83d\udd01 auto pass (per-entry switch)
    config: {
      unit: config.unit ?? "",
      genHint: config.genHint ?? "",
      min: config.min ?? null,
      max: config.max ?? 100,
      keepLast: config.keepLast ?? 0,
      columns: config.columns ?? [],
      subject: config.subject ?? "",
      rules: config.rules ?? {},
    },
    value: meta.fresh(config),
  };
}

/**
 * The starter set — exactly the user's approved layout.
 * These are ordinary trackers: rename, edit, or delete freely.
 */
export function defaultTrackers() {
  const t = [];
  t.push(createTracker("Location", "text"));
  t.push(createTracker("Date", "text", { rules: { date: true } }));
  t.push(createTracker("Time", "text", {
    genHint: "Answer in 12-hour clock format (e.g. 04:20 PM).",
    rules: { clock: true },
  }));
  t.push(createTracker("Weather", "text"));
  t.push(createTracker("Temperature", "text", {
    genHint: "Report in degrees Fahrenheit (°F), not Celsius.",
    unit: "°F",
  }));
  t.push(createTracker("Recent Events", "list", { keepLast: 5 }, false));
  t.push(createTracker("Inventory", "list"));
  // Presence-only: which characters are in the scene. Appearance,
  // Demeanor and Thoughts live in the character card / Thoughts
  // state; Relationship lives in Bonds.
  t.push(createTracker("Present Characters", "table", { columns: [] }));
  return t;
}

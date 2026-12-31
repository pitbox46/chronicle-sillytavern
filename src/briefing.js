/**
 * CHRONICLE — src/briefing.js
 * -----------------------------------------------------------
 * Turns trackers into the compact text briefing the AI reads.
 * Pure formatting: no ST APIs, no side effects. Empty values
 * are skipped so the briefing never wastes a token.
 */

import { trackers, isPresent } from "./store.js";
import { currentLocation, locationPath, people, sections, entryTree, meta, locations } from "./codex.js";
import { ctx, settingsRoot } from "./ctx.js";
import { normCol } from "./schema.js";
import { debug, error } from "./log.js";
import { parseBullet, isChekhov } from "./helpers.js";

export const DEFAULT_HEADER =
  "Current scene state (authoritative — keep the story consistent with it):";

const isEmpty = (v) => v === null || v === undefined || String(v).trim() === "";

/** "Inventory" or "<subject>'s Inventory" when a subject is set. */
function lineName(t) {
  let s = (t.config?.subject || "").trim();
  if (!s) return t.name;
  s = s.replace(/\{\{user\}\}/gi, ctx().name1 || "the player")
       .replace(/\{\{char\}\}/gi, ctx().name2 || "the character");
  return `${s}'s ${t.name}`;
}
const fmtInt = (n) => (Number(n) > 0 ? `+${Number(n)}` : String(Number(n) || 0));

/** One tracker → one line (or null to skip). */
function line(t) {
  debug("briefing:line", `tracker=${t.name} type=${t.type} value=${JSON.stringify(t.value)}`);
  switch (t.type) {
    case "text":
    case "note": {
      if (isEmpty(t.value)) return null;
      return `${lineName(t)}: ${String(t.value).trim()}`;
    }
    case "number": {
      if (isEmpty(t.value)) return null;
      return `${lineName(t)}: ${t.value}${t.config.unit ? " " + t.config.unit : ""}`;
    }
    case "percent": {
      if (isEmpty(t.value)) return null;
      return `${lineName(t)}: ${t.value}%`;
    }
    case "progress": {
      const v = t.value;
      if (!v || (v.current === 0 && !v.max)) return null;
      return `${lineName(t)}: ${v.current}/${v.max}`;
    }
    case "list": {
      const items = (t.value ?? []).filter((i) => !isEmpty(i));
      if (!items.length) return null;
      if (isChekhov(t)) {
        const parsed = items.map(parseBullet);
        const active = parsed.filter((b) => !b.fired && !b.locked).map((b) => b.text);
        const locked = parsed.filter((b) => !b.fired && b.locked).map((b) => b.text);
        const fired = parsed.filter((b) => b.fired).map((b) => b.calamity ? `${b.text} [CALAMITY]` : b.text);
        if (!active.length && !locked.length && !fired.length) return null;
        const parts = [];
        if (active.length) parts.push(`Active: ${active.join(" | ") || "None"}`);
        if (locked.length) parts.push(`Locked: ${locked.join(" | ") || "None"}`);
        if (fired.length) parts.push(`Fired: ${fired.join(" | ") || "None"}`);
        return `${lineName(t)}:\n${parts.join("\n")}`;
      }
      return `${lineName(t)}: ${items.join(", ")}`;
    }
    case "stats": {
      const stats = (t.value ?? []).filter((s) => s?.name);
      if (!stats.length) return null;
      const parts = stats.map((s) =>
        s.max !== undefined && s.max !== "" ? `${s.name} ${s.value}/${s.max}` : `${s.name} ${s.value}`);
      return `${lineName(t)}: ${parts.join(", ")}`;
    }
    case "table": {
      const rows = (t.value?.rows ?? []).filter((r) => r.present !== false && r.name);
      if (!rows.length) return null;
      const columns = (t.config.columns ?? []).map(normCol);
      const parts = rows.map((r) => {
        const rowCols = [...columns, ...((r.extraCols ?? []).map(normCol))];
        const fields = rowCols
          .map((c) => [c, r.fields?.[c.name]])
          .filter(([, v]) => !isEmpty(v))
          .map(([c, v]) => `${c.name.toLowerCase()}: ${c.kind === "int" ? fmtInt(v) : c.kind === "percent" ? `${Math.max(0, Math.min(100, Number(v) || 0))}%` : v}`);
        return fields.length ? `${r.name} (${fields.join("; ")})` : r.name;
      });
      return `${t.name}: ${parts.join(" | ")}`;
    }
    default:
      return null;
  }
}

/** Codex → briefing lines: where we are, who is known, routines. */
function codexLines() {
  const out = [];
  try {
    const m = meta();
    const loc = m.worldSend ? currentLocation() : null;
    if (loc && loc.sendToAI !== false) {
      const path = locationPath(loc.id);
      out.push(`Current location: ${path}${loc.desc ? ` — ${loc.desc}` : ""}`);
    }
    if (m.worldSend) {
      // The map, one cheap line: every 👁 place that isn't unknown.
      const places = locations()
        .filter((l) => l.sendToAI !== false && l.status !== "unknown" && l.id !== loc?.id)
        .map((l) => l.name);
      if (places.length) out.push(`Known places: ${places.join(", ")}`);
    }
    const known = m.peopleSend ? people().filter((p) => p.sendToAI) : [];
    const met = known.filter((p) => p.met).map((p) => p.name);
    const userName = ctx().name1 || "The player";
    if (met.length) out.push(`${userName} has already met: ${met.join(", ")}. They know ${userName} and never ask who ${userName} is.`);
    const unmet = known.filter((p) => !p.met).map((p) => p.name);
    if (unmet.length) out.push(`${userName} has NOT met yet: ${unmet.join(", ")}. They treat ${userName} as a stranger.`);
    for (const p of known) {
      if (p.desc) out.push(`${p.name}: ${p.desc}`);
      if (p.schedule?.length) {
        out.push(`${p.name}'s routine: ${p.schedule.map((s) => `${s.time} ${s.activity}`.trim()).join("; ")}`);
      }
    }
    // Custom sections ({{user}} house \u2192 rooms \u2192 contents\u2026):
    for (const s of sections()) {
      if (s.sendToAI === false) continue;
      const lines = entryTree(s.id)
        .filter((e) => e.sendToAI !== false && (e.desc || e.depth === 0))
        .map((e) => e.desc
          ? `${"  ".repeat(e.depth)}${e.name}: ${e.desc}`
          : `${"  ".repeat(e.depth)}${e.name}`);
      if (lines.length) out.push(`${s.name}:\n${lines.join("\n")}`);
    }
  } catch (e) { error("briefing:codexLines", e); }
  debug("briefing:codexLines", `lines=${out.length}`);
  return out;
}

/**
 * All table trackers merged by character name — one line per
 * character, every state field together (Bonds, Lust, Agenda,
 * Thoughts…), present-only via the roster. Writing stays per
 * state type; the model reads per character.
 */
function characterLines() {
  const tables = trackers().filter((t) => t.type === "table" && t.sendToAI);
  debug("briefing:characterLines", `tables=${tables.map((t) => t.name).join(",")}`);
  if (!tables.length) return [];
  const byName = new Map();
  for (const t of tables) {
    const columns = (t.config.columns ?? []).map(normCol);
    for (const r of t.value?.rows ?? []) {
      if (!r?.name || !isPresent(r)) continue;
      const entry = byName.get(String(r.name).toLowerCase()) ?? { name: r.name, fields: [] };
      const rowCols = [...columns, ...((r.extraCols ?? []).map(normCol))];
      for (const c of rowCols) {
        const v = r.fields?.[c.name];
        if (isEmpty(v)) continue;
        if (entry.fields.some((f) => f[0].name === c.name)) continue; // first wins
        entry.fields.push([c, v]);
      }
      byName.set(String(r.name).toLowerCase(), entry);
    }
  }
  return [...byName.values()]
    .filter((e) => e.fields.length)
    .map((e) => `${e.name} (${e.fields.map(([c, v]) =>
      `${c.name.toLowerCase()}: ${c.kind === "int" ? fmtInt(v) : c.kind === "percent" ? `${Math.max(0, Math.min(100, Number(v) || 0))}%` : v}`).join("; ")})`);
}

/** The full briefing text ("" when there is nothing to say). */
export function buildBriefing() {
  debug("buildBriefing", `trackers=${trackers().length}`);
  const trackerLines = [];
  let charsDone = false;
  for (const t of trackers().filter((t) => t.sendToAI)) {
    if (t.type === "table") {
      if (!charsDone) { trackerLines.push(...characterLines()); charsDone = true; }
      continue;
    }
    const l = line(t);
    if (l) trackerLines.push(l);
  }
  const lines = [...codexLines(), ...trackerLines];
  debug("buildBriefing", `lines=${lines.length} trackerLines=${trackerLines.length}`);
  if (!lines.length) return "";

  const header = settingsRoot().inject?.header ?? DEFAULT_HEADER;
  return `[${header}\n${lines.join("\n")}]`;
}

/** Rough token estimate for the briefing viewer. */
export function estimateTokens(text) {
  return Math.ceil(text.length / 3.5);
}

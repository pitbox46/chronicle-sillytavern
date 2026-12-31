/**
 * CHRONICLE — src/store.js
 * -----------------------------------------------------------
 * Where tracker state LIVES and how it changes.
 * Per-chat trackers  → chat metadata (saved inside the chat file,
 *                      travels with the chat, survives everything)
 * Presets & options  → extension settings (global, all chats)
 *
 * No other file writes state directly; they all go through here.
 */

import { chatMeta, saveChatMeta, settingsRoot, saveSettings } from "./ctx.js";
import { emit } from "./bus.js";
import { defaultTrackers, createTracker } from "./schema.js";
import { debug } from "./log.js";

const KEY = "chronicle";

/** Get this chat's Chronicle state, creating defaults on first use. */
export function state() {
  const meta = chatMeta();
  if (!meta) { debug("state", "no chat open"); return null; } // no chat open
  if (!meta[KEY]) {
    debug("state", "creating default state");
    meta[KEY] = { version: 1, turn: 0, lastSeenFingerprint: null, updateOrder: [], trackers: defaultTrackers() };
    saveChatMeta();
  }
  // Migration: older chats lack the turn/dedupe fields.
  if (meta[KEY].turn == null) meta[KEY].turn = 0;
  if (!("lastSeenFingerprint" in meta[KEY])) meta[KEY].lastSeenFingerprint = null;
  if (!Array.isArray(meta[KEY].updateOrder)) meta[KEY].updateOrder = [];
  return meta[KEY];
}

/** Current turn counter (ct). 0 before the first AI reply. */
export function getTurn() {
  return state()?.turn ?? 0;
}

/** Stable fingerprint for a chat message (name + timestamp + content hash). */
export function messageFingerprint(message) {
  const text = String(message?.mes ?? "");
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = ((hash * 31) + text.charCodeAt(i)) >>> 0;
  return `${message?.name ?? ""}|${message?.send_date ?? ""}|${text.length}|${hash}`;
}

/**
 * Mark a message as seen. Returns true only the first time this exact
 * message is seen — a swipe/regenerate replaces the last message and
 * must not double-apply the turn. Increments `turn` (ct) once per new
 * AI reply.
 */
export function markSeen(message) {
  const s = state();
  if (!s || !message?.mes) { debug("markSeen", "no state or empty message — skipping"); return false; }
  const fp = messageFingerprint(message);
  debug("markSeen", `fp=${fp} lastSeen=${s.lastSeenFingerprint} turn=${s.turn ?? 0}`);
  if (s.lastSeenFingerprint === fp) { debug("markSeen", "duplicate fingerprint — already seen"); return false; }
  s.lastSeenFingerprint = fp;
  s.turn = (s.turn ?? 0) + 1;
  persist();
  debug("markSeen", `marked seen, turn=${s.turn}`);
  return true;
}

export function trackers() {
  return state()?.trackers ?? [];
}

export function getTracker(id) {
  return trackers().find((t) => t.id === id) ?? null;
}

/**
 * The roster: the FIRST table tracker. Presence is defined ONLY
 * here — every other table tracker derives it by character name.
 */
export function rosterTracker() {
  return trackers().find((t) => t.type === "table" && t.name === "Present Characters")
    ?? trackers().find((t) => t.type === "table") ?? null;
}

/** name (lowercased) -> present, from the roster only. */
export function presentByName() {
  const r = rosterTracker();
  if (!r) return null;
  const map = new Map();
  for (const row of r.value?.rows ?? []) {
    if (row?.name) map.set(String(row.name).toLowerCase(), row.present !== false);
  }
  return map;
}

/** Effective presence for a row: roster wins when the character is
 * listed there; otherwise the row's own flag. */
export function isPresent(row) {
  const map = presentByName();
  if (map && map.has(String(row?.name ?? "").toLowerCase())) {
    return map.get(String(row.name).toLowerCase());
  }
  return row?.present !== false;
}

export function persist() {
  saveChatMeta();
  emit("changed");
}

/** Character-based tables: every table tracker (rows are per-character).
 *  The character set is global — a character must exist in every
 *  table, never in some tables but not others. */
function otherTables(exceptId) {
  return trackers().filter((t) => t.type === "table" && t.id !== exceptId);
}

/** Copy a newly added character into every other character table. */
export function propagateAddCharacter(sourceId, name) {
  const trimmed = String(name ?? "").trim();
  debug("propagateAddCharacter", `source=${sourceId} name=${trimmed}`);
  if (!trimmed) return;
  for (const t of otherTables(sourceId)) {
    const rows = t.value?.rows ?? [];
    if (rows.some((r) => String(r?.name ?? "").toLowerCase() === trimmed.toLowerCase())) {
      debug("propagateAddCharacter", `skip ${t.name} — already has "${trimmed}"`);
      continue;
    }
    t.value ??= { rows: [] };
    t.value.rows.push({ name: trimmed, present: true, fields: {} });
    debug("propagateAddCharacter", `added "${trimmed}" to ${t.name} (${t.value.rows.length} rows)`);
  }
  persist();
}

/** Remove a character from every other character table. */
export function propagateRemoveCharacter(sourceId, name) {
  const trimmed = String(name ?? "").trim();
  debug("propagateRemoveCharacter", `source=${sourceId} name=${trimmed}`);
  if (!trimmed) return;
  for (const t of otherTables(sourceId)) {
    if (!Array.isArray(t.value?.rows)) continue;
    t.value.rows = t.value.rows.filter(
      (r) => String(r?.name ?? "").trim().toLowerCase() !== trimmed.toLowerCase());
  }
  persist();
}

/** Rename a character in every other character table. */
export function propagateRenameCharacter(sourceId, oldName, newName) {
  const oldTrim = String(oldName ?? "").trim();
  const newTrim = String(newName ?? "").trim();
  debug("propagateRenameCharacter", `source=${sourceId} ${oldTrim} -> ${newTrim}`);
  if (!oldTrim || !newTrim || oldTrim.toLowerCase() === newTrim.toLowerCase()) return;
  for (const t of otherTables(sourceId)) {
    if (!Array.isArray(t.value?.rows)) continue;
    for (const r of t.value.rows) {
      if (String(r?.name ?? "").trim().toLowerCase() === oldTrim.toLowerCase()) r.name = newTrim;
    }
  }
  persist();
}

/* ---------- tracker operations ---------- */

export function addTracker(name, type, config) {
  const s = state();
  if (!s) { debug("addTracker", "no state"); return null; }
  const tracker = createTracker(name, type, config);
  s.trackers.push(tracker);
  debug("addTracker", `added ${tracker.name} (${tracker.id}) — now ${s.trackers.length} trackers`);
  persist();
  return tracker;
}

export function removeTracker(id) {
  const s = state();
  debug("removeTracker", `id=${id}`);
  if (!s) return;
  s.trackers = s.trackers.filter((t) => t.id !== id);
  persist();
}

export function moveTracker(id, direction) {
  const s = state();
  debug("moveTracker", `id=${id} direction=${direction}`);
  if (!s) return;
  const i = s.trackers.findIndex((t) => t.id === id);
  const j = i + direction;
  if (i < 0 || j < 0 || j >= s.trackers.length) return;
  [s.trackers[i], s.trackers[j]] = [s.trackers[j], s.trackers[i]];
  persist();
}

/** Apply a partial update ({name, sendToAI, config…}) to a tracker. */
export function updateTracker(id, patch) {
  const t = getTracker(id);
  debug("updateTracker", `id=${id} patch=${JSON.stringify(patch)}`);
  if (!t) return;
  if (patch.config) Object.assign(t.config, patch.config);
  const { config, ...rest } = patch;
  Object.assign(t, rest);
  persist();
}

/** Set a tracker's value (whole value — cards mutate copies, then set). */
export function setValue(id, value) {
  const t = getTracker(id);
  debug("setValue", `id=${id} tracker=${t?.name} type=${t?.type} value=${JSON.stringify(value)}`);
  if (!t) return;
  t.value = value;

  // Lists with a keepLast limit trim from the front (oldest out).
  // Chekhov lists are capped by code (6 active + 4 locked + 3 fired),
  // not by keepLast, so fired bullets are never trimmed away here.
  if (t.type === "list" && t.config.keepLast > 0 && Array.isArray(value) && !t.config.rules?.chekhov && !/chekhov/i.test(String(t.name ?? ""))) {
    t.value = value.slice(-t.config.keepLast);
  }
  persist();
}

/* ---------- presets (global tracker sets) ---------- */

export function listPresets() {
  const root = settingsRoot();
  return Object.keys(root.presets ?? {}).sort();
}

export function savePreset(name) {
  const root = settingsRoot();
  debug("savePreset", `name=${name} trackers=${trackers().length}`);
  root.presets ??= {};
  // Deep copies so later edits don't silently change the preset.
  // v1.0: presets carry the whole world — trackers AND the Codex.
  root.presets[name] = {
    trackers: structuredClone(trackers()),
    codex: structuredClone(state()?.codex ?? null),
  };
  saveSettings();
}

export function loadPreset(name) {
  const root = settingsRoot();
  const preset = root.presets?.[name];
  const s = state();
  debug("loadPreset", `name=${name} found=${!!preset} state=${!!s}`);
  if (!preset || !s) return false;
  if (Array.isArray(preset)) {
    // Old-format preset (trackers only) — still loads fine.
    s.trackers = structuredClone(preset);
  } else {
    s.trackers = structuredClone(preset.trackers ?? []);
    if (preset.codex) s.codex = structuredClone(preset.codex);
  }
  persist();
  return true;
}

export function deletePreset(name) {
  const root = settingsRoot();
  debug("deletePreset", `name=${name} exists=${!!root.presets?.[name]}`);
  if (root.presets?.[name]) {
    delete root.presets[name];
    saveSettings();
  }
}

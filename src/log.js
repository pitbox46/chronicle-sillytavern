/**
 * CHRONICLE — src/log.js
 * -----------------------------------------------------------
 * Central debug logging for Chronicle.
 *
 * SillyTavern has NO debug-mode toggle — its own diagnostics all
 * use console.debug (see SillyTavern/public/script.js). So Chronicle
 * follows the same convention: every diagnostic goes through
 * console.debug, tagged "[Chronicle]", and errors through console.error.
 * console.log is reserved for the few always-visible lifecycle
 * messages (boot / tool registration / preset export).
 *
 * Usage:
 *   import { debug, warn, error } from "./log.js";
 *   debug("runToolBatch", "chat length before generate:", chatRef.length);
 */

export function debug(tag, ...args) {
  console.debug("[Chronicle]", tag, ...args);
}

export function warn(tag, ...args) {
  console.warn("[Chronicle]", tag, ...args);
}

export function error(tag, ...args) {
  console.error("[Chronicle]", tag, ...args);
}

/** Shallow preview of a chat array: length + last few messages. */
export function chatPreview(chat) {
  if (!Array.isArray(chat)) return "no chat";
  const last = chat.slice(-3).map((m) => `${m?.name ?? "?"}(${m?.is_user ? "user" : m?.is_system ? "system" : "assistant"}): ${String(m?.mes ?? "").slice(0, 80)}`);
  return `chat[${chat.length}] ${JSON.stringify(last)}`;
}

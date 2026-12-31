/**
 * CHRONICLE — src/bus.js
 * -----------------------------------------------------------
 * A tiny event bus so modules can react to state changes
 * without importing each other in circles.
 */
import { debug, error } from "./log.js";

const listeners = {};

export function on(event, fn) {
  (listeners[event] ??= []).push(fn);
  debug("bus:on", event, `listeners=${listeners[event].length}`);
}

export function emit(event, payload) {
  const fns = listeners[event] ?? [];
  debug("bus:emit", event, `listeners=${fns.length}`, payload);
  for (const fn of fns) {
    try { fn(payload); } catch (e) { error("bus:emit", event, e); }
  }
}

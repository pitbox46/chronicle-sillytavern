/**
 * CHRONICLE — src/inject.js
 * -----------------------------------------------------------
 * Places the briefing into SillyTavern's prompt using the
 * official extension-prompt mechanism (same one Author's Note
 * uses). Runs whenever state changes, the chat switches, or a
 * generation starts — so the model always reads fresh state.
 *
 * Settings (global): inject.enabled, inject.depth, inject.header
 */

import { setExtensionPrompt, settingsRoot, saveSettings } from "./ctx.js";
import { buildBriefing } from "./briefing.js";
import { debug } from "./log.js";

const KEY = "chronicle-briefing";

export function injectSettings() {
  const root = settingsRoot();
  root.inject ??= {};
  root.inject.enabled ??= true;
  root.inject.depth ??= 1;      // messages from the bottom of the chat
  return root.inject;
}

export function saveInjectSettings(patch) {
  debug("saveInjectSettings", `patch=${JSON.stringify(patch)}`);
  Object.assign(injectSettings(), patch);
  saveSettings();
  refreshInjection();
}

/** Recompute the briefing and hand it to ST (or clear it). */
export function refreshInjection() {
  const cfg = injectSettings();
  const masterOn = settingsRoot().enabled ?? true;
  const text = (masterOn && cfg.enabled) ? buildBriefing() : "";
  debug("refreshInjection", `masterOn=${masterOn} enabled=${cfg.enabled} depth=${cfg.depth} len=${text.length}`);
  setExtensionPrompt(KEY, text, cfg.depth);
}

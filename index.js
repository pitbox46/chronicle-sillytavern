/**
 * CHRONICLE — index.js (extension entry point)
 * -----------------------------------------------------------
 * A flexible scene-memory tracker for SillyTavern.
 * The LLM shouldn't have to remember everything — Chronicle does.
 *
 * This file only wires things together. Logic lives in /src:
 *   src/ctx.js       — ALL SillyTavern API access (only file that touches ST)
 *   src/schema.js    — tracker types & defaults
 *   src/store.js     — state: chat metadata + presets
 *   src/rules.js     — generic rule primitives (dice, periodic, aging…)
 *   src/preset.js    — JSON preset definitions (load/export)
 *   src/generate.js  — batch/per-field generation + rule enforcement
 *   src/tools.js     — stealth tool registration (in-generation updates)
 *   src/inject.js    — briefing injection into the prompt
 *   src/briefing.js  — tracker/Codex briefing text
 *   src/codex.js     — permanent world/people registry
 *   src/bus.js       — event bus between UI modules
 *   src/ui/panel.js  — the tracker panel
 *   src/ui/cards.js  — per-type rendering & inline editing
 *   src/ui/dialog.js — add/edit tracker dialog
 *   src/ui/settingsTab.js — Extensions tab settings
 *   src/ui/codexPanel.js — Codex panel
 *   src/ui/briefingDialog.js — briefing preview dialog
 */

import { onEvent } from "./src/ctx.js";
import { mount, render } from "./src/ui/panel.js";
import { refreshInjection } from "./src/inject.js";
import { mountSettingsTab } from "./src/ui/settingsTab.js";
import { mountCodexStrip, render as renderCodex } from "./src/ui/codexPanel.js";
import { on, emit } from "./src/bus.js";
import { updateAll } from "./src/generate.js";
import { settingsRoot, ctx } from "./src/ctx.js";
import { markSeen } from "./src/store.js";
import { registerTools, toolsUsedThisTurn, toolCountThisTurn, resetToolsUsed } from "./src/tools.js";

(function boot() {
  // ST loads extensions when the app is mostly ready; mount directly,
  // then re-render whenever the chat context changes.
  try {
    mount();
    mountSettingsTab();
    mountCodexStrip();
  } catch (err) {
    console.error("[Chronicle] failed to mount:", err);
    return;
  }

  onEvent("APP_READY", () => { render(); refreshInjection(); registerTools(); });
  onEvent("CHAT_CHANGED", () => { render(); renderCodex(); refreshInjection(); registerTools(); });
  registerTools(); // boot: tools for the current chat's trackers
  let justGenerated = false;
  let generationSeq = 0;
  onEvent("GENERATION_STARTED", () => { refreshInjection(); justGenerated = true; generationSeq++; resetToolsUsed(); });
  on("changed", refreshInjection);                 // every edit updates the briefing
  refreshInjection();

  // The living world: after every AI reply, update the trackers
  // that have "AI can update" on — when the 🔁 switch is enabled.
  onEvent("MESSAGE_RECEIVED", () => {
    const root = settingsRoot();
    if (!(root.enabled ?? true) || !root.gen?.autoUpdate) return;
    // Only a freshly generated reply — never the opening greeting on chat load.
    if (!justGenerated) return;
    justGenerated = false;
    const chat = ctx().chat ?? [];
    const last = chat[chat.length - 1];
    if (!last || last.is_user || last.is_system || chat.length <= 1) return; // opening greeting only
    // Dedupe: only a brand-new AI reply increments ct and runs updates.
    if (!markSeen(last)) return;
    // MESSAGE_RECEIVED fires before runTools executes
    // (finalizeIntermediaryMessage emits it first), and no event
    // fires when stealth runTools finishes — so the batch decision
    // must wait for quiescence: keep polling while the tool
    // invocation count is still rising, and only decide once it
    // has been stable for 5 polls (1.5s). If no tool ever runs,
    // decide after 9s as before; if a new generation starts
    // mid-poll, abandon this decision (the new generation owns
    // the flag now).
    const seq = generationSeq;
    let polls = 0, lastCount = -1, quietPolls = 0;
    const poll = () => {
      if (generationSeq !== seq) return; // superseded by a new generation
      const count = toolCountThisTurn();
      if (count !== lastCount) { lastCount = count; quietPolls = 0; }
      else quietPolls++;
      if (toolsUsedThisTurn() && quietPolls >= 5) { resetToolsUsed(); return; }
      if (++polls >= 100) { // hard cap 30s: decide on whatever ran
        if (!toolsUsedThisTurn()) {
          console.log("[Chronicle] no tools invoked — running batch fallback");
          emit("run-gen", () => updateAll((label) => emit("gen-progress", label), true));
        } else resetToolsUsed();
        return;
      }
      if (polls >= 30 && !toolsUsedThisTurn()) {
        console.log("[Chronicle] no tools invoked — running batch fallback");
        emit("run-gen", () => updateAll((label) => emit("gen-progress", label), true));
        return;
      }
      setTimeout(poll, 300);
    };
    poll();
  });

  console.log("[Chronicle] ready.");
})();

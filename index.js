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
 *   src/helpers.js   — pure helpers shared by generate.js and tools.js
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
import { runToolBatch, editMessage } from "./src/generate.js";
import { settingsRoot, ctx } from "./src/ctx.js";
import { markSeen, trackers } from "./src/store.js";
import { registerTools, invokedTrackerIds, resetToolsUsed } from "./src/tools.js";
import { debug, error, chatPreview } from "./src/log.js";

(function boot() {
  // ST loads extensions when the app is mostly ready; mount directly,
  // then re-render whenever the chat context changes.
  debug("boot", "mounting panels");
  try {
    mount();
    mountSettingsTab();
    mountCodexStrip();
  } catch (err) {
    error("boot", err);
    return;
  }

  onEvent("APP_READY", () => { render(); refreshInjection(); registerTools(); });
  onEvent("CHAT_CHANGED", () => { render(); renderCodex(); refreshInjection(); registerTools(); });
  registerTools(); // boot: tools for the current chat's trackers
  let justGenerated = false;
  let generationSeq = 0;
  // batchSeq: the generationSeq of a tool-batch follow-up generation.
  // Its MESSAGE_RECEIVED (if the model wrote text) must not re-trigger
  // the batch; a deleted message leaves a stale seq, which the next
  // GENERATION_STARTED increments past — so no guard is needed there.
  let batchSeq = -1;
  let batchPending = false;
  // batchActive: true while a tool batch is running. MESSAGE_RECEIVED
  // fires for the batch's own follow-up generations (tool recursion
  // increments generationSeq without batchPending), so without this
  // guard the batch re-triggers itself and the writer's message is
  // dropped from the chat window.
  let batchActive = false;
  onEvent("GENERATION_STARTED", () => {
    debug("GENERATION_STARTED", `generationSeq=${generationSeq + 1} batchPending=${batchPending}`);
    refreshInjection(); justGenerated = true; generationSeq++; resetToolsUsed();
    if (batchPending) { debug("GENERATION_STARTED", `batchSeq=${generationSeq}`); batchSeq = generationSeq; batchPending = false; }
  });
  on("changed", refreshInjection);                 // every edit updates the briefing
  refreshInjection();

  // The living world: after every AI reply, update the trackers
  // that have "AI can update" on — when the 🔁 switch is enabled.
  onEvent("MESSAGE_RECEIVED", () => {
    debug("MESSAGE_RECEIVED", `batchActive=${batchActive} batchPending=${batchPending} generationSeq=${generationSeq} batchSeq=${batchSeq} justGenerated=${justGenerated}`);
    const root = settingsRoot();
    if (!(root.enabled ?? true) || !root.gen?.autoUpdate) { debug("MESSAGE_RECEIVED", "skipped: Chronicle disabled or auto-update off"); return; }
    if (batchActive) { debug("MESSAGE_RECEIVED", "skipped: inside tool batch"); return; } // inside a tool batch — not a real reply
    // Only a freshly generated reply — never the opening greeting on chat load.
    if (!justGenerated) { debug("MESSAGE_RECEIVED", "skipped: justGenerated=false"); return; }
    justGenerated = false;
    const chat = ctx().chat ?? [];
    const last = chat[chat.length - 1];
    debug("MESSAGE_RECEIVED", `chat=${chatPreview(chat)} last=${last?.name} is_user=${last?.is_user} is_system=${last?.is_system} len=${chat.length}`);
    if (!last || last.is_user || last.is_system || chat.length <= 1) { debug("MESSAGE_RECEIVED", "skipped: opening greeting / non-AI message"); return; } // opening greeting only
    // Tool-batch follow-up, not a real reply: never count it (ct) or re-run.
    if (generationSeq === batchSeq) { debug("MESSAGE_RECEIVED", "skipped: tool-batch follow-up"); batchSeq = -1; return; }
    // Dedupe: only a brand-new AI reply increments ct and runs updates.
    if (!markSeen(last)) { debug("MESSAGE_RECEIVED", "skipped: duplicate message"); return; }
    // The main generation no longer calls tools — a separate tool
    // batch prompt runs now, listing only trackers not already
    // invoked this turn (partial-fill).
    const invoked = new Set(invokedTrackerIds());
    resetToolsUsed();
    // Editor always runs (when enabled); the tool batch only when
    // some tracker still needs invoking.
    const needBatch = trackers().some((t) => t.aiCanUpdate && !invoked.has(t.id));
    debug("MESSAGE_RECEIVED", `needBatch=${needBatch} invoked=${invoked.size} trackers=${trackers().length}`);
    emit("run-gen", async () => {
      debug("run-gen", "editMessage start");
      await editMessage((label) => emit("gen-progress", label));
      debug("run-gen", `editMessage done, needBatch=${needBatch}`);
      if (!needBatch) return; // all invoked
      batchPending = true;
      batchActive = true;
      debug("run-gen", "runToolBatch start");
      await runToolBatch((label) => emit("gen-progress", label), true, invoked);
      batchActive = false;
      debug("run-gen", "runToolBatch done");
    });
  });

  console.log("[Chronicle] ready.");
})();

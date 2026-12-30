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
import { runToolBatch, editMessage } from "./src/generate.js";
import { settingsRoot, ctx } from "./src/ctx.js";
import { markSeen, trackers } from "./src/store.js";
import { registerTools, invokedTrackerIds, resetToolsUsed } from "./src/tools.js";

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
  // batchSeq: the generationSeq of a tool-batch follow-up generation.
  // Its MESSAGE_RECEIVED (if the model wrote text) must not re-trigger
  // the batch; a deleted message leaves a stale seq, which the next
  // GENERATION_STARTED increments past — so no guard is needed there.
  let batchSeq = -1;
  let batchPending = false;
  // Main reply thinking budget (gen.mainThinkingBudget, default 1024):
  // applied only to a plain "normal" generation (no quiet_prompt,
  // no depth — editor/tracker calls are excluded), restored when the
  // generation finishes. Agent calls carry their own budgets.
  let mainBudgetPrev, mainBudgetPending = false;
  const applyMainBudget = (type, options, dryRun) => {
    if (dryRun || type !== "normal" || options?.quiet_prompt || options?.depth) return;
    const budget = Number(settingsRoot().gen?.mainThinkingBudget) || 0;
    if (!budget) return;
    const s = ctx().chatCompletionSettings;
    if (!s || s.chat_completion_source !== "custom") return;
    mainBudgetPrev = s.custom_include_body;
    const base = String(mainBudgetPrev ?? "").split("\n")
      .filter(l => !l.startsWith("thinking_budget_tokens:")).join("\n");
    s.custom_include_body = base ? `${base}\nthinking_budget_tokens: ${budget}` : `thinking_budget_tokens: ${budget}`;
    mainBudgetPending = true;
  };
  const restoreMainBudget = () => {
    if (!mainBudgetPending) return;
    mainBudgetPending = false;
    const s = ctx().chatCompletionSettings;
    if (s) s.custom_include_body = mainBudgetPrev;
  };
  onEvent("GENERATION_STARTED", (type, options, dryRun) => {
    applyMainBudget(type, options, dryRun);
    refreshInjection(); justGenerated = true; generationSeq++; resetToolsUsed();
    if (batchPending) { batchSeq = generationSeq; batchPending = false; }
  });
  onEvent("GENERATION_STOPPED", restoreMainBudget);
  on("changed", refreshInjection);                 // every edit updates the briefing
  refreshInjection();

  // The living world: after every AI reply, update the trackers
  // that have "AI can update" on — when the 🔁 switch is enabled.
  onEvent("MESSAGE_RECEIVED", () => {
    restoreMainBudget();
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
    if (generationSeq === batchSeq) { batchSeq = -1; return; } // tool-batch follow-up, not a real reply
    // The main generation no longer calls tools — a separate tool
    // batch prompt runs now, listing only trackers not already
    // invoked this turn (partial-fill).
    const invoked = new Set(invokedTrackerIds());
    resetToolsUsed();
    // Editor always runs (when enabled); the tool batch only when
    // some tracker still needs invoking.
    const needBatch = trackers().some((t) => t.aiCanUpdate && !invoked.has(t.id));
    console.log(`[Chronicle] running editor${needBatch ? " + tool batch" : ""} (${invoked.size} already invoked)`);
    emit("run-gen", async () => {
      await editMessage((label) => emit("gen-progress", label));
      if (!needBatch) return; // all invoked
      batchPending = true;
      await runToolBatch((label) => emit("gen-progress", label), true, invoked);
    });
  });

  console.log("[Chronicle] ready.");
})();

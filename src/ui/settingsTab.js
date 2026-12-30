/**
 * CHRONICLE — src/ui/settingsTab.js
 * -----------------------------------------------------------
 * The small block inside SillyTavern's Extensions tab:
 * master enable/disable, panel width, context depth for
 * generation. Uses ST's own inline-drawer markup so it looks
 * and folds like every other extension.
 */

import { settingsRoot, saveSettings } from "../ctx.js";
import { refreshInjection } from "../inject.js";
import { emit } from "../bus.js";

export function genSettings() {
  const root = settingsRoot();
  root.enabled ??= true;
  root.panelWidth ??= 380;
  root.gen ??= {};
  root.gen.contextMessages ??= 6;
  root.gen.autoUpdate ??= false;
  root.gen.reasoningEffort ??= "auto"; // auto | low | high | max | none
  root.gen.mainThinkingBudget ??= 1024;  // main reply: thinking_budget_tokens cap (0 = no cap)
  root.gen.editorThinkingBudget ??= 256; // editor agent: thinking_budget_tokens cap (0 = no cap)
  root.gen.trackerThinkingBudget ??= 1024; // tracker agent: thinking_budget_tokens cap (0 = no cap)
  root.gen.agentUseOwnBody ??= false;  // false = inherit connection profile's custom_include_body
  root.gen.agentCustomIncludeBody ??= ""; // YAML, same shape as the connections tab's custom_include_body
  root.gen.editorEnabled ??= false;      // editor agent: rewrite AI replies (LLMisms / banned words)
  root.gen.editorUseOwnBody ??= false;  // false = inherit connection profile's custom_include_body
  root.gen.editorCustomIncludeBody ??= ""; // YAML, separate from the tracker agent's body
  root.gen.editorPrompt ??= "";         // "" = default editor prompt
  root.uiScale ??= 13;
  root.accentColor ??= "";   // "" = follow the SillyTavern theme
  return root;
}

/** Apply (or clear) the custom accent color for all Chronicle UI. */
export function applyAccent(color) {
  if (color) document.documentElement.style.setProperty("--chr-accent", color);
  else document.documentElement.style.removeProperty("--chr-accent");
}

export function mountSettingsTab() {
  const host =
    document.getElementById("extensions_settings2") ||
    document.getElementById("extensions_settings");
  if (!host) return;

  const cfg = genSettings();
  applyAccent(cfg.accentColor);
  const wrap = document.createElement("div");
  wrap.innerHTML = `
    <div class="chronicle-settings">
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>📜 Chronicle</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          <label class="checkbox_label">
            <input type="checkbox" id="chr-enabled" ${cfg.enabled ? "checked" : ""}>
            <span>Enable Chronicle</span>
          </label>
          <label class="chr-settings-row">
            <span>Panel width (px)</span>
            <input type="number" id="chr-width" class="text_pole" min="260" max="700" step="10" value="${cfg.panelWidth}">
          </label>
          <label class="chr-settings-row">
            <span>Messages sent to AI when updating trackers</span>
            <input type="number" id="chr-ctx-msgs" class="text_pole" min="1" max="30" value="${cfg.gen.contextMessages}">
          </label>
          <label class="checkbox_label">
            <input type="checkbox" id="chr-auto-update" ${cfg.gen.autoUpdate ? "checked" : ""}>
            <span>Auto-update trackers after every AI reply <small>(only trackers with "AI can update" on)</small></span>
          </label>
          <label class="chr-settings-row">
            <span>Accent color <small>(buttons, bars, highlights)</small></span>
            <span>
              <input type="color" id="chr-accent" value="${cfg.accentColor || "#e2a04e"}">
              <span class="menu_button" id="chr-accent-reset" title="Follow the SillyTavern theme again" style="padding:2px 8px;">Reset</span>
            </span>
          </label>
          <label class="chr-settings-row">
            <span>Panel text size (px)</span>
            <input type="number" id="chr-scale" class="text_pole" min="10" max="20" value="${cfg.uiScale}">
          </label>
          <label class="chr-settings-row" style="align-items:flex-start;flex-direction:column;">
            <span>Tracker generation instructions <small>(tune per model; leave as-is if unsure)</small></span>
            <textarea id="chr-gen-prompt" class="text_pole" rows="4" style="width:100%;"></textarea>
          </label>
          <label class="checkbox_label">
            <input type="checkbox" id="chr-use-instruct">
            <span>Wrap tracker calls in the active Instruct template <small>(try if a model answers poorly in plain mode)</small></span>
          </label>
          <label class="chr-settings-row">
            <span>Thinking budgets <small>(thinking_budget_tokens caps; 0 = no cap — main reply is capped before agents run)</small></span>
            <span style="display:flex;gap:6px;">
              <input type="number" id="chr-main-budget" class="text_pole" min="0" step="16" title="Main reply" value="${cfg.gen.mainThinkingBudget ?? 1024}">
              <input type="number" id="chr-editor-budget" class="text_pole" min="0" step="16" title="Editor" value="${cfg.gen.editorThinkingBudget ?? 256}">
              <input type="number" id="chr-tracker-budget" class="text_pole" min="0" step="16" title="Tracker" value="${cfg.gen.trackerThinkingBudget ?? 1024}">
            </span>
          </label>
          <label class="chr-settings-row">
            <span>Reasoning effort for tracker calls <small>(applies to Chronicle calls only)</small></span>
            <select id="chr-reasoning-effort" class="text_pole">
              <option value="auto" ${cfg.gen.reasoningEffort === "auto" ? "selected" : ""}>Auto</option>
              <option value="low" ${cfg.gen.reasoningEffort === "low" ? "selected" : ""}>Low</option>
              <option value="high" ${cfg.gen.reasoningEffort === "high" ? "selected" : ""}>High</option>
              <option value="max" ${cfg.gen.reasoningEffort === "max" ? "selected" : ""}>Max</option>
              <option value="none" ${cfg.gen.reasoningEffort === "none" ? "selected" : ""}>Off</option>
            </select>
          </label>
          <label class="checkbox_label">
            <input type="checkbox" id="chr-agent-own-body" ${cfg.gen.agentUseOwnBody ? "checked" : ""}>
            <span>Agent uses its own custom_include_body <small>(off = inherit the connection profile's custom_include_body)</small></span>
          </label>
          <label class="chr-settings-row" style="align-items:flex-start;flex-direction:column;">
            <span>Agent custom_include_body <small>(YAML, same as the connections tab; applied to agent calls only — main chat keeps its own)</small></span>
            <textarea id="chr-agent-body" class="text_pole" rows="4" style="width:100%;" ${cfg.gen.agentUseOwnBody ? "" : "disabled"}>${cfg.gen.agentCustomIncludeBody ?? ""}</textarea>
          </label>
          <label class="checkbox_label">
            <input type="checkbox" id="chr-editor-enabled" ${cfg.gen.editorEnabled ? "checked" : ""}>
            <span>Editor agent <small>(rewrites each AI reply — removes LLMisms and banned words — before tool calls)</small></span>
          </label>
          <label class="chr-settings-row" style="align-items:flex-start;flex-direction:column;">
            <span>Editor prompt <small>(your own instructions for the editor agent; leave blank for the default)</small></span>
            <textarea id="chr-editor-prompt" class="text_pole" rows="4" style="width:100%;"></textarea>
          </label>
          <label class="checkbox_label">
            <input type="checkbox" id="chr-editor-own-body" ${cfg.gen.editorUseOwnBody ? "checked" : ""}>
            <span>Editor uses its own custom_include_body <small>(off = inherit the connection profile's custom_include_body)</small></span>
          </label>
          <label class="chr-settings-row" style="align-items:flex-start;flex-direction:column;">
            <span>Editor custom_include_body <small>(YAML, separate from the tracker agent's body; applied to editor calls only)</small></span>
            <textarea id="chr-editor-body" class="text_pole" rows="4" style="width:100%;" ${cfg.gen.editorUseOwnBody ? "" : "disabled"}>${cfg.gen.editorCustomIncludeBody ?? ""}</textarea>
          </label>
          <small>Open the panel from the wand menu next to the message box, or with the button below.</small>
          <div class="menu_button" id="chr-open-panel" style="margin-top:6px;">Open Chronicle panel</div>
          <div class="menu_button" id="chr-open-codex" style="margin-top:6px;">Open Codex panel</div>
          <div class="menu_button" id="chr-load-file" style="margin-top:6px;">Load preset from file…</div>
          <input type="file" id="chr-preset-file" accept=".json" hidden>
          <div class="menu_button" id="chr-export-preset" style="margin-top:6px;">Export current preset as JSON</div>
        </div>
      </div>
    </div>`;
  host.appendChild(wrap);

  wrap.querySelector("#chr-enabled").addEventListener("change", (e) => {
    genSettings().enabled = e.target.checked;
    saveSettings();
    refreshInjection();
    emit("enabled-changed", e.target.checked);
  });
  wrap.querySelector("#chr-width").addEventListener("change", (e) => {
    genSettings().panelWidth = Math.max(260, Math.min(700, parseInt(e.target.value, 10) || 380));
    saveSettings();
    emit("width-changed", genSettings().panelWidth);
  });
  wrap.querySelector("#chr-ctx-msgs").addEventListener("change", (e) => {
    genSettings().gen.contextMessages = Math.max(1, Math.min(30, parseInt(e.target.value, 10) || 6));
    saveSettings();
  });
  // Generation prompt + instruct toggle
  import("../generate.js").then(({ DEFAULT_GEN_PROMPT }) => {
    const ta = wrap.querySelector("#chr-gen-prompt");
    ta.value = cfg.gen.systemPrompt || DEFAULT_GEN_PROMPT;
    ta.addEventListener("change", () => {
      genSettings().gen.systemPrompt = ta.value.trim();
      saveSettings();
    });
  });
  const instr = wrap.querySelector("#chr-use-instruct");
  instr.checked = !!cfg.gen.useInstruct;
  instr.addEventListener("change", (e) => {
    genSettings().gen.useInstruct = e.target.checked;
    saveSettings();
  });

  wrap.querySelector("#chr-auto-update").addEventListener("change", (e) => {
    genSettings().gen.autoUpdate = e.target.checked;
    saveSettings();
  });
  wrap.querySelector("#chr-reasoning-effort").addEventListener("change", (e) => {
    genSettings().gen.reasoningEffort = e.target.value;
    saveSettings();
  });
  for (const [id, key] of [["chr-main-budget", "mainThinkingBudget"], ["chr-editor-budget", "editorThinkingBudget"], ["chr-tracker-budget", "trackerThinkingBudget"]]) {
    wrap.querySelector(`#${id}`).addEventListener("change", (e) => {
      genSettings().gen[key] = Math.max(0, parseInt(e.target.value, 10) || 0);
      saveSettings();
    });
  }
  wrap.querySelector("#chr-agent-own-body").addEventListener("change", (e) => {
    genSettings().gen.agentUseOwnBody = e.target.checked;
    saveSettings();
    wrap.querySelector("#chr-agent-body").disabled = !e.target.checked;
  });
  wrap.querySelector("#chr-agent-body").addEventListener("change", (e) => {
    genSettings().gen.agentCustomIncludeBody = e.target.value;
    saveSettings();
  });
  // Editor agent
  import("../generate.js").then(({ DEFAULT_EDITOR_PROMPT }) => {
    const ta = wrap.querySelector("#chr-editor-prompt");
    ta.value = cfg.gen.editorPrompt || DEFAULT_EDITOR_PROMPT;
    ta.addEventListener("change", () => {
      genSettings().gen.editorPrompt = ta.value.trim();
      saveSettings();
    });
  });
  wrap.querySelector("#chr-editor-enabled").addEventListener("change", (e) => {
    genSettings().gen.editorEnabled = e.target.checked;
    saveSettings();
  });
  wrap.querySelector("#chr-editor-own-body").addEventListener("change", (e) => {
    genSettings().gen.editorUseOwnBody = e.target.checked;
    saveSettings();
    wrap.querySelector("#chr-editor-body").disabled = !e.target.checked;
  });
  wrap.querySelector("#chr-editor-body").addEventListener("change", (e) => {
    genSettings().gen.editorCustomIncludeBody = e.target.value;
    saveSettings();
  });
  wrap.querySelector("#chr-scale").addEventListener("change", (e) => {
    genSettings().uiScale = Math.max(10, Math.min(20, parseInt(e.target.value, 10) || 13));
    saveSettings();
    emit("scale-changed", genSettings().uiScale);
  });

  wrap.querySelector("#chr-accent").addEventListener("input", (e) => {
    genSettings().accentColor = e.target.value;
    saveSettings();
    applyAccent(e.target.value);
  });
  wrap.querySelector("#chr-accent-reset").addEventListener("click", () => {
    genSettings().accentColor = "";
    saveSettings();
    applyAccent("");
    wrap.querySelector("#chr-accent").value = "#e2a04e";
  });

  wrap.querySelector("#chr-open-panel").addEventListener("click", () => emit("open-panel"));
  wrap.querySelector("#chr-open-codex").addEventListener("click", () => emit("open-codex"));
  // File import, like SillyTavern's own preset import: the button
  // triggers the hidden file input, then the file is parsed as JSON.
  wrap.querySelector("#chr-load-file").addEventListener("click", () => {
    wrap.querySelector("#chr-preset-file").click();
  });
  wrap.querySelector("#chr-preset-file").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = null;
    if (!file) return;
    try {
      const text = await file.text();
      const def = JSON.parse(text);
      if (!Array.isArray(def?.trackers)) {
        throw new Error("Not a Chronicle preset definition (needs a trackers array)");
      }
      const { loadPresetDefinition } = await import("../preset.js");
      if (!loadPresetDefinition(def)) {
        throw new Error("Preset load failed (no chat open?)");
      }
      refreshInjection();
      emit("changed");
      const { registerTools } = await import("../tools.js");
      registerTools();
      const { render } = await import("./panel.js");
      render();
    } catch (err) {
      console.error("[Chronicle] file import failed:", err);
      alert(`Preset import failed: ${err.message}`);
    }
  });
  wrap.querySelector("#chr-export-preset").addEventListener("click", () => {
    import("../preset.js").then(({ exportPreset }) => {
      const json = exportPreset();
      if (navigator.clipboard?.writeText) navigator.clipboard.writeText(json).catch(() => {});
      console.log("[Chronicle] exported preset:\n" + json);
    });
  });
}

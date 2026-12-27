/**
 * CHRONICLE — src/ctx.js
 * -----------------------------------------------------------
 * The ONLY file allowed to touch SillyTavern's APIs.
 * Everything goes through SillyTavern.getContext() — the stable,
 * officially supported interface — with defensive fallbacks, so
 * ST updates don't break us. If an ST update ever changes
 * something, this is the only file to fix.
 */

/** The live SillyTavern context. */
export function ctx() {
  return SillyTavern.getContext();
}

/**
 * Run fn() with Chronicle's generation params temporarily applied to
 * the chat-completion settings (exposed via getContext as
 * chatCompletionSettings), then restore. Only the Chronicle calls
 * see them — the user's main generation settings are untouched.
 * - reasoning_effort: ST's global field, read at request time.
 * - thinking_budget_tokens (llama.cpp): injected as an include_body
 *   YAML line for the current source (custom_include_body for the
 *   Custom source, additional_parameters[source] otherwise).
 */
export async function withGenerationParams(fn) {
  const c = ctx();
  const s = c.chatCompletionSettings ?? null;
  if (!s) return fn();
  const gen = settingsRoot().gen ?? {};
  const budget = Number(gen.thinkingBudget) || 0;
  const effort = gen.reasoningEffort || "auto";
  const source = s.chat_completion_source;
  const prevEffort = s.reasoning_effort;
  let prevCustom, prevAdditional, prevSourceEntry;
  if (budget > 0) {
    if (source === "custom") {
      prevCustom = s.custom_include_body;
      const line = `thinking_budget_tokens: ${budget}`;
      if (!String(prevCustom ?? "").includes("thinking_budget_tokens")) {
        s.custom_include_body = prevCustom ? `${prevCustom}\n${line}` : line;
      }
    } else if (source) {
      prevAdditional = s.additional_parameters;
      prevSourceEntry = prevAdditional?.[source];
      const entry = { ...(prevSourceEntry ?? {}) };
      const line = `thinking_budget_tokens: ${budget}`;
      if (!String(entry.include_body ?? "").includes("thinking_budget_tokens")) {
        entry.include_body = entry.include_body ? `${entry.include_body}\n${line}` : line;
      }
      s.additional_parameters = { ...(prevAdditional ?? {}), [source]: entry };
    }
  }
  s.reasoning_effort = effort;
  try {
    return await fn();
  } finally {
    s.reasoning_effort = prevEffort;
    if (budget > 0) {
      if (source === "custom") s.custom_include_body = prevCustom;
      else if (source) s.additional_parameters = prevAdditional;
    }
  }
}

/** Chat metadata object — where per-chat Chronicle state lives. */
export function chatMeta() {
  const c = ctx();
  return c.chatMetadata ?? c.chat_metadata ?? null;
}

/** Persist chat metadata (debounced by ST). */
export function saveChatMeta() {
  const c = ctx();
  (c.saveMetadataDebounced ?? c.saveMetadata)?.call(c);
}

/** Global extension settings object (shared across chats). */
export function settingsRoot() {
  const c = ctx();
  const root = c.extensionSettings ?? c.extension_settings;
  if (!root.chronicle) root.chronicle = {};
  return root.chronicle;
}

/** Persist global settings (debounced by ST). */
export function saveSettings() {
  ctx().saveSettingsDebounced?.();
}

/** Subscribe to an ST event by name, tolerating naming differences. */
export function onEvent(name, handler) {
  const c = ctx();
  const types = c.eventTypes ?? c.event_types ?? {};
  const key = types[name] ?? name;
  c.eventSource?.on?.(key, handler);
}

/** Current chat id (null when no chat is open). */
export function chatId() {
  const c = ctx();
  return c.chatId ?? c.getCurrentChatId?.() ?? null;
}

/**
 * Inject text into the prompt at IN_CHAT position, system role.
 * Wraps ST's setExtensionPrompt with defensive constant lookup:
 * extension_prompt_types.IN_CHAT is 1 in every known ST version,
 * but we read it from context when available.
 */
export function setExtensionPrompt(key, text, depth = 1) {
  const c = ctx();
  const types = c.extensionPromptTypes ?? c.extension_prompt_types ?? { IN_CHAT: 1 };
  const roles = c.extensionPromptRoles ?? c.extension_prompt_roles ?? { SYSTEM: 0 };
  try {
    c.setExtensionPrompt?.(key, text ?? "", types.IN_CHAT ?? 1, depth, false, roles.SYSTEM ?? 0);
  } catch (err) {
    console.error("[Chronicle] setExtensionPrompt failed:", err);
  }
}

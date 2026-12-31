/**
 * CHRONICLE — src/ctx.js
 * -----------------------------------------------------------
 * The ONLY file allowed to touch SillyTavern's APIs.
 * Everything goes through SillyTavern.getContext() — the stable,
 * officially supported interface — with defensive fallbacks, so
 * ST updates don't break us. If an ST update ever changes
 * something, this is the only file to fix.
 */

import { debug, error } from "./log.js";

/** The live SillyTavern context. */
export function ctx() {
  const c = SillyTavern.getContext();
  debug("ctx", "chat=" + (Array.isArray(c?.chat) ? `chat[${c.chat.length}]` : "no chat"),
    "chatId=" + (c?.chatId ?? c?.chat_id ?? "?"), "name1=" + (c?.name1 ?? "?"));
  return c;
}

/**
 * Run fn() with the agent's request body applied for this call only, then
 * restore. The agent's body is either Chronicle's own custom_include_body
 * (gen.agentUseOwnBody, replacing the connection profile's body) or the
 * connection profile's body inherited as-is — no API-specific lines are
 * injected; anything provider-specific (id_slot, thinking_budget_tokens,
 * …) is defined in the body itself. reasoning_effort is ST's global
 * field, read at request time.
 */
export async function withAgentBody(fn, { useOwnBody, bodyText } = {}) {
  const c = ctx();
  const s = c.chatCompletionSettings ?? null;
  if (!s) { debug("withAgentBody", "no chatCompletionSettings — calling fn() directly"); return fn(); }
  const gen = settingsRoot().gen ?? {};
  const effort = gen.reasoningEffort || "auto";
  const source = s.chat_completion_source;
  debug("withAgentBody", `source=${source} useOwnBody=${useOwnBody ?? gen.agentUseOwnBody} effort=${effort} prevEffort=${s.reasoning_effort}`);
  const prevEffort = s.reasoning_effort;
  const own = useOwnBody ?? gen.agentUseOwnBody;
  const text = bodyText ?? gen.agentCustomIncludeBody;
  let prevCustom, prevAdditional;
  if (source === "custom") {
    prevCustom = s.custom_include_body;
  } else if (source) {
    prevAdditional = s.additional_parameters;
  }
  if (source && own) {
    if (source === "custom") s.custom_include_body = String(text ?? "");
    else {
      const entry = { ...(prevAdditional?.[source] ?? {}) };
      entry.include_body = String(text ?? "");
      s.additional_parameters = { ...(prevAdditional ?? {}), [source]: entry };
    }
  }
  s.reasoning_effort = effort;
  try {
    return await fn();
  } finally {
    s.reasoning_effort = prevEffort;
    if (source === "custom") s.custom_include_body = prevCustom;
    else if (source) s.additional_parameters = prevAdditional;
    debug("withAgentBody", "restored reasoning_effort and request body");
  }
}

/** Chat metadata object — where per-chat Chronicle state lives. */
export function chatMeta() {
  const c = ctx();
  const meta = c.chatMetadata ?? c.chat_metadata ?? null;
  debug("chatMeta", meta ? `keys=${Object.keys(meta).join(",")}` : "no chat metadata");
  return meta;
}

/** Persist chat metadata (debounced by ST). */
export function saveChatMeta() {
  const c = ctx();
  debug("saveChatMeta", `via=${c.saveMetadataDebounced ? "saveMetadataDebounced" : c.saveMetadata ? "saveMetadata" : "none"}`);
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
  debug("saveSettings", "persisting global settings");
  ctx().saveSettingsDebounced?.();
}

/** Subscribe to an ST event by name, tolerating naming differences. */
export function onEvent(name, handler) {
  const c = ctx();
  const types = c.eventTypes ?? c.event_types ?? {};
  const key = types[name] ?? name;
  debug("onEvent", `${name} -> ${key}`);
  c.eventSource?.on?.(key, handler);
}

/** Subscribe to an ST event and return an unsubscribe function.
 *  Call the returned function to remove the listener (e.g. in a
 *  finally block, or from inside the handler for one-shot use). */
export function subscribeOnce(name, handler) {
  const c = ctx();
  const types = c.eventTypes ?? c.event_types ?? {};
  const key = types[name] ?? name;
  debug("subscribeOnce", `${name} -> ${key}`);
  c.eventSource?.on?.(key, handler);
  return () => { debug("subscribeOnce:unsubscribe", `${name} -> ${key}`); c.eventSource?.removeListener?.(key, handler); };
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
  debug("setExtensionPrompt", `key=${key} depth=${depth} len=${String(text ?? "").length}`);
  try {
    c.setExtensionPrompt?.(key, text ?? "", types.IN_CHAT ?? 1, depth, false, roles.SYSTEM ?? 0);
  } catch (err) {
    error("setExtensionPrompt", err);
  }
}

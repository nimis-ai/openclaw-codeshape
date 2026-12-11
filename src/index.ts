import {
  buildJsonPluginConfigSchema,
  definePluginEntry,
} from "openclaw/plugin-sdk/plugin-entry";
import { registerCodeshapePlugin } from "./plugin.ts";
import { CODESHAPE_CONFIG_JSON_SCHEMA } from "./schema.ts";
import { PLUGIN_ID } from "./types.ts";

export { parsePluginConfig, resolveEffectiveSettings } from "./config.ts";
export {
  CodeshapeEngineError,
  CodeshapeTimeoutError,
  SubprocessCodeshapeEngine,
  resolveCodeshapeBinary,
} from "./engine.ts";
export { createReplyPayloadSendingHandler } from "./hook.ts";
export {
  hasUnclosedCodeFence,
  hasUnclosedDetailsTag,
  hasUnprotectedAudioAsVoiceDirective,
  maskInlineTokens,
  restoreInlineTokens,
  segmentMarkdown,
  shapeMarkdown,
} from "./pipeline.ts";
export { registerCodeshapePlugin, REPLY_PAYLOAD_HOOK_PRIORITY } from "./plugin.ts";
export { ReplayGuard, sha256Hex } from "./replay-guard.ts";
export { CODESHAPE_CONFIG_JSON_SCHEMA } from "./schema.ts";
export { CodeshapeSessionStore } from "./session.ts";
export type {
  BlockSegment,
  ChannelOverride,
  CodeshapeEngine,
  CodeshapePluginConfig,
  EffectiveSettings,
  EnablementSource,
  InlineMaskResult,
  LayoutMode,
  LineRecord,
  MaskedToken,
  PayloadKind,
  SessionOverride,
  ShapeOptions,
} from "./types.ts";

export default definePluginEntry({
  id: PLUGIN_ID,
  name: "Codeshape Formatter",
  description:
    "Deterministically formats outbound agent reply prose with the Zig codeshape clause-aware layout engine while preserving code blocks, tables, and OpenClaw rich-output syntax.",
  configSchema: () =>
    buildJsonPluginConfigSchema(CODESHAPE_CONFIG_JSON_SCHEMA, {
      cacheKey: "codeshape:config-schema",
    }),
  register(api) {
    registerCodeshapePlugin(api);
  },
});

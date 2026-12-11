import type {
  OpenClawPluginCommandDefinition,
  PluginCommandContext,
  PluginCommandResult,
} from "openclaw/plugin-sdk/plugin-entry";
import { parseLayoutMode, parseWidth, resolveEffectiveSettings } from "./config.ts";
import type { CodeshapeSessionStore, SessionMutationResult } from "./session.ts";
import {
  LAYOUT_MODES,
  MAX_WIDTH,
  MIN_WIDTH,
  type CodeshapePluginConfig,
  type SessionOverride,
} from "./types.ts";

const USAGE_TEXT = [
  "Usage: /codeshape [on|off|status|reset|layout <mode>|width <cols>]",
  `Layouts: ${LAYOUT_MODES.join(", ")}`,
  `Width: integer ${MIN_WIDTH}–${MAX_WIDTH}`,
].join("\n");

function formatOverrideSummary(override: SessionOverride | undefined): string {
  if (!override) {
    return "none";
  }
  const parts: string[] = [];
  if (override.enabled !== undefined) {
    parts.push(`enabled=${override.enabled ? "on" : "off"}`);
  }
  if (override.layout !== undefined) {
    parts.push(`layout=${override.layout}`);
  }
  if (override.width !== undefined) {
    parts.push(`width=${override.width}`);
  }
  return parts.length > 0 ? parts.join(", ") : "none";
}

function formatMutationError(result: Extract<SessionMutationResult, { ok: false }>): string {
  switch (result.reason) {
    case "missing_session_key":
      return "Codeshape session overrides require an active session context. Global config was not modified.";
    case "session_not_found":
      return "Unable to save codeshape session override: session entry not found.";
    case "store_error":
      return "Unable to save codeshape session override due to a session store error.";
  }
}

export function createCodeshapeCommand(
  config: CodeshapePluginConfig,
  sessionStore: CodeshapeSessionStore,
): OpenClawPluginCommandDefinition {
  return {
    name: "codeshape",
    description: "Toggle or configure codeshape prose formatting for this session.",
    acceptsArgs: true,
    requireAuth: true,
    async handler(ctx: PluginCommandContext): Promise<PluginCommandResult> {
      if (!ctx.isAuthorizedSender) {
        return {
          text: "Unauthorized: /codeshape requires an authorized sender.",
        };
      }

      // Capture live owner assertion before awaiting any store operations.
      const assertOwnerCurrent = ctx.assertOwnerCurrent;
      const channel = ctx.channelId ?? ctx.channel;
      const rawArgs = ctx.args?.trim() ?? "";
      const tokens = rawArgs.length > 0 ? rawArgs.split(/\s+/) : [];
      const subcommand = (tokens[0] ?? "status").toLowerCase();

      if (subcommand === "help") {
        return { text: USAGE_TEXT };
      }

      if (subcommand === "status") {
        if (tokens.length > 1) {
          return { text: `Unexpected arguments for /codeshape status.\n${USAGE_TEXT}` };
        }
        const sessionOverride = await sessionStore.getOverride({
          agentId: ctx.agentId,
          sessionKey: ctx.sessionKey,
        });
        const effective = resolveEffectiveSettings(config, channel, sessionOverride);
        const lines = [
          `Codeshape: ${effective.enabled ? "on" : "off"} (source: ${effective.enabledSource})`,
          `Layout: ${effective.layout} | Width: ${effective.width} | Kinds: ${config.kinds.join(", ") || "none"}`,
          `Session override: ${formatOverrideSummary(sessionOverride)}`,
        ];
        return { text: lines.join("\n") };
      }

      if (subcommand === "on" || subcommand === "off") {
        if (tokens.length > 1) {
          return { text: `Unexpected arguments for /codeshape ${subcommand}.\n${USAGE_TEXT}` };
        }
        const enabled = subcommand === "on";
        const result = await sessionStore.updateOverride({
          agentId: ctx.agentId,
          sessionKey: ctx.sessionKey,
          assertCurrent: assertOwnerCurrent,
          patch: { enabled },
        });
        if (!result.ok) {
          return { text: formatMutationError(result) };
        }
        const effective = resolveEffectiveSettings(config, channel, result.override);
        return {
          text: enabled
            ? `Codeshape enabled for this session (layout: ${effective.layout}, width: ${effective.width}).`
            : "Codeshape disabled for this session.",
        };
      }

      if (subcommand === "reset") {
        if (tokens.length > 1) {
          return { text: `Unexpected arguments for /codeshape reset.\n${USAGE_TEXT}` };
        }
        const result = await sessionStore.clearOverride({
          agentId: ctx.agentId,
          sessionKey: ctx.sessionKey,
          assertCurrent: assertOwnerCurrent,
        });
        if (!result.ok) {
          return { text: formatMutationError(result) };
        }
        const effective = resolveEffectiveSettings(config, channel, undefined);
        return {
          text: `Codeshape session overrides cleared. Effective: ${effective.enabled ? "on" : "off"} (source: ${effective.enabledSource}, layout: ${effective.layout}, width: ${effective.width}).`,
        };
      }

      if (subcommand === "layout") {
        if (tokens.length !== 2) {
          return { text: `Expected a single layout mode (${LAYOUT_MODES.join(", ")}).\n${USAGE_TEXT}` };
        }
        const layout = parseLayoutMode(tokens[1]);
        if (!layout) {
          return {
            text: `Invalid layout '${tokens[1]}'. Valid layouts: ${LAYOUT_MODES.join(", ")}.`,
          };
        }
        const result = await sessionStore.updateOverride({
          agentId: ctx.agentId,
          sessionKey: ctx.sessionKey,
          assertCurrent: assertOwnerCurrent,
          patch: { layout },
        });
        if (!result.ok) {
          return { text: formatMutationError(result) };
        }
        const effective = resolveEffectiveSettings(config, channel, result.override);
        const stateNote = effective.enabled
          ? `active (width: ${effective.width})`
          : "currently off; run /codeshape on to enable";
        return {
          text: `Codeshape layout set to ${layout} for this session (${stateNote}).`,
        };
      }

      if (subcommand === "width") {
        if (tokens.length !== 2) {
          return { text: `Expected an integer width between ${MIN_WIDTH} and ${MAX_WIDTH}.\n${USAGE_TEXT}` };
        }
        const width = parseWidth(tokens[1]);
        if (width === undefined) {
          return {
            text: `Invalid width '${tokens[1]}'. Width must be an integer between ${MIN_WIDTH} and ${MAX_WIDTH}.`,
          };
        }
        const result = await sessionStore.updateOverride({
          agentId: ctx.agentId,
          sessionKey: ctx.sessionKey,
          assertCurrent: assertOwnerCurrent,
          patch: { width },
        });
        if (!result.ok) {
          return { text: formatMutationError(result) };
        }
        const effective = resolveEffectiveSettings(config, channel, result.override);
        const stateNote = effective.enabled
          ? `active (layout: ${effective.layout})`
          : "currently off; run /codeshape on to enable";
        return {
          text: `Codeshape width set to ${width} for this session (${stateNote}).`,
        };
      }

      return {
        text: `Unknown /codeshape subcommand '${tokens[0]}'.\n${USAGE_TEXT}`,
      };
    },
  };
}

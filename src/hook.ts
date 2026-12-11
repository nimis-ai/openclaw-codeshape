import type {
  PluginHookReplyPayload,
  PluginHookReplyPayloadSendingContext,
  PluginHookReplyPayloadSendingEvent,
  PluginHookReplyPayloadSendingResult,
} from "openclaw/plugin-sdk/core";
import type { PluginLogger } from "openclaw/plugin-sdk/plugin-entry";
import { extractAgentIdFromSessionKey, resolveEffectiveSettings } from "./config.ts";
import { CodeshapeEngineError } from "./engine.ts";
import {
  hasUnclosedCodeFence,
  hasUnclosedDetailsTag,
  hasUnprotectedAudioAsVoiceDirective,
  shapeMarkdown,
} from "./pipeline.ts";
import type { ReplayGuard } from "./replay-guard.ts";
import type { CodeshapeSessionStore } from "./session.ts";
import type { CodeshapeEngine, CodeshapePluginConfig } from "./types.ts";

export interface ReplyPayloadHookDeps {
  readonly config: CodeshapePluginConfig;
  readonly engine: CodeshapeEngine;
  readonly sessionStore: CodeshapeSessionStore;
  readonly replayGuard: ReplayGuard;
  readonly logger: PluginLogger;
}

type TextSafetyResult =
  | { readonly ok: true; readonly bytes: number }
  | { readonly ok: false; readonly reason: "nul_byte" | "malformed_utf8" | "exceeds_budget"; readonly bytes: number };

function checkTextSafety(text: string, maxBytes: number): TextSafetyResult {
  if (text.includes("\0")) {
    return { ok: false, reason: "nul_byte", bytes: Buffer.byteLength(text, "utf8") };
  }
  if (!text.isWellFormed()) {
    return { ok: false, reason: "malformed_utf8", bytes: Buffer.byteLength(text, "utf8") };
  }
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > maxBytes) {
    return { ok: false, reason: "exceeds_budget", bytes };
  }
  return { ok: true, bytes };
}

function isVoiceOrHiddenAudioPayload(payload: PluginHookReplyPayload): boolean {
  if (payload.audioAsVoice === true) {
    return true;
  }
  if (payload.ttsSupplement !== undefined) {
    return true;
  }
  if (typeof payload.text === "string" && hasUnprotectedAudioAsVoiceDirective(payload.text)) {
    return true;
  }
  if (typeof payload.spokenText === "string") {
    const visible = typeof payload.text === "string" ? payload.text.trim() : "";
    if (visible.length === 0 || visible === payload.spokenText.trim()) {
      return true;
    }
  }
  return false;
}

function clonePayloadWithoutTrust(payload: PluginHookReplyPayload): PluginHookReplyPayload {
  const clone: Record<string, unknown> = { ...payload };
  delete clone.trustedLocalMedia;
  return clone as PluginHookReplyPayload;
}

/**
 * Builds the single late-priority `reply_payload_sending` handler.
 *
 * Contract:
 * - Always fails open (`undefined`) on errors, timeouts, oversized inputs,
 *   malformed text, or unsupported payload kinds.
 * - Never logs message content (metadata-only diagnostics).
 * - Prevents non-idempotent double-shaping via ReplayGuard keyed on
 *   (runId, kind, sha256(output)).
 */
export function createReplyPayloadSendingHandler(deps: ReplyPayloadHookDeps) {
  const { config, engine, sessionStore, replayGuard, logger } = deps;

  return async function handleReplyPayloadSending(
    event: PluginHookReplyPayloadSendingEvent,
    ctx: PluginHookReplyPayloadSendingContext,
  ): Promise<PluginHookReplyPayloadSendingResult | void> {
    const startedAt = Date.now();
    const payload = event?.payload;
    if (!payload || typeof payload !== "object") {
      return undefined;
    }

    const kind = event.kind;
    const channel = event.channel ?? ctx?.channelId;
    const sessionKey = event.sessionKey ?? ctx?.sessionKey;
    const runId = event.runId ?? ctx?.runId;
    const agentId = extractAgentIdFromSessionKey(sessionKey);

    try {
      const sessionOverride = await sessionStore.getOverride({ agentId, sessionKey });
      const effective = resolveEffectiveSettings(config, channel, sessionOverride);
      if (!effective.enabled) {
        return undefined;
      }
      if (!config.kinds.includes(kind)) {
        return undefined;
      }

      if (payload.textMode === "delta") {
        return undefined;
      }
      if (isVoiceOrHiddenAudioPayload(payload)) {
        return undefined;
      }

      const primaryText =
        typeof payload.text === "string" && payload.text.trim().length > 0
          ? payload.text
          : undefined;
      const fallbackBody =
        typeof payload.fallbackText?.text === "string" && payload.fallbackText.text.trim().length > 0
          ? payload.fallbackText.text
          : undefined;

      if (primaryText === undefined && fallbackBody === undefined) {
        return undefined;
      }

      if (primaryText !== undefined) {
        const safety = checkTextSafety(primaryText, config.budgetBytes);
        if (!safety.ok) {
          logger.warn(
            `codeshape: bypassing reply payload (reason=${safety.reason}, kind=${kind}, channel=${channel ?? "unknown"}, bytes=${safety.bytes})`,
          );
          return undefined;
        }
        if (kind === "block" && (hasUnclosedCodeFence(primaryText) || hasUnclosedDetailsTag(primaryText))) {
          return undefined;
        }
        if (replayGuard.has(runId, kind, primaryText)) {
          return undefined;
        }
      }

      const deadlineMs = startedAt + config.softBudgetMs;
      let nextText = payload.text;
      let mutated = false;

      if (primaryText !== undefined) {
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
          logger.warn(
            `codeshape: bypassing reply payload (reason=soft_budget_exhausted, kind=${kind}, channel=${channel ?? "unknown"})`,
          );
          return undefined;
        }
        const shaped = await shapeMarkdown(primaryText, engine, {
          layout: effective.layout,
          width: effective.width,
          timeoutMs: remainingMs,
        });
        replayGuard.record(runId, kind, shaped);
        if (shaped !== primaryText) {
          nextText = shaped;
          mutated = true;
        }
      }

      let nextFallbackText = payload.fallbackText;
      if (fallbackBody !== undefined && payload.fallbackText) {
        const fbSafety = checkTextSafety(fallbackBody, config.budgetBytes);
        const fbIncompleteBlock =
          kind === "block" && (hasUnclosedCodeFence(fallbackBody) || hasUnclosedDetailsTag(fallbackBody));
        const fbReplayed = replayGuard.has(runId, kind, fallbackBody);
        const remainingMs = deadlineMs - Date.now();
        if (fbSafety.ok && !fbIncompleteBlock && !fbReplayed && remainingMs > 0) {
          try {
            const shapedFallback = await shapeMarkdown(fallbackBody, engine, {
              layout: effective.layout,
              width: effective.width,
              timeoutMs: remainingMs,
            });
            replayGuard.record(runId, kind, shapedFallback);
            if (shapedFallback !== fallbackBody) {
              nextFallbackText = {
                ...payload.fallbackText,
                text: shapedFallback,
              };
              mutated = true;
            }
          } catch (err) {
            const reason = err instanceof CodeshapeEngineError ? err.code : "fallback_error";
            logger.warn(
              `codeshape: keeping unshaped fallbackText (reason=${reason}, kind=${kind}, channel=${channel ?? "unknown"})`,
            );
          }
        }
      }

      if (!mutated) {
        return undefined;
      }

      const nextPayload = clonePayloadWithoutTrust(payload);
      if (nextText !== undefined) {
        nextPayload.text = nextText;
      }
      if (nextFallbackText !== undefined) {
        nextPayload.fallbackText = nextFallbackText;
      }
      return { payload: nextPayload };
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const code =
        err instanceof CodeshapeEngineError
          ? err.code
          : err instanceof Error
            ? err.name
            : "unknown";
      const bytes = typeof payload.text === "string" ? Buffer.byteLength(payload.text, "utf8") : 0;
      logger.warn(
        `codeshape: fail-open on reply payload (code=${code}, kind=${kind}, channel=${channel ?? "unknown"}, bytes=${bytes}, durationMs=${durationMs})`,
      );
      return undefined;
    }
  };
}

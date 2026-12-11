import {
  DEFAULT_BUDGET_KIB,
  DEFAULT_KINDS,
  DEFAULT_LAYOUT,
  DEFAULT_SOFT_BUDGET_MS,
  DEFAULT_WIDTH,
  LAYOUT_MODES,
  MAX_BUDGET_KIB,
  MAX_SOFT_BUDGET_MS,
  MAX_WIDTH,
  MIN_BUDGET_KIB,
  MIN_SOFT_BUDGET_MS,
  MIN_WIDTH,
  PAYLOAD_KINDS,
  type ChannelOverride,
  type CodeshapePluginConfig,
  type EffectiveSettings,
  type EnablementSource,
  type LayoutMode,
  type PayloadKind,
  type SessionOverride,
} from "./types.ts";

const LAYOUT_ALIASES: Readonly<Record<string, LayoutMode>> = {
  plain: "plain",
  ordinary: "plain",
  clauses: "clauses",
  clause_breaks: "clauses",
  "clause-breaks": "clauses",
  codeshape: "codeshape",
  calm: "calm",
  calm_codeprose: "calm",
  "calm-codeprose": "calm",
  codeprose: "calm",
};

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isLayoutMode(value: unknown): value is LayoutMode {
  return typeof value === "string" && (LAYOUT_MODES as readonly string[]).includes(value);
}

export function parseLayoutMode(value: unknown): LayoutMode | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  return LAYOUT_ALIASES[normalized];
}

export function parseWidth(value: unknown): number | undefined {
  let num: number;
  if (typeof value === "number") {
    num = value;
  } else if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    num = Number.parseInt(value.trim(), 10);
  } else {
    return undefined;
  }
  if (!Number.isInteger(num) || num < MIN_WIDTH || num > MAX_WIDTH) {
    return undefined;
  }
  return num;
}

function parseBoundedInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return fallback;
  }
  if (value < min || value > max) {
    return fallback;
  }
  return value;
}

function parseKinds(value: unknown): readonly PayloadKind[] {
  if (!Array.isArray(value)) {
    return [...DEFAULT_KINDS];
  }
  const seen = new Set<PayloadKind>();
  const out: PayloadKind[] = [];
  for (const item of value) {
    if (typeof item === "string" && (PAYLOAD_KINDS as readonly string[]).includes(item)) {
      const kind = item as PayloadKind;
      if (!seen.has(kind)) {
        seen.add(kind);
        out.push(kind);
      }
    }
  }
  return out;
}

function parseOverrideObject(raw: unknown): ChannelOverride | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const override: ChannelOverride = {};
  if (typeof raw.enabled === "boolean") {
    override.enabled = raw.enabled;
  }
  const layout = parseLayoutMode(raw.layout);
  if (layout !== undefined) {
    override.layout = layout;
  }
  const width = parseWidth(raw.width);
  if (width !== undefined) {
    override.width = width;
  }
  if (
    override.enabled === undefined &&
    override.layout === undefined &&
    override.width === undefined
  ) {
    return undefined;
  }
  return override;
}

export function parseSessionOverride(raw: unknown): SessionOverride | undefined {
  return parseOverrideObject(raw);
}

export function parsePluginConfig(raw: unknown): CodeshapePluginConfig {
  const input = isRecord(raw) ? raw : {};

  const enabled = typeof input.enabled === "boolean" ? input.enabled : false;
  const layout = parseLayoutMode(input.layout) ?? DEFAULT_LAYOUT;
  const width = parseWidth(input.width) ?? DEFAULT_WIDTH;
  const kinds = parseKinds(input.kinds);

  const channels: Record<string, ChannelOverride> = Object.create(null);
  if (isRecord(input.channels)) {
    for (const [key, val] of Object.entries(input.channels)) {
      const trimmedKey = key.trim();
      if (!trimmedKey || FORBIDDEN_KEYS.has(trimmedKey)) {
        continue;
      }
      const parsed = parseOverrideObject(val);
      if (parsed) {
        channels[trimmedKey] = parsed;
      }
    }
  }

  let binaryPath: string | undefined;
  if (typeof input.binaryPath === "string") {
    const trimmed = input.binaryPath.trim();
    if (trimmed.length > 0 && !trimmed.includes("\0")) {
      binaryPath = trimmed;
    }
  }

  const softBudgetMs = parseBoundedInt(
    input.softBudgetMs,
    MIN_SOFT_BUDGET_MS,
    MAX_SOFT_BUDGET_MS,
    DEFAULT_SOFT_BUDGET_MS,
  );
  const budgetKiB = parseBoundedInt(
    input.budgetKiB,
    MIN_BUDGET_KIB,
    MAX_BUDGET_KIB,
    DEFAULT_BUDGET_KIB,
  );

  return {
    enabled,
    layout,
    width,
    kinds,
    channels,
    binaryPath,
    softBudgetMs,
    budgetKiB,
    budgetBytes: budgetKiB * 1024,
  };
}

export function lookupChannelOverride(
  config: CodeshapePluginConfig,
  channel: string | undefined,
): ChannelOverride | undefined {
  if (!channel) {
    return undefined;
  }
  const trimmed = channel.trim();
  if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) {
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(config.channels, trimmed)) {
    return config.channels[trimmed];
  }
  const lower = trimmed.toLowerCase();
  if (FORBIDDEN_KEYS.has(lower)) {
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(config.channels, lower)) {
    return config.channels[lower];
  }
  for (const [key, value] of Object.entries(config.channels)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
}

/**
 * Resolves effective formatting settings using strict precedence:
 *   session override > channel override > global config > disabled
 */
export function resolveEffectiveSettings(
  config: CodeshapePluginConfig,
  channel: string | undefined,
  sessionOverride: SessionOverride | undefined,
): EffectiveSettings {
  const channelOverride = lookupChannelOverride(config, channel);

  let enabled: boolean;
  let enabledSource: EnablementSource;
  if (sessionOverride?.enabled !== undefined) {
    enabled = sessionOverride.enabled;
    enabledSource = "session";
  } else if (channelOverride?.enabled !== undefined) {
    enabled = channelOverride.enabled;
    enabledSource = "channel";
  } else if (config.enabled) {
    enabled = true;
    enabledSource = "global";
  } else {
    enabled = false;
    enabledSource = "disabled";
  }

  const layout: LayoutMode =
    sessionOverride?.layout ?? channelOverride?.layout ?? config.layout;
  const width: number =
    sessionOverride?.width ?? channelOverride?.width ?? config.width;

  return {
    enabled,
    enabledSource,
    layout,
    width,
  };
}

/**
 * Extracts agentId from a canonical scoped OpenClaw session key such as
 * "agent:<agentId>:...". Returns undefined for unscoped keys.
 */
export function extractAgentIdFromSessionKey(sessionKey: string | undefined): string | undefined {
  if (!sessionKey) {
    return undefined;
  }
  const match = /^agent:([^:]+):/.exec(sessionKey);
  return match?.[1];
}

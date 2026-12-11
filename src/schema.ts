export const CODESHAPE_CONFIG_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    enabled: {
      type: "boolean",
      default: false,
      description:
        "Enable codeshape formatting globally for eligible reply payloads.",
    },
    layout: {
      type: "string",
      enum: ["plain", "clauses", "codeshape", "calm"],
      default: "codeshape",
      description: "Clause layout mode passed to the codeshape engine.",
    },
    width: {
      type: "integer",
      minimum: 20,
      maximum: 120,
      default: 56,
      description: "Target column width for shaped prose (20 to 120).",
    },
    kinds: {
      type: "array",
      items: {
        type: "string",
        enum: ["final", "block", "tool"],
      },
      uniqueItems: true,
      default: ["final", "block"],
      description:
        "Reply payload kinds eligible for shaping (final, block, tool).",
    },
    channels: {
      type: "object",
      description:
        "Per-channel overrides keyed by OpenClaw channel id (for example telegram, slack, whatsapp).",
      additionalProperties: {
        type: "object",
        additionalProperties: false,
        properties: {
          enabled: {
            type: "boolean",
            description: "Override global enablement for this channel.",
          },
          layout: {
            type: "string",
            enum: ["plain", "clauses", "codeshape", "calm"],
            description: "Override layout mode for this channel.",
          },
          width: {
            type: "integer",
            minimum: 20,
            maximum: 120,
            description: "Override target column width for this channel.",
          },
        },
      },
      default: {},
    },
    binaryPath: {
      type: "string",
      minLength: 1,
      description:
        "Optional explicit path to the codeshape CLI binary. Falls back to CODESHAPE_BIN, then `codeshape` on PATH.",
    },
    softBudgetMs: {
      type: "integer",
      minimum: 100,
      maximum: 14000,
      default: 1500,
      description:
        "Per-payload soft execution timeout in milliseconds (below OpenClaw's 15s hook timeout). Fails open on expiry.",
    },
    budgetKiB: {
      type: "integer",
      minimum: 4,
      maximum: 1024,
      default: 256,
      description:
        "Maximum UTF-8 payload size in KiB eligible for shaping. Larger payloads pass through unchanged.",
    },
  },
} as const;

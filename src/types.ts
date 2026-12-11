export const PLUGIN_ID = "codeshape" as const;
export const SESSION_EXTENSION_NAMESPACE = "settings" as const;

export const LAYOUT_MODES = ["plain", "clauses", "codeshape", "calm"] as const;
export type LayoutMode = (typeof LAYOUT_MODES)[number];

export const PAYLOAD_KINDS = ["final", "block", "tool"] as const;
export type PayloadKind = (typeof PAYLOAD_KINDS)[number];

export const MIN_WIDTH = 20;
export const MAX_WIDTH = 120;
export const DEFAULT_WIDTH = 56;
export const DEFAULT_LAYOUT: LayoutMode = "codeshape";
export const DEFAULT_KINDS: readonly PayloadKind[] = ["final", "block"];
export const DEFAULT_SOFT_BUDGET_MS = 1500;
export const MIN_SOFT_BUDGET_MS = 100;
export const MAX_SOFT_BUDGET_MS = 14000;
export const DEFAULT_BUDGET_KIB = 256;
export const MIN_BUDGET_KIB = 4;
export const MAX_BUDGET_KIB = 1024;
export const DEFAULT_REPLAY_GUARD_CAPACITY = 512;

export interface ChannelOverride {
  enabled?: boolean;
  layout?: LayoutMode;
  width?: number;
}

export interface SessionOverride {
  enabled?: boolean;
  layout?: LayoutMode;
  width?: number;
}

export interface CodeshapePluginConfig {
  readonly enabled: boolean;
  readonly layout: LayoutMode;
  readonly width: number;
  readonly kinds: readonly PayloadKind[];
  readonly channels: Readonly<Record<string, ChannelOverride>>;
  readonly binaryPath?: string;
  readonly softBudgetMs: number;
  readonly budgetKiB: number;
  readonly budgetBytes: number;
}

export type EnablementSource = "session" | "channel" | "global" | "disabled";

export interface EffectiveSettings {
  readonly enabled: boolean;
  readonly enabledSource: EnablementSource;
  readonly layout: LayoutMode;
  readonly width: number;
}

export interface ShapeOptions {
  readonly layout: LayoutMode;
  readonly width: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

/**
 * Engine adapter contract.
 * Implemented today by SubprocessCodeshapeEngine and designed for a drop-in
 * wasm32-freestanding adapter without touching pipeline or hook callers.
 */
export interface CodeshapeEngine {
  readonly name: string;
  shape(text: string, options: ShapeOptions): Promise<string>;
}

export interface LineRecord {
  readonly text: string;
  readonly eol: string;
}

export type BlockSegment =
  | { readonly kind: "fenced-code"; readonly lines: readonly LineRecord[]; readonly unclosed: boolean }
  | { readonly kind: "indented-code"; readonly lines: readonly LineRecord[] }
  | { readonly kind: "table"; readonly lines: readonly LineRecord[] }
  | { readonly kind: "media-line"; readonly lines: readonly LineRecord[] }
  | { readonly kind: "embed"; readonly lines: readonly LineRecord[] }
  | { readonly kind: "directive"; readonly lines: readonly LineRecord[] }
  | { readonly kind: "html-tag"; readonly lines: readonly LineRecord[] }
  | { readonly kind: "blockquote"; readonly lines: readonly LineRecord[] }
  | { readonly kind: "blank"; readonly lines: readonly LineRecord[] }
  | { readonly kind: "prose"; readonly lines: readonly LineRecord[] };

export interface MaskedToken {
  readonly placeholder: string;
  readonly original: string;
}

export interface InlineMaskResult {
  readonly maskedText: string;
  readonly tokens: readonly MaskedToken[];
}

import type {
  OpenClawPluginApi,
  PluginJsonValue,
  PluginLogger,
  PluginSessionExtensionRegistration,
} from "openclaw/plugin-sdk/plugin-entry";
import { extractAgentIdFromSessionKey, parseSessionOverride } from "./config.ts";
import {
  PLUGIN_ID,
  SESSION_EXTENSION_NAMESPACE,
  type SessionOverride,
} from "./types.ts";

const DEFAULT_CACHE_CAPACITY = 1024;
const DEFAULT_CACHE_TTL_MS = 2000;

interface CacheRecord {
  readonly sessionKey: string;
  readonly value: SessionOverride | undefined;
  readonly expiresAt: number;
}

export interface SessionLookupParams {
  readonly agentId?: string;
  readonly sessionKey?: string;
}

export interface SessionWriteParams {
  readonly agentId?: string;
  readonly sessionKey?: string;
  readonly assertCurrent?: () => void;
}

export type SessionMutationResult =
  | { readonly ok: true; readonly override: SessionOverride | undefined }
  | { readonly ok: false; readonly reason: "missing_session_key" | "session_not_found" | "store_error" };

function serializeSessionOverride(override: SessionOverride | undefined): PluginJsonValue | undefined {
  if (!override) {
    return undefined;
  }
  const out: Record<string, PluginJsonValue> = {};
  if (override.enabled !== undefined) {
    out.enabled = override.enabled;
  }
  if (override.layout !== undefined) {
    out.layout = override.layout;
  }
  if (override.width !== undefined) {
    out.width = override.width;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface CodeshapeSessionStoreOptions {
  readonly cacheCapacity?: number;
  readonly cacheTtlMs?: number;
  readonly now?: () => number;
}

/**
 * Manages per-session codeshape overrides backed by OpenClaw's session
 * extension store (`pluginExtensions.codeshape.settings`) with a bounded
 * in-memory cache invalidated on writes and host lifecycle cleanup events.
 */
export class CodeshapeSessionStore {
  readonly #api: OpenClawPluginApi;
  readonly #logger: PluginLogger;
  readonly #cacheCapacity: number;
  readonly #cacheTtlMs: number;
  readonly #now: () => number;
  readonly #cache = new Map<string, CacheRecord>();

  constructor(api: OpenClawPluginApi, options: CodeshapeSessionStoreOptions = {}) {
    this.#api = api;
    this.#logger = api.logger;
    this.#cacheCapacity = options.cacheCapacity ?? DEFAULT_CACHE_CAPACITY;
    this.#cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  #cacheKey(agentId: string | undefined, sessionKey: string): string {
    return `${agentId ?? ""}\0${sessionKey}`;
  }

  #setCache(agentId: string | undefined, sessionKey: string, value: SessionOverride | undefined): void {
    if (this.#cacheTtlMs <= 0 || this.#cacheCapacity <= 0) {
      return;
    }
    const key = this.#cacheKey(agentId, sessionKey);
    if (this.#cache.has(key)) {
      this.#cache.delete(key);
    }
    this.#cache.set(key, {
      sessionKey,
      value,
      expiresAt: this.#now() + this.#cacheTtlMs,
    });
    if (this.#cache.size > this.#cacheCapacity) {
      const oldest = this.#cache.keys().next().value;
      if (oldest !== undefined) {
        this.#cache.delete(oldest);
      }
    }
  }

  invalidateSession(sessionKey: string | undefined): void {
    if (!sessionKey) {
      this.#cache.clear();
      return;
    }
    for (const [key, entry] of this.#cache.entries()) {
      if (entry.sessionKey === sessionKey) {
        this.#cache.delete(key);
      }
    }
  }

  clearCache(): void {
    this.#cache.clear();
  }

  get cacheSize(): number {
    return this.#cache.size;
  }

  createExtensionRegistration(): PluginSessionExtensionRegistration {
    return {
      namespace: SESSION_EXTENSION_NAMESPACE,
      description: "Per-session codeshape formatting overrides (enabled, layout, width).",
      project: ({ state }) => serializeSessionOverride(parseSessionOverride(state)),
      cleanup: ({ reason, sessionKey }) => {
        if (reason === "disable" || reason === "restart" || !sessionKey) {
          this.clearCache();
          return;
        }
        this.invalidateSession(sessionKey);
      },
    };
  }

  async getOverride(params: SessionLookupParams): Promise<SessionOverride | undefined> {
    const sessionKey = params.sessionKey?.trim();
    if (!sessionKey) {
      return undefined;
    }
    const agentId = params.agentId ?? extractAgentIdFromSessionKey(sessionKey);
    const key = this.#cacheKey(agentId, sessionKey);
    const cached = this.#cache.get(key);
    if (cached && cached.expiresAt > this.#now()) {
      this.#cache.delete(key);
      this.#cache.set(key, cached);
      return cached.value;
    }
    if (cached) {
      this.#cache.delete(key);
    }

    const sessionApi = this.#api.runtime?.agent?.session;
    if (!sessionApi?.getSessionEntryAsync) {
      return undefined;
    }

    try {
      const entry = await sessionApi.getSessionEntryAsync({
        ...(agentId ? { agentId } : {}),
        sessionKey,
      });
      const raw = entry?.pluginExtensions?.[PLUGIN_ID]?.[SESSION_EXTENSION_NAMESPACE];
      const parsed = parseSessionOverride(raw);
      this.#setCache(agentId, sessionKey, parsed);
      return parsed;
    } catch (err) {
      this.#logger.warn(
        `codeshape: failed to read session override (reason=${err instanceof Error ? err.name : "unknown"})`,
      );
      return undefined;
    }
  }

  async updateOverride(
    params: SessionWriteParams & { readonly patch: Partial<SessionOverride> },
  ): Promise<SessionMutationResult> {
    const sessionKey = params.sessionKey?.trim();
    if (!sessionKey) {
      return { ok: false, reason: "missing_session_key" };
    }
    const agentId = params.agentId ?? extractAgentIdFromSessionKey(sessionKey);
    const sessionApi = this.#api.runtime?.agent?.session;
    if (!sessionApi?.prepareSessionEntryPatch) {
      return { ok: false, reason: "store_error" };
    }

    let computedOverride: SessionOverride | undefined;
    try {
      const updated = await sessionApi.prepareSessionEntryPatch({
        ...(agentId ? { agentId } : {}),
        sessionKey,
        preserveActivity: true,
        ...(params.assertCurrent
          ? { authority: { kind: "host" as const, assertCurrent: params.assertCurrent } }
          : {}),
        prepare: (entry) => {
          const existingAll = entry.pluginExtensions ?? {};
          const existingPlugin = existingAll[PLUGIN_ID] ?? {};
          const current = parseSessionOverride(existingPlugin[SESSION_EXTENSION_NAMESPACE]) ?? {};
          const merged: SessionOverride = {
            ...current,
            ...params.patch,
          };
          const serialized = serializeSessionOverride(merged);
          computedOverride = parseSessionOverride(serialized);

          const nextPlugin: Record<string, PluginJsonValue> = { ...existingPlugin };
          if (serialized === undefined) {
            delete nextPlugin[SESSION_EXTENSION_NAMESPACE];
          } else {
            nextPlugin[SESSION_EXTENSION_NAMESPACE] = serialized;
          }

          const nextAll: Record<string, Record<string, PluginJsonValue>> = { ...existingAll };
          if (Object.keys(nextPlugin).length === 0) {
            delete nextAll[PLUGIN_ID];
          } else {
            nextAll[PLUGIN_ID] = nextPlugin;
          }

          return {
            pluginExtensions: Object.keys(nextAll).length > 0 ? nextAll : undefined,
          };
        },
      });

      if (!updated) {
        return { ok: false, reason: "session_not_found" };
      }
      this.invalidateSession(sessionKey);
      this.#setCache(agentId, sessionKey, computedOverride);
      return { ok: true, override: computedOverride };
    } catch (err) {
      this.#logger.warn(
        `codeshape: failed to update session override (reason=${err instanceof Error ? err.name : "unknown"})`,
      );
      return { ok: false, reason: "store_error" };
    }
  }

  async clearOverride(params: SessionWriteParams): Promise<SessionMutationResult> {
    const sessionKey = params.sessionKey?.trim();
    if (!sessionKey) {
      return { ok: false, reason: "missing_session_key" };
    }
    const agentId = params.agentId ?? extractAgentIdFromSessionKey(sessionKey);
    const sessionApi = this.#api.runtime?.agent?.session;
    if (!sessionApi?.prepareSessionEntryPatch) {
      return { ok: false, reason: "store_error" };
    }

    try {
      const updated = await sessionApi.prepareSessionEntryPatch({
        ...(agentId ? { agentId } : {}),
        sessionKey,
        preserveActivity: true,
        ...(params.assertCurrent
          ? { authority: { kind: "host" as const, assertCurrent: params.assertCurrent } }
          : {}),
        prepare: (entry) => {
          const existingAll = entry.pluginExtensions ?? {};
          const existingPlugin = existingAll[PLUGIN_ID];
          if (!existingPlugin || !(SESSION_EXTENSION_NAMESPACE in existingPlugin)) {
            return {};
          }
          const nextPlugin: Record<string, PluginJsonValue> = { ...existingPlugin };
          delete nextPlugin[SESSION_EXTENSION_NAMESPACE];

          const nextAll: Record<string, Record<string, PluginJsonValue>> = { ...existingAll };
          if (Object.keys(nextPlugin).length === 0) {
            delete nextAll[PLUGIN_ID];
          } else {
            nextAll[PLUGIN_ID] = nextPlugin;
          }

          return {
            pluginExtensions: Object.keys(nextAll).length > 0 ? nextAll : undefined,
          };
        },
      });

      if (!updated) {
        return { ok: false, reason: "session_not_found" };
      }
      this.invalidateSession(sessionKey);
      this.#setCache(agentId, sessionKey, undefined);
      return { ok: true, override: undefined };
    } catch (err) {
      this.#logger.warn(
        `codeshape: failed to clear session override (reason=${err instanceof Error ? err.name : "unknown"})`,
      );
      return { ok: false, reason: "store_error" };
    }
  }
}

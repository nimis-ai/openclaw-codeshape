import type {
  PluginHookReplyPayload,
  PluginHookReplyPayloadSendingContext,
  PluginHookReplyPayloadSendingEvent,
  PluginHookReplyPayloadSendingResult,
} from "openclaw/plugin-sdk/core";
import type {
  OpenClawPluginApi,
  OpenClawPluginCommandDefinition,
  PluginCommandContext,
  PluginCommandResult,
  PluginJsonValue,
  PluginSessionExtensionRegistration,
} from "openclaw/plugin-sdk/plugin-entry";

export interface CapturedLog {
  readonly level: "debug" | "info" | "warn" | "error";
  readonly message: string;
}

export interface RecordedHookRegistration {
  readonly hookName: string;
  readonly priority: number;
  readonly handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown;
}

export interface FakeSessionRow {
  sessionId: string;
  updatedAt: number;
  pluginExtensions?: Record<string, Record<string, PluginJsonValue>>;
}

export interface FakeDeliveryRecord {
  readonly kind: PluginHookReplyPayloadSendingEvent["kind"];
  readonly channel?: string;
  readonly sessionKey?: string;
  readonly runId?: string;
  readonly payload: PluginHookReplyPayload;
  readonly rawHookResults: Array<PluginHookReplyPayloadSendingResult | void>;
}

export interface FakeOpenClawHost {
  readonly api: OpenClawPluginApi;
  readonly logs: CapturedLog[];
  readonly hooks: RecordedHookRegistration[];
  readonly commands: Map<string, OpenClawPluginCommandDefinition>;
  readonly extensions: PluginSessionExtensionRegistration[];
  readonly delivered: FakeDeliveryRecord[];
  seedSession(
    sessionKey: string,
    opts?: {
      agentId?: string;
      sessionId?: string;
      pluginExtensions?: Record<string, Record<string, PluginJsonValue>>;
    },
  ): void;
  getSessionRow(sessionKey: string, agentId?: string): FakeSessionRow | undefined;
  sessionsPluginPatch(
    sessionKey: string,
    pluginId: string,
    namespace: string,
    value: PluginJsonValue | undefined,
    agentId?: string,
  ): void;
  registerExternalHook(
    hookName: string,
    handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown,
    priority?: number,
  ): void;
  runCommand(
    name: string,
    overrides?: Partial<PluginCommandContext>,
  ): Promise<PluginCommandResult>;
  deliverReply(
    event: PluginHookReplyPayloadSendingEvent,
    ctx?: Partial<PluginHookReplyPayloadSendingContext>,
  ): Promise<FakeDeliveryRecord>;
  simulateReset(sessionKey: string, agentId?: string): Promise<void>;
  simulateDelete(sessionKey: string, agentId?: string): Promise<void>;
  simulateDisable(): Promise<void>;
  simulateRestart(): Promise<void>;
}

function storeKey(agentId: string | undefined, sessionKey: string): string {
  return `${agentId ?? "default"}::${sessionKey}`;
}

export function createFakeOpenClawHost(
  pluginConfig: Record<string, unknown> = {},
  options: { pluginId?: string; throwOnStoreRead?: boolean; throwOnStoreWrite?: boolean } = {},
): FakeOpenClawHost {
  const pluginId = options.pluginId ?? "codeshape";
  const logs: CapturedLog[] = [];
  const hooks: RecordedHookRegistration[] = [];
  const commands = new Map<string, OpenClawPluginCommandDefinition>();
  const extensions: PluginSessionExtensionRegistration[] = [];
  const delivered: FakeDeliveryRecord[] = [];
  const sessions = new Map<string, FakeSessionRow>();

  function lookupRow(agentId: string | undefined, sessionKey: string): [string, FakeSessionRow] | undefined {
    const exactKey = storeKey(agentId, sessionKey);
    const exact = sessions.get(exactKey);
    if (exact) {
      return [exactKey, exact];
    }
    for (const [k, row] of sessions.entries()) {
      if (k.endsWith(`::${sessionKey}`)) {
        return [k, row];
      }
    }
    return undefined;
  }

  const logger = {
    debug(message: string) {
      logs.push({ level: "debug", message });
    },
    info(message: string) {
      logs.push({ level: "info", message });
    },
    warn(message: string) {
      logs.push({ level: "warn", message });
    },
    error(message: string) {
      logs.push({ level: "error", message });
    },
  };

  const api = {
    id: pluginId,
    name: "Codeshape Formatter",
    version: "0.1.0",
    source: "test://codeshape",
    registrationMode: "full",
    config: {},
    pluginConfig,
    logger,
    session: {
      state: {
        registerSessionExtension(ext: PluginSessionExtensionRegistration) {
          extensions.push(ext);
        },
      },
      workflow: {},
      controls: {},
    },
    runtime: {
      agent: {
        session: {
          async getSessionEntryAsync(params: { agentId?: string; sessionKey: string }) {
            if (options.throwOnStoreRead) {
              throw new Error("simulated session store read failure");
            }
            const found = lookupRow(params.agentId, params.sessionKey);
            if (!found) {
              return undefined;
            }
            return structuredClone(found[1]);
          },
          async prepareSessionEntryPatch(params: {
            agentId?: string;
            sessionKey: string;
            preserveActivity?: boolean;
            authority?: { kind: "host"; assertCurrent: () => void };
            prepare: (entry: FakeSessionRow, ctx: { existingEntry?: FakeSessionRow }) =>
              | Promise<Partial<FakeSessionRow> | null>
              | Partial<FakeSessionRow>
              | null;
          }) {
            if (options.throwOnStoreWrite) {
              throw new Error("simulated session store write failure");
            }
            const found = lookupRow(params.agentId, params.sessionKey);
            if (!found) {
              return null;
            }
            const [key, existing] = found;
            const snapshot = structuredClone(existing);
            const patch = await params.prepare(snapshot, { existingEntry: structuredClone(existing) });
            if (params.authority?.kind === "host") {
              params.authority.assertCurrent();
            }
            if (patch === null) {
              return null;
            }
            const next: FakeSessionRow = {
              ...existing,
              ...structuredClone(patch),
              updatedAt: params.preserveActivity ? existing.updatedAt : Date.now(),
            };
            sessions.set(key, next);
            return structuredClone(next);
          },
        },
      },
    },
    registerCommand(def: OpenClawPluginCommandDefinition) {
      commands.set(def.name, def);
    },
    on(
      hookName: string,
      handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown,
      opts?: { priority?: number },
    ) {
      hooks.push({
        hookName,
        priority: opts?.priority ?? 0,
        handler,
      });
    },
  } as unknown as OpenClawPluginApi;

  return {
    api,
    logs,
    hooks,
    commands,
    extensions,
    delivered,
    seedSession(sessionKey, opts = {}) {
      const key = storeKey(opts.agentId, sessionKey);
      sessions.set(key, {
        sessionId: opts.sessionId ?? `sess-${sessions.size + 1}`,
        updatedAt: 1000,
        ...(opts.pluginExtensions
          ? { pluginExtensions: structuredClone(opts.pluginExtensions) }
          : {}),
      });
    },
    getSessionRow(sessionKey, agentId) {
      const found = lookupRow(agentId, sessionKey);
      return found ? structuredClone(found[1]) : undefined;
    },
    sessionsPluginPatch(sessionKey, targetPluginId, namespace, value, agentId) {
      const found = lookupRow(agentId, sessionKey);
      if (!found) {
        throw new Error(`session not found: ${sessionKey}`);
      }
      const [key, row] = found;
      const nextAll = structuredClone(row.pluginExtensions ?? {});
      const nextBucket = { ...(nextAll[targetPluginId] ?? {}) };
      if (value === undefined) {
        delete nextBucket[namespace];
      } else {
        nextBucket[namespace] = structuredClone(value);
      }
      if (Object.keys(nextBucket).length === 0) {
        delete nextAll[targetPluginId];
      } else {
        nextAll[targetPluginId] = nextBucket;
      }
      sessions.set(key, {
        ...row,
        pluginExtensions: Object.keys(nextAll).length > 0 ? nextAll : undefined,
      });
    },
    registerExternalHook(hookName, handler, priority = 0) {
      hooks.push({ hookName, priority, handler });
    },
    async runCommand(name, overrides = {}) {
      const cmd = commands.get(name);
      if (!cmd) {
        throw new Error(`command not registered: ${name}`);
      }
      const ctx = {
        channel: overrides.channel ?? "telegram",
        channelId: overrides.channelId ?? overrides.channel ?? "telegram",
        isAuthorizedSender: overrides.isAuthorizedSender ?? true,
        commandBody: overrides.commandBody ?? `/${name}${overrides.args ? " " + overrides.args : ""}`,
        config: overrides.config ?? {},
        requestConversationBinding: async () => ({ status: "error", message: "unused" }),
        detachConversationBinding: async () => ({ removed: false }),
        getCurrentConversationBinding: async () => null,
        ...overrides,
      } as unknown as PluginCommandContext;
      return await cmd.handler(ctx);
    },
    async deliverReply(event, ctxOverrides = {}) {
      const ordered = hooks
        .filter((h) => h.hookName === "reply_payload_sending")
        .map((h, idx) => ({ h, idx }))
        .sort((a, b) => (b.h.priority - a.h.priority) || (a.idx - b.idx))
        .map((x) => x.h);

      let currentPayload: PluginHookReplyPayload = structuredClone(event.payload);
      const rawHookResults: Array<PluginHookReplyPayloadSendingResult | void> = [];
      const ctx: PluginHookReplyPayloadSendingContext = {
        channelId: ctxOverrides.channelId ?? event.channel ?? "telegram",
        sessionKey: ctxOverrides.sessionKey ?? event.sessionKey,
        runId: ctxOverrides.runId ?? event.runId,
        ...ctxOverrides,
      };

      for (const hook of ordered) {
        const result = (await hook.handler(
          {
            ...event,
            payload: currentPayload,
          },
          ctx,
        )) as PluginHookReplyPayloadSendingResult | void;
        rawHookResults.push(result);
        if (result?.cancel) {
          break;
        }
        if (result?.payload) {
          currentPayload = result.payload;
        }
      }

      const record: FakeDeliveryRecord = {
        kind: event.kind,
        channel: event.channel ?? ctx.channelId,
        sessionKey: event.sessionKey ?? ctx.sessionKey,
        runId: event.runId ?? ctx.runId,
        payload: currentPayload,
        rawHookResults,
      };
      delivered.push(record);
      return record;
    },
    async simulateReset(sessionKey, agentId) {
      const found = lookupRow(agentId, sessionKey);
      if (found) {
        const [key, row] = found;
        const nextAll = structuredClone(row.pluginExtensions ?? {});
        delete nextAll[pluginId];
        sessions.set(key, {
          ...row,
          pluginExtensions: Object.keys(nextAll).length > 0 ? nextAll : undefined,
        });
      }
      for (const ext of extensions) {
        await ext.cleanup?.({ reason: "reset", sessionKey });
      }
    },
    async simulateDelete(sessionKey, agentId) {
      const found = lookupRow(agentId, sessionKey);
      if (found) {
        sessions.delete(found[0]);
      }
      for (const ext of extensions) {
        await ext.cleanup?.({ reason: "delete", sessionKey });
      }
    },
    async simulateDisable() {
      for (const [key, row] of sessions.entries()) {
        if (row.pluginExtensions && pluginId in row.pluginExtensions) {
          const nextAll = structuredClone(row.pluginExtensions);
          delete nextAll[pluginId];
          sessions.set(key, {
            ...row,
            pluginExtensions: Object.keys(nextAll).length > 0 ? nextAll : undefined,
          });
        }
      }
      for (const ext of extensions) {
        await ext.cleanup?.({ reason: "disable" });
      }
    },
    async simulateRestart() {
      // Restart retains persistent session extension data while asking plugins
      // to clear in-memory caches/resources for the old runtime generation.
      for (const ext of extensions) {
        await ext.cleanup?.({ reason: "restart" });
      }
    },
  };
}

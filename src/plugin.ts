import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createCodeshapeCommand } from "./command.ts";
import { parsePluginConfig } from "./config.ts";
import { SubprocessCodeshapeEngine } from "./engine.ts";
import { createReplyPayloadSendingHandler } from "./hook.ts";
import { ReplayGuard } from "./replay-guard.ts";
import { CodeshapeSessionStore } from "./session.ts";
import type { CodeshapeEngine, CodeshapePluginConfig } from "./types.ts";

export const REPLY_PAYLOAD_HOOK_PRIORITY = -100;

export interface RegisterCodeshapeOptions {
  readonly engine?: CodeshapeEngine;
  readonly env?: NodeJS.ProcessEnv;
  readonly replayGuard?: ReplayGuard;
  readonly sessionStoreOptions?: {
    readonly cacheCapacity?: number;
    readonly cacheTtlMs?: number;
    readonly now?: () => number;
  };
}

export interface RegisteredCodeshapeRuntime {
  readonly config: CodeshapePluginConfig;
  readonly engine: CodeshapeEngine;
  readonly sessionStore: CodeshapeSessionStore;
  readonly replayGuard: ReplayGuard;
}

/**
 * Registers the codeshape plugin's session extension, /codeshape command,
 * and single late-priority reply_payload_sending hook.
 */
export function registerCodeshapePlugin(
  api: OpenClawPluginApi,
  options: RegisterCodeshapeOptions = {},
): RegisteredCodeshapeRuntime {
  const config = parsePluginConfig(api.pluginConfig);
  const engine =
    options.engine ??
    new SubprocessCodeshapeEngine({
      binaryPath: config.binaryPath,
      env: options.env,
    });
  const sessionStore = new CodeshapeSessionStore(api, options.sessionStoreOptions);
  const replayGuard = options.replayGuard ?? new ReplayGuard();

  api.session.state.registerSessionExtension(sessionStore.createExtensionRegistration());
  api.registerCommand(createCodeshapeCommand(config, sessionStore));

  const handler = createReplyPayloadSendingHandler({
    config,
    engine,
    sessionStore,
    replayGuard,
    logger: api.logger,
  });

  api.on("reply_payload_sending", handler, {
    priority: REPLY_PAYLOAD_HOOK_PRIORITY,
  });

  return {
    config,
    engine,
    sessionStore,
    replayGuard,
  };
}

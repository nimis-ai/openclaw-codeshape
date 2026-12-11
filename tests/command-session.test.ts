import assert from "node:assert/strict";
import test from "node:test";
import { registerCodeshapePlugin } from "../src/plugin.ts";
import { PLUGIN_ID, SESSION_EXTENSION_NAMESPACE } from "../src/types.ts";
import { createFakeOpenClawHost } from "./support/fake-host.ts";

test("/codeshape validates arguments, enforces auth and session scope, and persists overrides", async () => {
  const host = createFakeOpenClawHost({
    enabled: false,
    layout: "codeshape",
    width: 56,
    channels: {
      slack: { enabled: true, layout: "clauses", width: 64 },
    },
  });
  const runtime = registerCodeshapePlugin(host.api);

  const sessionKey = "agent:dobo:telegram:dm:101";
  host.seedSession(sessionKey, {
    agentId: "dobo",
    pluginExtensions: {
      otherPlugin: { flag: true },
    },
  });

  // Unauthorized sender rejected without mutating state
  const unauth = await host.runCommand("codeshape", {
    isAuthorizedSender: false,
    agentId: "dobo",
    sessionKey,
    args: "on",
  });
  assert.match(unauth.text ?? "", /Unauthorized/i);
  assert.equal(host.getSessionRow(sessionKey, "dobo")?.pluginExtensions?.[PLUGIN_ID], undefined);

  // Missing sessionKey cannot mutate global config
  const noSession = await host.runCommand("codeshape", {
    channel: "telegram",
    sessionKey: undefined,
    args: "on",
  });
  assert.match(noSession.text ?? "", /active session context/i);
  assert.equal(runtime.config.enabled, false);

  // Status still works without sessionKey (falls back to channel/global)
  const slackStatus = await host.runCommand("codeshape", {
    channel: "slack",
    sessionKey: undefined,
    args: "status",
  });
  assert.match(slackStatus.text ?? "", /Codeshape: on \(source: channel\)/);
  assert.match(slackStatus.text ?? "", /Layout: clauses \| Width: 64/);

  // Invalid layout & width rejected cleanly
  const badLayout = await host.runCommand("codeshape", {
    agentId: "dobo",
    sessionKey,
    args: "layout bogus",
  });
  assert.match(badLayout.text ?? "", /Invalid layout/i);

  const badWidth = await host.runCommand("codeshape", {
    agentId: "dobo",
    sessionKey,
    args: "width 19",
  });
  assert.match(badWidth.text ?? "", /Invalid width/i);

  // Valid commands persist into pluginExtensions.codeshape.settings while preserving other plugins
  const onRes = await host.runCommand("codeshape", { agentId: "dobo", sessionKey, args: "on" });
  assert.match(onRes.text ?? "", /enabled for this session/i);

  const layoutRes = await host.runCommand("codeshape", {
    agentId: "dobo",
    sessionKey,
    args: "layout calm-codeprose",
  });
  assert.match(layoutRes.text ?? "", /layout set to calm/i);

  const widthRes = await host.runCommand("codeshape", {
    agentId: "dobo",
    sessionKey,
    args: "width 44",
  });
  assert.match(widthRes.text ?? "", /width set to 44/i);

  const row = host.getSessionRow(sessionKey, "dobo");
  assert.deepEqual(row?.pluginExtensions, {
    otherPlugin: { flag: true },
    [PLUGIN_ID]: {
      [SESSION_EXTENSION_NAMESPACE]: {
        enabled: true,
        layout: "calm",
        width: 44,
      },
    },
  });

  // Projection callback emits sanitized JSON and drops empty objects
  const ext = host.extensions[0]!;
  assert.equal(ext.namespace, SESSION_EXTENSION_NAMESPACE);
  assert.deepEqual(
    ext.project?.({
      sessionKey,
      state: { enabled: true, layout: "calm", width: 44, ignored: "x" },
    }),
    { enabled: true, layout: "calm", width: 44 },
  );
  assert.equal(ext.project?.({ sessionKey, state: {} }), undefined);

  // /codeshape off disables session without dropping layout/width; unknown subcommand returns usage
  const offRes = await host.runCommand("codeshape", { agentId: "dobo", sessionKey, args: "off" });
  assert.match(offRes.text ?? "", /disabled for this session/i);
  assert.deepEqual(
    host.getSessionRow(sessionKey, "dobo")?.pluginExtensions?.[PLUGIN_ID]?.[SESSION_EXTENSION_NAMESPACE],
    { enabled: false, layout: "calm", width: 44 },
  );

  const unknownRes = await host.runCommand("codeshape", { agentId: "dobo", sessionKey, args: "frobnicate" });
  assert.match(unknownRes.text ?? "", /Unknown \/codeshape subcommand/i);
  assert.match(unknownRes.text ?? "", /Usage:/);

  // Reset clears only codeshape namespace and preserves otherPlugin
  const resetRes = await host.runCommand("codeshape", {
    agentId: "dobo",
    sessionKey,
    args: "reset",
  });
  assert.match(resetRes.text ?? "", /overrides cleared/i);
  assert.deepEqual(host.getSessionRow(sessionKey, "dobo")?.pluginExtensions, {
    otherPlugin: { flag: true },
  });
});

test("/codeshape respects assertOwnerCurrent revocation during session writes", async () => {
  const host = createFakeOpenClawHost({ enabled: false });
  registerCodeshapePlugin(host.api);
  const sessionKey = "agent:dobo:telegram:dm:202";
  host.seedSession(sessionKey, { agentId: "dobo" });

  const revoked = await host.runCommand("codeshape", {
    agentId: "dobo",
    sessionKey,
    args: "on",
    assertOwnerCurrent() {
      throw new Error("owner authority revoked");
    },
  });
  assert.match(revoked.text ?? "", /Unable to save codeshape session override/i);
  assert.equal(host.getSessionRow(sessionKey, "dobo")?.pluginExtensions?.[PLUGIN_ID], undefined);
});

test("session overrides survive simulated restart and are removed on reset, delete, and disable", async () => {
  const host = createFakeOpenClawHost({ enabled: false });
  const runtime = registerCodeshapePlugin(host.api);

  const s1 = "agent:dobo:telegram:dm:301";
  const s2 = "agent:dobo:telegram:dm:302";
  const s3 = "agent:dobo:telegram:dm:303";
  host.seedSession(s1, { agentId: "dobo" });
  host.seedSession(s2, { agentId: "dobo" });
  host.seedSession(s3, { agentId: "dobo" });

  await host.runCommand("codeshape", { agentId: "dobo", sessionKey: s1, args: "on" });
  await host.runCommand("codeshape", { agentId: "dobo", sessionKey: s2, args: "on" });
  await host.runCommand("codeshape", { agentId: "dobo", sessionKey: s3, args: "on" });
  assert.ok(runtime.sessionStore.cacheSize >= 3);

  // Simulated Gateway restart clears in-memory cache while persisted overrides remain readable
  await host.simulateRestart();
  assert.equal(runtime.sessionStore.cacheSize, 0);
  assert.deepEqual(await runtime.sessionStore.getOverride({ agentId: "dobo", sessionKey: s1 }), {
    enabled: true,
  });

  // Reset removes state + invalidates cache for s1 only
  await host.simulateReset(s1, "dobo");
  assert.equal(await runtime.sessionStore.getOverride({ agentId: "dobo", sessionKey: s1 }), undefined);
  assert.deepEqual(await runtime.sessionStore.getOverride({ agentId: "dobo", sessionKey: s2 }), {
    enabled: true,
  });

  // Delete removes s2
  await host.simulateDelete(s2, "dobo");
  assert.equal(await runtime.sessionStore.getOverride({ agentId: "dobo", sessionKey: s2 }), undefined);

  // Disable clears all remaining plugin extension state and cache
  await host.simulateDisable();
  assert.equal(runtime.sessionStore.cacheSize, 0);
  assert.equal(await runtime.sessionStore.getOverride({ agentId: "dobo", sessionKey: s3 }), undefined);
});

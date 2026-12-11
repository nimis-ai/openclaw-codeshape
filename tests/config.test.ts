import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  extractAgentIdFromSessionKey,
  parseLayoutMode,
  parsePluginConfig,
  parseWidth,
  resolveEffectiveSettings,
} from "../src/config.ts";
import { CODESHAPE_CONFIG_JSON_SCHEMA } from "../src/schema.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("manifest and package.json stay aligned with runtime schema", () => {
  const manifest = JSON.parse(
    readFileSync(resolve(REPO_ROOT, "openclaw.plugin.json"), "utf8"),
  ) as {
    id: string;
    configSchema: unknown;
    configGroups: Array<{ id: string; title: string; properties: string[] }>;
    uiHints: Record<string, unknown>;
  };
  const pkg = JSON.parse(
    readFileSync(resolve(REPO_ROOT, "package.json"), "utf8"),
  ) as {
    license?: unknown;
    openclaw: {
      extensions: string[];
      compat: { pluginApi: string };
      install: { minHostVersion: string };
    };
  };

  assert.equal(manifest.id, "codeshape");
  assert.deepEqual(manifest.configSchema, CODESHAPE_CONFIG_JSON_SCHEMA);
  assert.equal("license" in pkg, false, "license intentionally omitted pending owner decision");
  assert.deepEqual(pkg.openclaw.extensions, ["./src/index.ts"]);
  assert.match(pkg.openclaw.compat.pluginApi, /^>=\d{4}\.\d+\.\d+/);
  assert.match(pkg.openclaw.install.minHostVersion, /^>=\d{4}\.\d+\.\d+/);

  const schemaKeys = new Set(Object.keys(CODESHAPE_CONFIG_JSON_SCHEMA.properties));
  const groupedKeys = new Set<string>();
  for (const group of manifest.configGroups) {
    for (const prop of group.properties) {
      assert.ok(schemaKeys.has(prop), `configGroup references unknown key ${prop}`);
      assert.equal(groupedKeys.has(prop), false, `duplicate configGroup property ${prop}`);
      groupedKeys.add(prop);
    }
  }
  assert.deepEqual(groupedKeys, schemaKeys);
  for (const key of Object.keys(manifest.uiHints)) {
    assert.ok(schemaKeys.has(key), `uiHints references unknown key ${key}`);
  }
});

test("parsePluginConfig applies safe defaults and falls back on malformed runtime values", () => {
  const defaults = parsePluginConfig(undefined);
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.layout, "codeshape");
  assert.equal(defaults.width, 56);
  assert.deepEqual(defaults.kinds, ["final", "block"]);
  assert.equal(defaults.binaryPath, undefined);
  assert.equal(defaults.softBudgetMs, 1500);
  assert.equal(defaults.budgetKiB, 256);
  assert.equal(defaults.budgetBytes, 256 * 1024);

  const invalid = parsePluginConfig({
    enabled: "yes",
    layout: "bogus",
    width: 0,
    kinds: ["final", "invalid", "final", "tool"],
    softBudgetMs: 999999,
    budgetKiB: 1,
    binaryPath: "/bad\0path",
    channels: {
      __proto__: { enabled: true },
      constructor: { enabled: true },
      telegram: { enabled: true, layout: "calm-codeprose", width: 48 },
    },
  });

  assert.equal(invalid.enabled, false);
  assert.equal(invalid.layout, "codeshape");
  assert.equal(invalid.width, 56);
  assert.deepEqual(invalid.kinds, ["final", "tool"]);
  assert.equal(invalid.softBudgetMs, 1500);
  assert.equal(invalid.budgetKiB, 256);
  assert.equal(invalid.binaryPath, undefined);
  assert.deepEqual(invalid.channels.telegram, {
    enabled: true,
    layout: "calm",
    width: 48,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(invalid.channels, "constructor"), false);
});

test("parseLayoutMode accepts canonical names and engine aliases; parseWidth bounds 20..120", () => {
  assert.equal(parseLayoutMode("ordinary"), "plain");
  assert.equal(parseLayoutMode("clause-breaks"), "clauses");
  assert.equal(parseLayoutMode("clause_breaks"), "clauses");
  assert.equal(parseLayoutMode("calm_codeprose"), "calm");
  assert.equal(parseLayoutMode("codeprose"), "calm");
  assert.equal(parseLayoutMode("unknown"), undefined);

  assert.equal(parseWidth(20), 20);
  assert.equal(parseWidth("120"), 120);
  assert.equal(parseWidth(19), undefined);
  assert.equal(parseWidth(121), undefined);
  assert.equal(parseWidth(56.5), undefined);
  assert.equal(parseWidth("56px"), undefined);
});

test("resolveEffectiveSettings enforces session > channel > global > disabled precedence", () => {
  const cfg = parsePluginConfig({
    enabled: false,
    layout: "codeshape",
    width: 56,
    channels: {
      telegram: { enabled: true, layout: "clauses", width: 48 },
      slack: { enabled: false, layout: "calm", width: 64 },
    },
  });

  // 1. Default disabled when nothing matches
  assert.deepEqual(resolveEffectiveSettings(cfg, "whatsapp", undefined), {
    enabled: false,
    enabledSource: "disabled",
    layout: "codeshape",
    width: 56,
  });

  // 2. Global enabled applies when no channel or session override exists
  const globalOn = parsePluginConfig({ ...cfg, enabled: true });
  assert.deepEqual(resolveEffectiveSettings(globalOn, "whatsapp", undefined), {
    enabled: true,
    enabledSource: "global",
    layout: "codeshape",
    width: 56,
  });

  // 3. Channel override beats global (both enabling and disabling, case-insensitive lookup)
  assert.deepEqual(resolveEffectiveSettings(cfg, "Telegram", undefined), {
    enabled: true,
    enabledSource: "channel",
    layout: "clauses",
    width: 48,
  });
  assert.deepEqual(resolveEffectiveSettings(globalOn, "slack", undefined), {
    enabled: false,
    enabledSource: "channel",
    layout: "calm",
    width: 64,
  });

  // 4. Session override beats channel and global (both enabling and disabling)
  assert.deepEqual(resolveEffectiveSettings(globalOn, "slack", { enabled: true }), {
    enabled: true,
    enabledSource: "session",
    layout: "calm",
    width: 64,
  });
  assert.deepEqual(
    resolveEffectiveSettings(cfg, "telegram", { enabled: false, layout: "plain", width: 72 }),
    {
      enabled: false,
      enabledSource: "session",
      layout: "plain",
      width: 72,
    },
  );

  // 5. Partial session override inherits enablement from channel/global
  assert.deepEqual(resolveEffectiveSettings(cfg, "telegram", { width: 40 }), {
    enabled: true,
    enabledSource: "channel",
    layout: "clauses",
    width: 40,
  });
});

test("extractAgentIdFromSessionKey parses scoped keys and returns undefined for unscoped keys", () => {
  assert.equal(extractAgentIdFromSessionKey("agent:dobo:dashboard:1234"), "dobo");
  assert.equal(extractAgentIdFromSessionKey("agent:main:telegram:dm:42"), "main");
  assert.equal(extractAgentIdFromSessionKey("global"), undefined);
  assert.equal(extractAgentIdFromSessionKey(undefined), undefined);
});

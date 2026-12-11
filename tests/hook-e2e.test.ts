import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pluginEntry, {
  REPLY_PAYLOAD_HOOK_PRIORITY,
  registerCodeshapePlugin,
} from "../src/index.ts";
import { SubprocessCodeshapeEngine } from "../src/engine.ts";
import { createFakeOpenClawHost } from "./support/fake-host.ts";
import { waitForPidGone } from "./support/process-helpers.ts";
import { requireTestCodeshapeBinary } from "./support/test-binary.ts";

test("default definePluginEntry export validates configSchema and registers only reply_payload_sending at priority -100", () => {
  assert.equal(pluginEntry.id, "codeshape");
  assert.equal(typeof pluginEntry.register, "function");

  const schema = pluginEntry.configSchema;
  assert.ok(schema?.safeParse);
  assert.equal(
    schema.safeParse({
      enabled: true,
      layout: "codeshape",
      width: 56,
      kinds: ["final", "block"],
      channels: { telegram: { enabled: true, width: 48 } },
      softBudgetMs: 1500,
      budgetKiB: 256,
    }).success,
    true,
  );
  assert.equal(schema.safeParse({ unknownField: 123 }).success, false);
  assert.equal(schema.safeParse({ width: 10 }).success, false);
  assert.equal(schema.safeParse({ layout: "invalid" }).success, false);

  const host = createFakeOpenClawHost({ enabled: false });
  pluginEntry.register(host.api);

  assert.equal(host.hooks.length, 1);
  assert.equal(host.hooks[0]!.hookName, "reply_payload_sending");
  assert.equal(host.hooks[0]!.priority, REPLY_PAYLOAD_HOOK_PRIORITY);
  assert.equal(host.hooks[0]!.priority, -100);
  assert.equal(host.commands.has("codeshape"), true);
  assert.equal(host.extensions.length, 1);
});

test("end-to-end channel harness: priority composition, prose shaping, metadata preservation, and protected matrix", async () => {
  const bin = requireTestCodeshapeBinary();
  const host = createFakeOpenClawHost({
    enabled: true,
    layout: "codeshape",
    width: 56,
    binaryPath: bin,
  });

  // Upstream higher-priority plugin appends a disclaimer before codeshape (-100) runs.
  host.registerExternalHook(
    "reply_payload_sending",
    async (rawEvent) => {
      const ev = rawEvent as { payload: { text?: string }; kind: string };
      if (ev.kind === "final" && ev.payload.text && ev.payload.text.includes("APPEND_DISCLAIMER")) {
        return {
          payload: {
            ...ev.payload,
            text:
              ev.payload.text.replace("APPEND_DISCLAIMER", "") +
              "\n\nNote: this response was checked automatically before channel delivery.",
          },
        };
      }
      return undefined;
    },
    10,
  );

  pluginEntry.register(host.api);

  // (a) Prose-only final payload -> shaped output matching CLI, preserving non-text fields
  const prose =
    "When a system formats agent responses deterministically, it preserves rich metadata while shaping ordinary prose into readable clauses.";
  const expectedCli = spawnSync(bin, ["--layout", "codeshape", "--width", "56"], {
    input: prose,
    encoding: "utf8",
  }).stdout.replace(/\n$/, "");

  const proseDelivery = await host.deliverReply({
    kind: "final",
    channel: "telegram",
    runId: "run-prose-1",
    payload: {
      text: prose,
      mediaUrl: "https://example.com/diagram.png",
      mediaUrls: ["https://example.com/diagram.png"],
      replyToId: "msg-42",
      delivery: { pin: true } as never,
      presentation: { kind: "card" } as never,
      fallbackText: {
        text: "Although native presentation carries structured fields, fallback prose should also be shaped cleanly for plain adapters.",
      },
    },
  });

  assert.equal(proseDelivery.payload.text, expectedCli);
  assert.equal(proseDelivery.payload.mediaUrl, "https://example.com/diagram.png");
  assert.deepEqual(proseDelivery.payload.mediaUrls, ["https://example.com/diagram.png"]);
  assert.equal(proseDelivery.payload.replyToId, "msg-42");
  assert.deepEqual(proseDelivery.payload.delivery, { pin: true });
  assert.deepEqual(proseDelivery.payload.presentation, { kind: "card" });
  assert.equal("trustedLocalMedia" in proseDelivery.payload, false);
  assert.ok(proseDelivery.payload.fallbackText?.text.includes("\n  "));

  // Higher-priority plugin mutation runs before codeshape (-100) and gets shaped once
  const composed = await host.deliverReply({
    kind: "final",
    channel: "slack",
    runId: "run-compose-1",
    payload: {
      text: "Here is the primary answer with a clause that wraps nicely.APPEND_DISCLAIMER",
    },
  });
  assert.ok(composed.payload.text?.includes("Note: this response was checked automatically"));
  assert.ok(composed.payload.text?.includes("\n  "));

  // (b) Protected matrix through the registered handler
  const fenced = [
    "```ts",
    "export const wideLineThatExceedsOneHundredColumnsByFarToProveZeroWrappingInsideFencedBlocks = 'preserve-exact-bytes-1234567890';",
    "```",
  ].join("\n");
  const table = "| Feature | Behavior |\n| --- | --- |\n| Tables | Preserved byte-exact |";
  const media = "MEDIA:/workspace/output/report.png";
  const embed = '[embed ref="cv_999" title="Interactive chart embed" /]';
  const replyTag = "[[reply_to_current]]";
  const detailsOpen = "<details>";
  const summaryLine = "<summary>Diagnostics</summary>";
  const detailsClose = "</details>";
  const bareUrl = "https://docs.openclaw.ai/reference/rich-output-protocol/very/long/path/that/must/not/wrap";

  const matrixText = [
    replyTag,
    "",
    "When formatting mixed Markdown payloads, the handler shapes prose while keeping every protected directive intact.",
    "",
    fenced,
    "",
    table,
    "",
    media,
    "",
    embed,
    "",
    detailsOpen,
    summaryLine,
    "",
    "Diagnostic prose inside details is shaped while tags stay verbatim at column zero.",
    "",
    detailsClose,
    "",
    `Reference URL: ${bareUrl} for verification.`,
    "",
    "> Blockquote prose with multiple clauses should keep its quote marker on every shaped line.",
  ].join("\n");

  const matrixDelivery = await host.deliverReply({
    kind: "final",
    channel: "telegram",
    runId: "run-matrix-1",
    payload: { text: matrixText },
  });

  const out = matrixDelivery.payload.text ?? "";
  assert.notEqual(out, matrixText);
  for (const piece of [fenced, table, media, embed, replyTag, detailsOpen, summaryLine, detailsClose, bareUrl]) {
    assert.ok(out.includes(piece), `handler altered protected piece: ${piece}`);
  }
  assert.ok(out.split("\n").filter((l) => l.startsWith("> ")).length >= 2);
});

test("handler returns undefined for empty/whitespace, media-only, delta, voice, tool kind, and incomplete streamed blocks", async () => {
  const bin = requireTestCodeshapeBinary();
  const host = createFakeOpenClawHost({
    enabled: true,
    binaryPath: bin,
    kinds: ["final", "block"],
  });
  pluginEntry.register(host.api);

  const cases: Array<{ name: string; kind: "final" | "block" | "tool"; payload: Record<string, unknown> }> = [
    { name: "empty text", kind: "final", payload: { text: "" } },
    { name: "whitespace-only", kind: "final", payload: { text: "   \n\t  " } },
    { name: "media-only", kind: "final", payload: { mediaUrl: "https://example.com/a.png" } },
    {
      name: "textMode delta",
      kind: "block",
      payload: { text: "Streaming delta fragment with enough words to wrap if not skipped.", textMode: "delta" },
    },
    {
      name: "audioAsVoice flag",
      kind: "final",
      payload: { text: "Spoken voice message text that must not be shaped.", audioAsVoice: true },
    },
    {
      name: "[[audio_as_voice]] directive",
      kind: "final",
      payload: { text: "[[audio_as_voice]]\nSpoken voice message text that must not be shaped." },
    },
    {
      name: "audio-only TTS hidden spokenText",
      kind: "final",
      payload: {
        text: "Hidden spoken transcript for audio-only TTS.",
        spokenText: "Hidden spoken transcript for audio-only TTS.",
        mediaUrl: "https://example.com/reply.ogg",
      },
    },
    {
      name: "ttsSupplement payload",
      kind: "final",
      payload: {
        text: "Supplemental TTS transcript.",
        ttsSupplement: { mode: "auto" },
      },
    },
    {
      name: "tool kind excluded by default kinds",
      kind: "tool",
      payload: { text: "Tool output payload with enough words to wrap if tool kind were enabled." },
    },
    {
      name: "streamed block with unclosed code fence",
      kind: "block",
      payload: { text: "Intro prose with enough words to wrap cleanly.\n\n```ts\nconst x = 1;" },
    },
    {
      name: "streamed block with unclosed <details>",
      kind: "block",
      payload: { text: "<details><summary>Open</summary>\nPartial disclosure body with many words." },
    },
  ];

  for (const c of cases) {
    const res = await host.deliverReply({
      kind: c.kind,
      channel: "telegram",
      runId: `run-skip-${c.name}`,
      payload: c.payload as never,
    });
    assert.equal(res.rawHookResults[0], undefined, `expected undefined for case: ${c.name}`);
  }
});

test("replay guard prevents double-shaping on (runId, kind, sha256(text)) replay", async () => {
  const bin = requireTestCodeshapeBinary();
  const host = createFakeOpenClawHost({ enabled: true, binaryPath: bin });
  pluginEntry.register(host.api);

  const original =
    "When a delivery retry sends an already-shaped payload back through the hook, the replay guard must return undefined so continuation indentation is never flattened.";

  const pass1 = await host.deliverReply({
    kind: "final",
    channel: "telegram",
    runId: "run-replay-1",
    payload: { text: original },
  });
  assert.ok(pass1.rawHookResults[0]?.payload?.text);
  const shaped = pass1.payload.text!;
  assert.notEqual(shaped, original);

  // Exact replay of shaped output with same (runId, kind) returns undefined & preserves exact bytes
  const replay = await host.deliverReply({
    kind: "final",
    channel: "telegram",
    runId: "run-replay-1",
    payload: { text: shaped },
  });
  assert.equal(replay.rawHookResults[0], undefined);
  assert.equal(replay.payload.text, shaped);

  // Same text under a different runId is NOT blocked by run-replay-1's record
  const freshRun = await host.deliverReply({
    kind: "final",
    channel: "telegram",
    runId: "run-replay-2",
    payload: { text: original },
  });
  assert.equal(freshRun.payload.text, shaped);
});

test("fail-open on engine error, timeout (zero leaked processes), >256KiB cap, and malformed text without leaking content to logs", async () => {
  const secretMarker = "SUPER_SECRET_USER_CONTENT_DO_NOT_LOG_98765";

  // 1. Missing binary -> fail-open
  const missingHost = createFakeOpenClawHost({
    enabled: true,
    binaryPath: "/nonexistent/codeshape-missing",
  });
  pluginEntry.register(missingHost.api);
  const missingRes = await missingHost.deliverReply({
    kind: "final",
    channel: "telegram",
    runId: "run-err-1",
    payload: { text: `Confidential note ${secretMarker} with enough words to trigger shaping.` },
  });
  assert.equal(missingRes.rawHookResults[0], undefined);
  assert.ok(missingHost.logs.some((l) => l.level === "warn" && l.message.includes("ENOENT")));
  for (const log of missingHost.logs) {
    assert.equal(log.message.includes(secretMarker), false, "logs must never contain message text");
  }

  // 2. Stalled engine timeout -> fail-open + zero leaked processes
  const dir = mkdtempSync(join(tmpdir(), "codeshape-hook-timeout-"));
  try {
    const pidFile = join(dir, "pid.txt");
    const stallScript = join(dir, "stall.sh");
    writeFileSync(
      stallScript,
      [
        "#!/bin/sh",
        "sleep 60 &",
        "CHILD_PID=$!",
        `printf '%s %s\n' "$$" "$CHILD_PID" > ${JSON.stringify(pidFile)}`,
        "wait",
      ].join("\n") + "\n",
      "utf8",
    );
    chmodSync(stallScript, 0o755);

    const timeoutHost = createFakeOpenClawHost({
      enabled: true,
      binaryPath: stallScript,
      softBudgetMs: 150,
    });
    pluginEntry.register(timeoutHost.api);

    const timeoutRes = await timeoutHost.deliverReply({
      kind: "final",
      channel: "slack",
      runId: "run-timeout-1",
      payload: { text: `Stalled payload ${secretMarker} with enough text to invoke engine.` },
    });
    assert.equal(timeoutRes.rawHookResults[0], undefined);
    assert.ok(timeoutHost.logs.some((l) => l.level === "warn" && l.message.includes("TIMEOUT")));
    for (const log of timeoutHost.logs) {
      assert.equal(log.message.includes(secretMarker), false);
    }

    const pids = readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number);
    assert.equal(pids.length, 2);
    for (const pid of pids) {
      assert.equal(await waitForPidGone(pid), true, `leaked process pid=${pid} after hook timeout`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 3. >256 KiB payload, NUL byte, and unpaired surrogate -> bypass fail-open
  const bin = requireTestCodeshapeBinary();
  const guardHost = createFakeOpenClawHost({
    enabled: true,
    binaryPath: bin,
    budgetKiB: 256,
  });
  pluginEntry.register(guardHost.api);

  const oversized = "Word ".repeat(60000); // > 256 KiB
  assert.ok(Buffer.byteLength(oversized, "utf8") > 256 * 1024);
  const bigRes = await guardHost.deliverReply({
    kind: "final",
    channel: "telegram",
    runId: "run-big-1",
    payload: { text: oversized },
  });
  assert.equal(bigRes.rawHookResults[0], undefined);
  assert.ok(guardHost.logs.some((l) => l.message.includes("exceeds_budget")));

  const nulRes = await guardHost.deliverReply({
    kind: "final",
    channel: "telegram",
    runId: "run-nul-1",
    payload: { text: "Hello\0world with enough prose to otherwise wrap." },
  });
  assert.equal(nulRes.rawHookResults[0], undefined);

  const badUtf8Res = await guardHost.deliverReply({
    kind: "final",
    channel: "telegram",
    runId: "run-utf8-1",
    payload: { text: "Unpaired surrogate \uD800 inside prose." },
  });
  assert.equal(badUtf8Res.rawHookResults[0], undefined);
});

test("toggle precedence end-to-end: session (/codeshape) > channel > global > disabled, plus missing sessionKey fallback", async () => {
  const bin = requireTestCodeshapeBinary();
  const host = createFakeOpenClawHost({
    enabled: false,
    layout: "codeshape",
    width: 56,
    channels: {
      telegram: { enabled: true, layout: "codeshape", width: 48 },
    },
  });
  registerCodeshapePlugin(host.api, {
    engine: new SubprocessCodeshapeEngine({ binaryPath: bin }),
  });

  const sample =
    "When toggle precedence layers session, channel, and global settings, the most specific scope must always decide whether prose is shaped.";

  const telegramSession = "agent:dobo:telegram:dm:501";
  const whatsappSession = "agent:dobo:whatsapp:dm:502";
  host.seedSession(telegramSession, { agentId: "dobo" });
  host.seedSession(whatsappSession, { agentId: "dobo" });

  // Missing sessionKey on telegram -> falls back to telegram channel config (enabled: true)
  const noSessionTelegram = await host.deliverReply({
    kind: "final",
    channel: "telegram",
    runId: "run-prec-1",
    payload: { text: sample },
  });
  assert.ok(noSessionTelegram.rawHookResults[0]?.payload?.text);
  assert.notEqual(noSessionTelegram.payload.text, sample);

  // Missing sessionKey on whatsapp -> falls back to global config (enabled: false)
  const noSessionWhatsapp = await host.deliverReply({
    kind: "final",
    channel: "whatsapp",
    runId: "run-prec-2",
    payload: { text: sample },
  });
  assert.equal(noSessionWhatsapp.rawHookResults[0], undefined);

  // /codeshape off on telegram session overrides channel enabled: true
  await host.runCommand("codeshape", {
    channel: "telegram",
    agentId: "dobo",
    sessionKey: telegramSession,
    args: "off",
  });
  const telegramSessionOff = await host.deliverReply({
    kind: "final",
    channel: "telegram",
    sessionKey: telegramSession,
    runId: "run-prec-3",
    payload: { text: sample },
  });
  assert.equal(telegramSessionOff.rawHookResults[0], undefined);

  // /codeshape on on whatsapp session overrides global enabled: false
  await host.runCommand("codeshape", {
    channel: "whatsapp",
    agentId: "dobo",
    sessionKey: whatsappSession,
    args: "on",
  });
  const whatsappSessionOn = await host.deliverReply({
    kind: "final",
    channel: "whatsapp",
    sessionKey: whatsappSession,
    runId: "run-prec-4",
    payload: { text: sample },
  });
  assert.ok(whatsappSessionOn.rawHookResults[0]?.payload?.text);
  assert.notEqual(whatsappSessionOn.payload.text, sample);
});

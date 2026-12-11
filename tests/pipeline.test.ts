import assert from "node:assert/strict";
import test from "node:test";
import { SubprocessCodeshapeEngine } from "../src/engine.ts";
import {
  hasUnclosedCodeFence,
  hasUnclosedDetailsTag,
  hasUnprotectedAudioAsVoiceDirective,
  maskInlineTokens,
  restoreInlineTokens,
  segmentMarkdown,
  shapeMarkdown,
} from "../src/pipeline.ts";
import { sha256Hex } from "../src/replay-guard.ts";
import type { CodeshapeEngine } from "../src/types.ts";
import { requireTestCodeshapeBinary } from "./support/test-binary.ts";

function makeRealEngine(): CodeshapeEngine {
  return new SubprocessCodeshapeEngine({ binaryPath: requireTestCodeshapeBinary() });
}

test("shapeMarkdown preserves every block-level and inline protected construct byte-exact", async () => {
  const engine = makeRealEngine();

  const fencedLong = [
    "```ts",
    "const extremelyLongIdentifierForTestingCodeFencePreservationWithoutAnyWrappingOrBoxDrawing = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];",
    "```",
  ].join("\n");

  const nestedFence = [
    "````markdown",
    "Example nested fence:",
    "```sh",
    "echo 'must remain untouched inside outer 4-backtick fence even when line exceeds 80 columns easily'",
    "```",
    "````",
  ].join("\n");

  const tildeFence = [
    "~~~json",
    '{"very_long_key_name_for_tilde_fence": "this value is intentionally wider than fifty-six columns to verify tilde fences"}',
    "~~~",
  ].join("\n");

  const indentedCode = [
    "    const indentedCodeLineMustNotBeReshapedOrWrappedEvenWhenExceedingFiftySixColumns = true;",
    "    return indentedCodeLineMustNotBeReshapedOrWrappedEvenWhenExceedingFiftySixColumns;",
  ].join("\n");

  const gfmTable = [
    "| Column Name | Very Detailed Description Header | Status |",
    "| :--- | :---: | ---: |",
    "| reply_payload_sending | Preserves GFM tables byte-exact so channel markdown.tables IR still works | active |",
    "| codeshape | Deterministic clause layout engine for unprotected prose blocks | ready |",
  ].join("\n");

  const shortMedia = "MEDIA:/workspace/chart.png";
  const longQuotedMedia =
    'MEDIA:"https://cdn.example.com/artifacts/2026/12/11/very-long-generated-report-video-export.mp4?token=abc1234567890,"';
  const inboundMedia = "  MEDIA:media://inbound/att_0123456789abcdef";

  const embedLine =
    '[embed ref="cv_1234567890" title="Deployment status dashboard with a long title exceeding 56 columns" /]';

  const replyCurrent = "[[reply_to_current]]";
  const replyId = "[[reply_to:msg_9876543210]]";
  const audioDirective = "[[audio_as_voice]]";

  const longUrl =
    "https://docs.openclaw.ai/plugins/hooks/messages?section=reply_payload_sending&example=(balanced_parens)&detail=very_long_query_value";
  const mdLink =
    "[OpenClaw hook docs](https://docs.openclaw.ai/plugins/hooks/reference?anchor=reply-payload-sending#timeout-policy)";
  const slackMention = "<@U01234567>";
  const slackChannel = "<#C01234567|engineering>";
  const slackLink = "<https://status.openclaw.ai/incidents/2026-12-11/long-incident-slug|Status Page>";
  const inlineCode = "`const keep_exact = 'https://example.com/not-a-bare-url [[audio_as_voice]]';`";

  const doc = [
    replyCurrent,
    "",
    "When the plugin shapes outbound Markdown replies, it isolates prose paragraphs cleanly so surrounding rich directives never break.",
    "",
    fencedLong,
    "",
    nestedFence,
    "",
    tildeFence,
    "",
    indentedCode,
    "",
    gfmTable,
    "",
    shortMedia,
    longQuotedMedia,
    inboundMedia,
    "",
    embedLine,
    "",
    "<details>",
    "<summary>Technical trace for diagnostic review</summary>",
    "",
    "Inside a disclosure block, inner prose paragraphs should still be shaped cleanly while the opening and closing tags stay at column zero.",
    "",
    "</details>",
    "",
    `Read ${longUrl} or see ${mdLink} and ping ${slackMention} in ${slackChannel} (${slackLink}) using ${inlineCode} before releasing.`,
    "",
    "> When a blockquote contains multiple clauses, stripping the quote prefix lets codeshape wrap it cleanly at the narrower effective width.",
    ">",
    "> > Nested blockquotes also preserve their quote markers while shaping inner clauses cleanly at width minus four.",
    "",
    replyId,
    audioDirective,
    "",
  ].join("\n");

  const shaped1 = await shapeMarkdown(doc, engine, {
    layout: "codeshape",
    width: 56,
    timeoutMs: 3000,
  });
  const shaped2 = await shapeMarkdown(doc, engine, {
    layout: "codeshape",
    width: 56,
    timeoutMs: 3000,
  });

  // Determinism across repeated runs
  assert.equal(sha256Hex(shaped1), sha256Hex(shaped2));

  // Unprotected prose actually changed into multi-line shaped clauses
  assert.notEqual(shaped1, doc);
  assert.ok(shaped1.includes("When the plugin shapes outbound Markdown replies,\n"));

  // Every protected block and inline construct preserved byte-exact
  for (const [label, expected] of [
    ["fenced code (>100 cols)", fencedLong],
    ["nested backtick fence", nestedFence],
    ["tilde fence", tildeFence],
    ["indented code block", indentedCode],
    ["GFM table", gfmTable],
    ["short MEDIA line", `\n${shortMedia}\n`],
    ["long quoted MEDIA line", `\n${longQuotedMedia}\n`],
    ["inbound MEDIA line", `\n${inboundMedia}\n`],
    ["[embed ...] directive", `\n${embedLine}\n`],
    ["[[reply_to_current]] at col 0", `${replyCurrent}\n`],
    ["[[reply_to:<id>]] at col 0", `\n${replyId}\n`],
    ["[[audio_as_voice]] at col 0", `\n${audioDirective}\n`],
    ["<details> opening tag", "\n<details>\n"],
    ["<summary> tag line", "\n<summary>Technical trace for diagnostic review</summary>\n"],
    ["</details> closing tag", "\n</details>\n"],
    ["long bare URL", longUrl],
    ["Markdown link target", "(https://docs.openclaw.ai/plugins/hooks/reference?anchor=reply-payload-sending#timeout-policy)"],
    ["Slack user mention", slackMention],
    ["Slack channel mention", slackChannel],
    ["Slack formatted link", slackLink],
    ["inline code span", inlineCode],
  ] as const) {
    assert.ok(shaped1.includes(expected), `protected construct altered: ${label}`);
  }

  // Blockquotes retain `> ` prefix on every emitted line (single and nested)
  const lines = shaped1.split("\n");
  const quoteLines = lines.filter((l) => l.startsWith(">"));
  assert.ok(quoteLines.length >= 4, "expected shaped multi-line blockquote output");
  assert.ok(quoteLines.some((l) => l.startsWith(">   ")), "expected shaped continuation indent inside blockquote");
  assert.ok(quoteLines.some((l) => l.startsWith("> > ")), "expected nested blockquote markers preserved");

  // CommonMark indentation invariant: outside indented-code blocks, never emit
  // a blank line immediately followed by a 4-space-indented shaped prose line.
  const outSegments = segmentMarkdown(shaped1);
  const nonCodeIndented = outSegments.filter(
    (s) => s.kind === "indented-code" && !s.lines.some((l) => l.text.includes("indentedCodeLineMustNotBeReshaped")),
  );
  assert.equal(nonCodeIndented.length, 0, "shaped prose must never create accidental CommonMark indented code blocks");
});

test("unclosed code fence protects the remainder of the document verbatim while shaping earlier prose", async () => {
  const engine = makeRealEngine();
  const unclosedTail = [
    "```python",
    "def unclosed_function_with_a_very_long_signature_that_must_never_be_wrapped(first_arg, second_arg, third_arg):",
    "    return first_arg + second_arg + third_arg",
  ].join("\n");
  const doc =
    "Before the unclosed fence starts, this introductory prose paragraph should still be formatted into clean clauses.\n\n" +
    unclosedTail;

  assert.equal(hasUnclosedCodeFence(doc), true);
  const shaped = await shapeMarkdown(doc, engine, {
    layout: "codeshape",
    width: 56,
    timeoutMs: 1500,
  });
  assert.ok(shaped.endsWith(unclosedTail), "unclosed fence tail must remain byte-exact");
  assert.notEqual(shaped, doc, "prose before unclosed fence should still be shaped");
});

test("hasUnclosedDetailsTag and hasUnprotectedAudioAsVoiceDirective ignore fenced and inline code", () => {
  assert.equal(hasUnclosedDetailsTag("<details><summary>Open</summary>\nBody without close"), true);
  assert.equal(hasUnclosedDetailsTag("<details><summary>Closed</summary>\nBody\n</details>"), false);
  assert.equal(hasUnclosedDetailsTag("```html\n<details><summary>Example\n```"), false);
  assert.equal(hasUnclosedDetailsTag("Mention `<details>` in inline code."), false);

  assert.equal(hasUnprotectedAudioAsVoiceDirective("[[audio_as_voice]]\nHello"), true);
  assert.equal(hasUnprotectedAudioAsVoiceDirective("Inline [[audio_as_voice]] directive."), true);
  assert.equal(hasUnprotectedAudioAsVoiceDirective("Mention `[[audio_as_voice]]` in code."), false);
  assert.equal(hasUnprotectedAudioAsVoiceDirective("```text\n[[audio_as_voice]]\n```"), false);
});

test("inline masking avoids placeholder collisions and fails safe if an engine corrupts placeholders", async () => {
  const inputWithCollision =
    "Literal CSHAPE0Z text beside https://example.com/path/that/must/stay/intact/even/at/narrow/width today.";
  const masked = maskInlineTokens(inputWithCollision);
  assert.equal(masked.tokens.length, 1);
  assert.notEqual(masked.tokens[0]!.placeholder, "CSHAPE0Z");
  assert.equal(restoreInlineTokens(masked.maskedText, masked.tokens), inputWithCollision);

  // Real narrow width (20 cols) with long Markdown link preserves exact link target
  const realEngine = makeRealEngine();
  const narrowInput =
    "Check [superlonglinklabel](https://example.com/a/very/long/url/segment/that/exceeds/twenty/columns) right now.";
  const narrowShaped = await shapeMarkdown(narrowInput, realEngine, {
    layout: "codeshape",
    width: 20,
    timeoutMs: 1500,
  });
  assert.ok(
    narrowShaped.includes("](https://example.com/a/very/long/url/segment/that/exceeds/twenty/columns)"),
    "narrow width must still preserve Markdown link target verbatim",
  );
  assert.equal(narrowShaped.includes("CSHAPE"), false, "no raw placeholder may leak into output");

  // Corrupting engine triggers fail-safe fallback to unshaped prose
  const corruptEngine: CodeshapeEngine = {
    name: "corrupt-stub",
    async shape() {
      return "corrupted output missing placeholder\n";
    },
  };
  const fallback = await shapeMarkdown(
    "Visit https://example.com/keep-me for documentation.",
    corruptEngine,
    { layout: "codeshape", width: 56, timeoutMs: 1500 },
  );
  assert.equal(fallback, "Visit https://example.com/keep-me for documentation.");
});

test("non-standalone MEDIA lines remain ordinary prose and 4-space continuation guard prevents accidental code blocks", async () => {
  const nonStandalone = [
    "**MEDIA:/workspace/image.png**",
    "`MEDIA:/workspace/image.png`",
    "Here is your image: MEDIA:/workspace/image.png",
  ].join("\n");
  const segs = segmentMarkdown(nonStandalone);
  assert.equal(segs.length, 1);
  assert.equal(segs[0]!.kind, "prose");

  // Force an engine response whose line after a blank line starts with 4 spaces
  const indentingEngine: CodeshapeEngine = {
    name: "indent-stub",
    async shape() {
      return "    indented continuation line\n";
    },
  };
  const shaped = await shapeMarkdown(
    "First paragraph.\n\nSecond paragraph.",
    indentingEngine,
    { layout: "codeshape", width: 56, timeoutMs: 1500 },
  );
  const outSegs = segmentMarkdown(shaped);
  assert.equal(
    outSegs.some((s) => s.kind === "indented-code"),
    false,
    "shaped prose after blank line must not turn into CommonMark indented code block",
  );
});

import { CodeshapeTimeoutError } from "./engine.ts";
import {
  MIN_WIDTH,
  type BlockSegment,
  type CodeshapeEngine,
  type InlineMaskResult,
  type LayoutMode,
  type LineRecord,
  type MaskedToken,
} from "./types.ts";

const BLANK_LINE_RE = /^[ \t]*$/;
const INDENTED_CODE_RE = /^(?: {4}|\t)/;
const OPENING_FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const MEDIA_LINE_RE = /^ {0,3}MEDIA:/;
const STANDALONE_EMBED_RE = /^ {0,3}\[embed(?:\s+(?:[^\]"']|"[^"]*"|'[^']*')*)?\s*\/?\][ \t]*$/;
const STANDALONE_DIRECTIVE_RE =
  /^ {0,3}(?:\[\[(?:reply_to_current|reply_to:[^\]]+|audio_as_voice)\]\][ \t]*)+$/;
const STANDALONE_DETAILS_TAG_RE = /^ {0,3}<\/?details(?:\s+[^>]*)?>[ \t]*$/i;
const STANDALONE_SUMMARY_LINE_RE = /^ {0,3}<summary(?:\s+[^>]*)?>.*<\/summary>[ \t]*$/i;
const STANDALONE_DETAILS_SUMMARY_RE =
  /^ {0,3}<details(?:\s+[^>]*)?>[ \t]*<summary(?:\s+[^>]*)?>.*<\/summary>(?:.*<\/details>)?[ \t]*$/i;
const MULTILINE_SUMMARY_OPEN_RE =
  /^ {0,3}(?:<details(?:\s+[^>]*)?>[ \t]*)?<summary(?:\s+[^>]*)?>/i;
const SUMMARY_CLOSE_RE = /<\/summary>/i;
const BLOCKQUOTE_LINE_RE = /^ {0,3}>/;
const BLOCKQUOTE_STRIP_RE = /^ {0,3}> ?/;

const INLINE_DIRECTIVE_RE = /^\[\[(?:reply_to_current|reply_to:[^\]]+|audio_as_voice)\]\]/;
const SLACK_TOKEN_RE =
  /^<(?:@[A-Z0-9._-]+(?:\|[^>\n]+)?|#[A-Z0-9._-]+(?:\|[^>\n]+)?|!(?:here|channel|everyone|subteam\^[^>\n]+|date\^[^>\n]+)(?:\|[^>\n]+)?|https?:\/\/[^>\s]+(?:\|[^>\n]+)?)>/;
const BARE_URL_RE = /^https?:\/\/[^\s<>]+/;

export function splitLines(text: string): LineRecord[] {
  if (text.length === 0) {
    return [];
  }
  const lines: LineRecord[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\r" && text[i + 1] === "\n") {
      lines.push({ text: text.slice(start, i), eol: "\r\n" });
      i++;
      start = i + 1;
    } else if (ch === "\n") {
      lines.push({ text: text.slice(start, i), eol: "\n" });
      start = i + 1;
    }
  }
  if (start < text.length) {
    lines.push({ text: text.slice(start), eol: "" });
  }
  return lines;
}

export function joinLines(lines: readonly LineRecord[]): string {
  let out = "";
  for (const line of lines) {
    out += line.text + line.eol;
  }
  return out;
}

function matchOpeningFence(line: string): { char: string; len: number } | null {
  const m = OPENING_FENCE_RE.exec(line);
  if (!m) {
    return null;
  }
  const marker = m[1]!;
  const info = m[2] ?? "";
  const char = marker[0]!;
  if (char === "`" && info.includes("`")) {
    return null;
  }
  return { char, len: marker.length };
}

function isClosingFence(line: string, char: string, minLen: number): boolean {
  const m = /^ {0,3}([`~]+)[ \t]*$/.exec(line);
  if (!m) {
    return false;
  }
  const marker = m[1]!;
  return marker[0] === char && marker.length >= minLen;
}

function isTableSeparatorLine(line: string): boolean {
  if (INDENTED_CODE_RE.test(line) || !line.includes("|")) {
    return false;
  }
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) {
    trimmed = trimmed.slice(1);
  }
  if (trimmed.endsWith("|")) {
    trimmed = trimmed.slice(0, -1);
  }
  if (trimmed.length === 0) {
    return false;
  }
  const cells = trimmed.split("|");
  return cells.length >= 1 && cells.every((cell) => /^[ \t]*:?-{1,}:?[ \t]*$/.test(cell));
}

function isNonTableBlockStarter(line: string): boolean {
  return (
    BLANK_LINE_RE.test(line) ||
    INDENTED_CODE_RE.test(line) ||
    matchOpeningFence(line) !== null ||
    MEDIA_LINE_RE.test(line) ||
    STANDALONE_EMBED_RE.test(line) ||
    STANDALONE_DIRECTIVE_RE.test(line) ||
    STANDALONE_DETAILS_TAG_RE.test(line) ||
    STANDALONE_SUMMARY_LINE_RE.test(line) ||
    STANDALONE_DETAILS_SUMMARY_RE.test(line) ||
    MULTILINE_SUMMARY_OPEN_RE.test(line) ||
    BLOCKQUOTE_LINE_RE.test(line)
  );
}

function isTableRowLine(line: string): boolean {
  if (isNonTableBlockStarter(line)) {
    return false;
  }
  return /(?:^|[^\\])\|/.test(line);
}

/**
 * Splits a Markdown document into ordered block segments so protected blocks
 * bypass codeshape verbatim while prose and blockquotes are isolated cleanly.
 */
export function segmentMarkdown(text: string): BlockSegment[] {
  const lines = splitLines(text);
  const segments: BlockSegment[] = [];
  let i = 0;

  while (i < lines.length) {
    const current = lines[i]!;
    const lineText = current.text;

    // 1. Blank lines
    if (BLANK_LINE_RE.test(lineText)) {
      const start = i;
      while (i < lines.length && BLANK_LINE_RE.test(lines[i]!.text)) {
        i++;
      }
      segments.push({ kind: "blank", lines: lines.slice(start, i) });
      continue;
    }

    // 2. Fenced code blocks (``` or ~~~)
    const fence = matchOpeningFence(lineText);
    if (fence) {
      const start = i;
      i++;
      let closed = false;
      while (i < lines.length) {
        if (isClosingFence(lines[i]!.text, fence.char, fence.len)) {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      segments.push({
        kind: "fenced-code",
        lines: lines.slice(start, i),
        unclosed: !closed,
      });
      continue;
    }

    // 3. Indented code blocks (4+ spaces or tab after blank line or block boundary)
    const prevKind = segments[segments.length - 1]?.kind;
    const canStartIndented = prevKind !== "prose";
    if (canStartIndented && INDENTED_CODE_RE.test(lineText)) {
      const start = i;
      let lastIndented = i;
      i++;
      while (i < lines.length) {
        const nextText = lines[i]!.text;
        if (BLANK_LINE_RE.test(nextText)) {
          i++;
          continue;
        }
        if (INDENTED_CODE_RE.test(nextText)) {
          lastIndented = i;
          i++;
          continue;
        }
        break;
      }
      i = lastIndented + 1;
      segments.push({ kind: "indented-code", lines: lines.slice(start, i) });
      continue;
    }

    // 4. Standalone MEDIA: line (0-3 leading spaces)
    if (MEDIA_LINE_RE.test(lineText)) {
      segments.push({ kind: "media-line", lines: [current] });
      i++;
      continue;
    }

    // 5. Standalone [embed ...] line
    if (STANDALONE_EMBED_RE.test(lineText)) {
      segments.push({ kind: "embed", lines: [current] });
      i++;
      continue;
    }

    // 6. Standalone delivery directives ([[reply_to_*]], [[audio_as_voice]])
    if (STANDALONE_DIRECTIVE_RE.test(lineText)) {
      segments.push({ kind: "directive", lines: [current] });
      i++;
      continue;
    }

    // 7. <details> / <summary> tag lines
    if (
      STANDALONE_DETAILS_TAG_RE.test(lineText) ||
      STANDALONE_SUMMARY_LINE_RE.test(lineText) ||
      STANDALONE_DETAILS_SUMMARY_RE.test(lineText)
    ) {
      segments.push({ kind: "html-tag", lines: [current] });
      i++;
      continue;
    }
    if (MULTILINE_SUMMARY_OPEN_RE.test(lineText)) {
      const start = i;
      i++;
      while (i < lines.length && !SUMMARY_CLOSE_RE.test(lines[i]!.text)) {
        i++;
      }
      if (i < lines.length) {
        i++;
      }
      segments.push({ kind: "html-tag", lines: lines.slice(start, i) });
      continue;
    }

    // 8. GFM Markdown table (header + separator + contiguous data rows)
    if (
      isTableRowLine(lineText) &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1]!.text)
    ) {
      const start = i;
      i += 2;
      while (i < lines.length && isTableRowLine(lines[i]!.text)) {
        i++;
      }
      segments.push({ kind: "table", lines: lines.slice(start, i) });
      continue;
    }

    // 9. Blockquote (> ...)
    if (BLOCKQUOTE_LINE_RE.test(lineText)) {
      const start = i;
      while (i < lines.length && BLOCKQUOTE_LINE_RE.test(lines[i]!.text)) {
        i++;
      }
      segments.push({ kind: "blockquote", lines: lines.slice(start, i) });
      continue;
    }

    // 10. Ordinary prose paragraph lines (stop before any protected starter or table)
    const start = i;
    i++;
    while (i < lines.length) {
      const nextText = lines[i]!.text;
      if (isNonTableBlockStarter(nextText)) {
        break;
      }
      if (
        isTableRowLine(nextText) &&
        i + 1 < lines.length &&
        isTableSeparatorLine(lines[i + 1]!.text)
      ) {
        break;
      }
      i++;
    }
    segments.push({ kind: "prose", lines: lines.slice(start, i) });
  }

  return segments;
}

function choosePlaceholderPrefix(text: string): string {
  let prefix = "CSHAPE";
  let suffix = 0;
  while (text.includes(prefix)) {
    suffix++;
    prefix = `CSHAPE${suffix}X`;
  }
  return prefix;
}

function matchInlineCodeSpan(text: string, start: number): number {
  let ticks = 0;
  while (start + ticks < text.length && text[start + ticks] === "`") {
    ticks++;
  }
  let pos = start + ticks;
  while (pos < text.length) {
    if (text[pos] === "`") {
      let closeTicks = 0;
      while (pos + closeTicks < text.length && text[pos + closeTicks] === "`") {
        closeTicks++;
      }
      if (closeTicks === ticks) {
        return pos + closeTicks;
      }
      pos += closeTicks;
      continue;
    }
    pos++;
  }
  return -1;
}

function matchInlineEmbed(text: string, start: number): number {
  if (!text.startsWith("[embed", start)) {
    return -1;
  }
  const after = text[start + 6];
  if (after !== undefined && after !== " " && after !== "\t" && after !== "/" && after !== "]") {
    return -1;
  }
  let pos = start + 6;
  let quote: string | null = null;
  while (pos < text.length) {
    const ch = text[pos]!;
    if (ch === "\n") {
      return -1;
    }
    if (quote !== null) {
      if (ch === "\\") {
        pos += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      pos++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      pos++;
      continue;
    }
    if (ch === "]") {
      return pos + 1;
    }
    pos++;
  }
  return -1;
}

function matchMarkdownLinkTarget(text: string, start: number): number {
  if (text[start] !== "]" || text[start + 1] !== "(") {
    return -1;
  }
  let pos = start + 2;
  let depth = 1;
  let inAngle = false;
  while (pos < text.length) {
    const ch = text[pos]!;
    if (ch === "\\" && pos + 1 < text.length) {
      pos += 2;
      continue;
    }
    if (ch === "\n" && text[pos + 1] === "\n") {
      return -1;
    }
    if (inAngle) {
      if (ch === ">") {
        inAngle = false;
      } else if (ch === "\n") {
        return -1;
      }
      pos++;
      continue;
    }
    if (ch === "<" && pos === start + 2) {
      inAngle = true;
      pos++;
      continue;
    }
    if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) {
        return pos + 1;
      }
    }
    pos++;
  }
  return -1;
}

function trimBareUrlEnd(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const last = raw[end - 1]!;
    if (".,;:!?'\"]".includes(last)) {
      end--;
      continue;
    }
    if (last === ")") {
      const slice = raw.slice(0, end);
      const opens = (slice.match(/\(/g) ?? []).length;
      const closes = (slice.match(/\)/g) ?? []).length;
      if (closes > opens) {
        end--;
        continue;
      }
    }
    break;
  }
  return raw.slice(0, end);
}

/**
 * Replaces fragile inline tokens (code spans, [embed ...], [[...]] directives,
 * Slack angle-bracket tokens, Markdown link targets ](url), and bare URLs)
 * with collision-free atomic placeholders so codeshape never breaks them.
 */
export function maskInlineTokens(text: string): InlineMaskResult {
  const prefix = choosePlaceholderPrefix(text);
  const tokens: MaskedToken[] = [];
  let out = "";
  let i = 0;

  const emitToken = (original: string): void => {
    const placeholder = `${prefix}${tokens.length}Z`;
    tokens.push({ placeholder, original });
    out += placeholder;
  };

  while (i < text.length) {
    const ch = text[i]!;

    // 1. Inline code spans `...`
    if (ch === "`") {
      const end = matchInlineCodeSpan(text, i);
      if (end > i) {
        emitToken(text.slice(i, end));
        i = end;
        continue;
      }
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === "`") {
        ticks++;
      }
      out += text.slice(i, i + ticks);
      i += ticks;
      continue;
    }

    // 2. Inline [embed ...] shortcode
    if (ch === "[" && text.startsWith("[embed", i)) {
      const end = matchInlineEmbed(text, i);
      if (end > i) {
        emitToken(text.slice(i, end));
        i = end;
        continue;
      }
    }

    // 3. Inline delivery directive [[reply_to_*]] / [[audio_as_voice]]
    if (ch === "[" && text[i + 1] === "[") {
      const m = INLINE_DIRECTIVE_RE.exec(text.slice(i));
      if (m) {
        emitToken(m[0]);
        i += m[0].length;
        continue;
      }
    }

    // 4. Slack angle-bracket tokens (<@U...>, <#C...>, <https://...>, <!here>)
    if (ch === "<") {
      const m = SLACK_TOKEN_RE.exec(text.slice(i));
      if (m) {
        emitToken(m[0]);
        i += m[0].length;
        continue;
      }
    }

    // 5. Markdown link / image target ](url)
    if (ch === "]" && text[i + 1] === "(") {
      const end = matchMarkdownLinkTarget(text, i);
      if (end > i) {
        emitToken(text.slice(i, end));
        i = end;
        continue;
      }
    }

    // 6. Bare URLs (http:// or https://)
    if (ch === "h" && (text.startsWith("https://", i) || text.startsWith("http://", i))) {
      const prev = i === 0 ? "" : text[i - 1]!;
      if (i === 0 || /[\s(\[{"':,]/.test(prev)) {
        const m = BARE_URL_RE.exec(text.slice(i));
        if (m) {
          const url = trimBareUrlEnd(m[0]);
          if (url.length > "https://".length) {
            emitToken(url);
            i += url.length;
            continue;
          }
        }
      }
    }

    out += ch;
    i++;
  }

  return { maskedText: out, tokens };
}

/**
 * Restores masked placeholders in a single pass. Returns null if any
 * placeholder was corrupted or dropped so the caller can safely fall back
 * to the unshaped prose segment.
 */
export function restoreInlineTokens(
  shaped: string,
  tokens: readonly MaskedToken[],
): string | null {
  if (tokens.length === 0) {
    return shaped;
  }
  const byPlaceholder = new Map<string, string>();
  for (const tok of tokens) {
    byPlaceholder.set(tok.placeholder, tok.original);
  }

  const first = tokens[0]!.placeholder;
  const prefix = first.slice(0, first.lastIndexOf("0Z"));
  const re = new RegExp(`${prefix}(\\d+)Z`, "g");
  const seen = new Map<string, number>();

  const restored = shaped.replace(re, (match) => {
    const original = byPlaceholder.get(match);
    if (original === undefined) {
      return match;
    }
    seen.set(match, (seen.get(match) ?? 0) + 1);
    return original;
  });

  if (seen.size !== tokens.length) {
    return null;
  }
  for (const count of seen.values()) {
    if (count !== 1) {
      return null;
    }
  }
  return restored;
}

function longestPlaceholderWordLength(maskedText: string, tokens: readonly MaskedToken[]): number {
  if (tokens.length === 0) {
    return 0;
  }
  const first = tokens[0]!.placeholder;
  const prefix = first.slice(0, first.lastIndexOf("0Z"));
  let longest = 0;
  for (const word of maskedText.split(/\s+/)) {
    if (word.includes(prefix) && word.length > longest) {
      longest = word.length;
    }
  }
  return longest;
}

/**
 * Prevents CommonMark from misparsing a shaped prose continuation line as an
 * indented code block by ensuring no shaped prose line immediately after a
 * blank line (or start of paragraph) begins with 4+ spaces or a tab.
 */
function guardMarkdownContinuationIndent(text: string, precededByBlank: boolean): string {
  const lines = splitLines(text);
  let prevBlank = precededByBlank;
  let changed = false;
  const fixed: LineRecord[] = lines.map((line, index) => {
    const isBlank = BLANK_LINE_RE.test(line.text);
    if (!isBlank && prevBlank && INDENTED_CODE_RE.test(line.text)) {
      changed = true;
      const stripped = line.text.replace(/^[ \t]+/, "");
      const safeIndent = index === 0 ? "" : "  ";
      prevBlank = false;
      return { text: safeIndent + stripped, eol: line.eol };
    }
    prevBlank = isBlank;
    return line;
  });
  return changed ? joinLines(fixed) : text;
}

function stripSingleTrailingNewline(text: string): string {
  if (text.endsWith("\r\n")) {
    return text.slice(0, -2);
  }
  if (text.endsWith("\n")) {
    return text.slice(0, -1);
  }
  return text;
}

export interface PipelineOptions {
  readonly layout: LayoutMode;
  readonly width: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

async function shapeSegmentsInternal(
  text: string,
  engine: CodeshapeEngine,
  options: PipelineOptions,
  baseWidth: number,
  deadlineMs: number,
  depth: number,
): Promise<string> {
  const segments = segmentMarkdown(text);
  if (segments.length === 0) {
    return text;
  }

  const effectiveWidth = Math.max(MIN_WIDTH, baseWidth - 2 * depth);
  const outputParts: string[] = [];

  for (let idx = 0; idx < segments.length; idx++) {
    const seg = segments[idx]!;
    const rawSegment = joinLines(seg.lines);

    if (
      seg.kind === "fenced-code" ||
      seg.kind === "indented-code" ||
      seg.kind === "table" ||
      seg.kind === "media-line" ||
      seg.kind === "embed" ||
      seg.kind === "directive" ||
      seg.kind === "html-tag" ||
      seg.kind === "blank"
    ) {
      outputParts.push(rawSegment);
      continue;
    }

    if (seg.kind === "blockquote") {
      const lastLine = seg.lines[seg.lines.length - 1]!;
      const innerLines = seg.lines.map((line, lineIdx) => ({
        text: line.text.replace(BLOCKQUOTE_STRIP_RE, ""),
        eol: lineIdx < seg.lines.length - 1 ? "\n" : "",
      }));
      const innerText = joinLines(innerLines);
      if (innerText.trim().length === 0) {
        outputParts.push(rawSegment);
        continue;
      }
      const shapedInner = await shapeSegmentsInternal(
        innerText,
        engine,
        options,
        baseWidth,
        deadlineMs,
        depth + 1,
      );
      const shapedLines = splitLines(shapedInner);
      if (shapedLines.length === 0) {
        outputParts.push(rawSegment);
        continue;
      }
      const reprefixed = shapedLines
        .map((line, lineIdx) => {
          const eol = lineIdx < shapedLines.length - 1 ? "\n" : lastLine.eol;
          const prefix = line.text.length === 0 ? ">" : "> ";
          return prefix + line.text + eol;
        })
        .join("");
      outputParts.push(reprefixed);
      continue;
    }

    // Prose segment
    const lastLine = seg.lines[seg.lines.length - 1]!;
    const proseBody = seg.lines
      .map((line, lineIdx) => line.text + (lineIdx < seg.lines.length - 1 ? "\n" : ""))
      .join("");

    if (proseBody.trim().length === 0) {
      outputParts.push(rawSegment);
      continue;
    }

    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      throw new CodeshapeTimeoutError(options.timeoutMs);
    }

    const { maskedText, tokens } = maskInlineTokens(proseBody);
    const longestMaskedWord = longestPlaceholderWordLength(maskedText, tokens);
    // Keep masked tokens atomic even at narrow widths (codeshape caps clause
    // breaks at min(56, viewport) while hard-wrapping unbroken words at viewport).
    const engineWidth =
      longestMaskedWord > 0
        ? Math.max(effectiveWidth, longestMaskedWord + 4)
        : effectiveWidth;

    const rawShaped = await engine.shape(maskedText, {
      layout: options.layout,
      width: engineWidth,
      timeoutMs: remainingMs,
      signal: options.signal,
    });

    if (rawShaped.length === 0) {
      outputParts.push(rawSegment);
      continue;
    }

    const trimmedShaped = stripSingleTrailingNewline(rawShaped);
    const restored = restoreInlineTokens(trimmedShaped, tokens);
    if (restored === null) {
      // Fail-safe: never emit corrupted placeholder tokens.
      outputParts.push(rawSegment);
      continue;
    }

    const prevKind = idx === 0 ? "blank" : segments[idx - 1]!.kind;
    const safeProse = guardMarkdownContinuationIndent(restored, prevKind === "blank");
    outputParts.push(safeProse + lastLine.eol);
  }

  return outputParts.join("");
}

/**
 * Shapes unprotected prose in a Markdown document through the provided
 * CodeshapeEngine while preserving code blocks, tables, directives, embeds,
 * MEDIA lines, HTML disclosure tags, links, URLs, and blockquotes.
 */
export async function shapeMarkdown(
  text: string,
  engine: CodeshapeEngine,
  options: PipelineOptions,
): Promise<string> {
  if (text.trim().length === 0) {
    return text;
  }
  const deadlineMs = Date.now() + options.timeoutMs;
  return shapeSegmentsInternal(text, engine, options, options.width, deadlineMs, 0);
}

/**
 * Returns true if the document contains an unclosed fenced code block
 * (either at top level or inside a blockquote).
 */
export function hasUnclosedCodeFence(text: string): boolean {
  const segments = segmentMarkdown(text);
  for (const seg of segments) {
    if (seg.kind === "fenced-code" && seg.unclosed) {
      return true;
    }
    if (seg.kind === "blockquote") {
      const inner = seg.lines
        .map((line) => line.text.replace(BLOCKQUOTE_STRIP_RE, "") + line.eol)
        .join("");
      if (hasUnclosedCodeFence(inner)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Returns true if the document has unbalanced open <details> tags outside
 * fenced and indented code blocks.
 */
export function hasUnclosedDetailsTag(text: string): boolean {
  const segments = segmentMarkdown(text);
  let openCount = 0;
  for (const seg of segments) {
    if (seg.kind === "fenced-code" || seg.kind === "indented-code") {
      continue;
    }
    if (seg.kind === "blockquote") {
      const inner = seg.lines
        .map((line) => line.text.replace(BLOCKQUOTE_STRIP_RE, "") + line.eol)
        .join("");
      if (hasUnclosedDetailsTag(inner)) {
        return true;
      }
      continue;
    }
    const raw = joinLines(seg.lines);
    const { maskedText } = maskInlineTokens(raw);
    const opens = maskedText.match(/<details(?:\s+[^>]*)?>/gi)?.length ?? 0;
    const closes = maskedText.match(/<\/details>/gi)?.length ?? 0;
    openCount += opens - closes;
    if (openCount < 0) {
      openCount = 0;
    }
  }
  return openCount > 0;
}

/**
 * Returns true when [[audio_as_voice]] appears outside code blocks and inline
 * code spans.
 */
export function hasUnprotectedAudioAsVoiceDirective(text: string): boolean {
  const segments = segmentMarkdown(text);
  for (const seg of segments) {
    if (seg.kind === "fenced-code" || seg.kind === "indented-code") {
      continue;
    }
    if (seg.kind === "directive") {
      if (joinLines(seg.lines).includes("[[audio_as_voice]]")) {
        return true;
      }
      continue;
    }
    if (seg.kind === "blockquote") {
      const inner = seg.lines
        .map((line) => line.text.replace(BLOCKQUOTE_STRIP_RE, "") + line.eol)
        .join("");
      if (hasUnprotectedAudioAsVoiceDirective(inner)) {
        return true;
      }
      continue;
    }
    const raw = joinLines(seg.lines);
    const { tokens } = maskInlineTokens(raw);
    for (const tok of tokens) {
      if (tok.original === "[[audio_as_voice]]") {
        return true;
      }
    }
  }
  return false;
}

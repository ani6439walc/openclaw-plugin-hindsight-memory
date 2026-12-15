import type {
  OpenClawMessage,
  OpenClawMessageContentBlock,
  PluginHookAgentContext,
  InputProvenance,
} from "./types.js";
/**
 * Strip injected memory and skill context to prevent recall/retain feedback loops.
 * Includes current plugin wrappers, native Active Memory and legacy memory tags.
 */
export function stripMemoryTags(content: string): string {
  const cleaned = content.replace(injectedContextBlockPattern(), "");
  if (
    cleaned !== content &&
    /<openclaw_turn_context\b/i.test(content) &&
    !stripInlineTimestampPrefix(cleaned).trim()
  )
    return "";
  return cleaned;
}

function injectedContextBlockPattern(): RegExp {
  return /(?:Context:\s*)?<(openclaw_turn_context|hindsight_memory_plugin|skill_harness_plugin|active_memory_plugin|hindsight_memories|relevant_memories)\b[^>]*>[\s\S]*?<\/\1>/gi;
}

/** Strip complete injected blocks across text parts without moving other blocks. */
export function stripMemoryTagsFromBlocks(
  blocks: OpenClawMessageContentBlock[],
): OpenClawMessageContentBlock[] {
  return stripTextRangesFromBlocks(blocks, (text) =>
    Array.from(text.matchAll(injectedContextBlockPattern()), (match) => ({
      start: match.index,
      end: match.index + match[0].length,
    })),
  );
}

export function stripTextRangesFromBlocks(
  blocks: OpenClawMessageContentBlock[],
  findRanges: (text: string) => Array<{ start: number; end: number }>,
): OpenClawMessageContentBlock[] {
  const text = blocks
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
  const ranges = findRanges(text);
  if (ranges.length === 0) return blocks;

  let offset = 0;
  return blocks.map((block) => {
    if (block?.type !== "text" || typeof block.text !== "string") return block;
    const start = offset;
    const end = start + block.text.length;
    offset = end + 1; // Account for the newline joining text parts above.
    let cursor = start;
    const parts: string[] = [];
    for (const range of ranges) {
      const overlapStart = Math.max(start, range.start);
      const overlapEnd = Math.min(end, range.end);
      if (overlapStart >= overlapEnd) continue;
      parts.push(text.slice(cursor, overlapStart));
      cursor = overlapEnd;
    }
    parts.push(text.slice(cursor, end));
    return { ...block, text: parts.join("") };
  });
}

/**
 * Strip OpenClaw's inline timestamp prefix (e.g. "[Wed 2026-04-15 10:44 GMT+2] ")
 * from the start of user-facing text. We lift this into a structured `timestamp`
 * field on the retained message instead, so facts aren't polluted by a weekday
 * prefix that varies per message.
 */
const INLINE_TIMESTAMP_PREFIX_RE =
  /^\s*\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}(?::\d{2})?\s+(?:GMT|UTC)(?:[+\-]\d{1,2}(?::\d{2})?)?\]\s*/;

export function stripInlineTimestampPrefix(content: string): string {
  if (!content) return content;
  return content.replace(INLINE_TIMESTAMP_PREFIX_RE, "");
}

/**
 * Provenance marker OpenClaw appends to every injected inbound context header
 * since 2026.8.1 — e.g. `Conversation info: ⟦openclaw:ctx⟧`. Older hosts label
 * the same blocks `Conversation info (untrusted metadata):` instead. Both forms
 * are recognised: the plugin has to keep working against hosts on either side
 * of that change.
 */
const INBOUND_CONTEXT_MARKER = "⟦openclaw:ctx⟧";

/** Matches a header line in either the marker (2026.8.1+) or legacy form. */
const INBOUND_META_HEADER_RE = new RegExp(
  `^[^\\n]*(?:${INBOUND_CONTEXT_MARKER}|\\(untrusted metadata\\))[^\\n]*$`,
);

/** True when `line` opens an OpenClaw-injected inbound metadata block. */
function isInboundMetaHeaderLine(line: string): boolean {
  return INBOUND_META_HEADER_RE.test(line.trim());
}

interface InboundMetaBlock {
  /** Index of the header line's first character. */
  start: number;
  /** Index just past the block (header + body), i.e. where normal text resumes. */
  end: number;
  /** Parsed body when the block is a ```json fence, otherwise undefined. */
  json?: unknown;
}

export interface RetainedSender {
  id?: string;
  name?: string;
  username?: string;
}

/** Read only this user's leading Conversation info envelope, before stripping it. */
export function extractRetainedSender(
  message: OpenClawMessage,
): RetainedSender | undefined {
  if (message.role !== "user") return undefined;
  const text = stripInlineTimestampPrefix(
    stripInternalRuntimeContext(
      stripMemoryTags(extractMessageText(message.content)),
    )
      .trimStart()
      .replace(/^---[ \t]*\r?\n/, ""),
  ).trimStart();
  let cursor = 0;
  for (const block of findInboundMetaBlocks(text)) {
    // Later quoted examples are not the message's own inbound envelope.
    if (text.slice(cursor, block.start).trim()) return undefined;
    cursor = block.end;
    const newline = text.indexOf("\n", block.start);
    const header = text
      .slice(block.start, newline < 0 ? text.length : newline)
      .trim();
    if (
      !/^Conversation info(?::\s*⟦openclaw:ctx⟧|\s*\(untrusted metadata\):)\s*$/i.test(
        header,
      )
    ) {
      continue;
    }
    let metadata = block.json;
    if (metadata === undefined && newline >= 0) {
      // Retain also accepts unfenced JSON envelopes. Keep this local so bank
      // routing's separate metadata reader does not gain new identity inputs.
      try {
        metadata = JSON.parse(text.slice(newline + 1, block.end).trim());
      } catch {
        return undefined;
      }
    }
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata))
      return undefined;
    const raw = (metadata as Record<string, unknown>).sender;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const sender: RetainedSender = {};
    for (const key of ["id", "name", "username"] as const) {
      const value = (raw as Record<string, unknown>)[key];
      if (typeof value === "string" && value.trim()) sender[key] = value;
    }
    return Object.keys(sender).length > 0 ? sender : undefined;
  }
  return undefined;
}

/**
 * Locate every OpenClaw-injected inbound metadata block in `text`.
 *
 * Mirrors the host's own stripper: a header line is followed either by a
 * ```json fence (block ends at the closing fence) or by free-form lines that
 * end at the first blank line. Keying on the header rather than on a fenced
 * payload is what makes marker-form blocks like `Chat history since last
 * reply: ⟦openclaw:ctx⟧` strippable too.
 */
export function findInboundMetaBlocks(text: string): InboundMetaBlock[] {
  if (!text) return [];
  const lines = text.split("\n");
  // Byte offset of the start of each line, plus a terminator past the end.
  const offsets: number[] = [];
  let cursor = 0;
  for (const line of lines) {
    offsets.push(cursor);
    cursor += line.length + 1;
  }
  offsets.push(cursor);

  const blocks: InboundMetaBlock[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!isInboundMetaHeaderLine(lines[i])) continue;
    const start = offsets[i];
    let end: number;
    let json: unknown;
    if (lines[i + 1]?.trim() === "```json") {
      let close = i + 2;
      while (close < lines.length && lines[close].trim() !== "```") close++;
      if (close < lines.length) {
        try {
          json = JSON.parse(lines.slice(i + 2, close).join("\n"));
        } catch {
          // Leave `json` undefined; the block is still stripped.
        }
      }
      end = offsets[Math.min(close + 1, lines.length)];
      i = close;
    } else {
      let blank = i + 1;
      while (blank < lines.length && lines[blank].trim() !== "") blank++;
      end = offsets[Math.min(blank + 1, lines.length)];
      i = blank;
    }
    blocks.push({ start, end, json });
  }
  return blocks;
}

/**
 * Extract sender_id from OpenClaw's injected inbound metadata blocks.
 * Reads both "Conversation info" and "Sender" blocks, in either the 2026.8.1+
 * `⟦openclaw:ctx⟧` marker form or the legacy "(untrusted metadata)" form.
 * Returns the first sender_id / id string found, or undefined if none.
 */
export function extractSenderIdFromText(text: string): string | undefined {
  if (!text) return undefined;
  for (const block of findInboundMetaBlocks(text)) {
    const obj = block.json as { sender_id?: unknown; id?: unknown } | undefined;
    const id = obj?.sender_id ?? obj?.id;
    if (typeof id === "string" && id) return id;
  }
  return undefined;
}

const INTERNAL_RUNTIME_CONTEXT_RE =
  /(?:^|\r?\n)?<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>[\s\S]*?(?:<<<END_OPENCLAW_INTERNAL_CONTEXT>>>(?:\r?\n|$)?|$)/g;

/**
 * Strip OpenClaw's protected internal runtime context blocks
 * (<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>> ... <<<END_OPENCLAW_INTERNAL_CONTEXT>>>).
 */
export function stripInternalRuntimeContext(content: string): string {
  if (!content || typeof content !== "string") return content;
  if (
    !content.includes("<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>") &&
    !content.includes("<<<END_OPENCLAW_INTERNAL_CONTEXT>>>")
  ) {
    return content;
  }
  return content.replace(INTERNAL_RUNTIME_CONTEXT_RE, "\n").trim();
}

/**
 * Sanitize protected OpenClaw internal runtime context blocks across adjacent
 * text blocks within a message.
 *
 * OpenClaw message content can arrive as an array of content blocks where the
 * opening delimiter (<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>) is in one block and
 * the closing delimiter (<<<END_OPENCLAW_INTERNAL_CONTEXT>>>) is in a subsequent block.
 * This function tracks context-block state across blocks so that:
 * 1. Surrounding genuine user text before and after the delimiters is preserved.
 * 2. Intermediate payload text and delimiters are stripped across all affected blocks.
 * 3. The original ordering of text and toolCall blocks is preserved.
 */
export function sanitizeInternalRuntimeContextFromBlocks<T = any>(
  blocks: T[],
): T[] {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return blocks;
  }

  const hasMarker = blocks.some(
    (b: any) =>
      b &&
      typeof b === "object" &&
      typeof b.text === "string" &&
      (b.text.includes("<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>") ||
        b.text.includes("<<<END_OPENCLAW_INTERNAL_CONTEXT>>>")),
  );
  if (!hasMarker) {
    return blocks;
  }

  let inContext = false;
  const result: T[] = [];

  for (const block of blocks) {
    if (
      !block ||
      typeof block !== "object" ||
      ((block as any).type !== "text" && (block as any).type !== undefined) ||
      typeof (block as any).text !== "string"
    ) {
      result.push(block);
      continue;
    }

    let remaining = (block as any).text as string;
    let resultText = "";

    while (remaining.length > 0) {
      if (!inContext) {
        const beginMatch = remaining.match(
          /(?:^|\r?\n)?<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>/i,
        );
        if (!beginMatch || beginMatch.index === undefined) {
          const orphanEndMatch = remaining.match(
            /<<<END_OPENCLAW_INTERNAL_CONTEXT>>>(?:\r?\n|$)?/i,
          );
          if (orphanEndMatch && orphanEndMatch.index !== undefined) {
            resultText += remaining.slice(0, orphanEndMatch.index);
            remaining = remaining.slice(
              orphanEndMatch.index + orphanEndMatch[0].length,
            );
            continue;
          }
          resultText += remaining;
          remaining = "";
        } else {
          resultText += remaining.slice(0, beginMatch.index);
          remaining = remaining.slice(beginMatch.index + beginMatch[0].length);
          inContext = true;
        }
      } else {
        const endMatch = remaining.match(
          /<<<END_OPENCLAW_INTERNAL_CONTEXT>>>(?:\r?\n|$)?/i,
        );
        if (!endMatch || endMatch.index === undefined) {
          remaining = "";
        } else {
          remaining = remaining.slice(endMatch.index + endMatch[0].length);
          inContext = false;
        }
      }
    }

    result.push({
      ...block,
      text: resultText,
    });
  }

  return result;
}

/**
 * Strip OpenClaw sender/conversation metadata envelopes from message content.
 * These blocks are injected by OpenClaw but are noise for memory storage and recall.
 */
export function stripMetadataEnvelopes(content: string): string {
  if (!content) return content;
  content = stripInternalRuntimeContext(content);
  const blocks = findInboundMetaBlocks(content);
  if (blocks.length > 0) {
    const parts: string[] = [];
    let cursor = 0;
    for (const block of blocks) {
      parts.push(content.slice(cursor, Math.max(cursor, block.start)));
      cursor = Math.max(cursor, block.end);
    }
    parts.push(content.slice(cursor));
    content = parts.join("");
  }
  // Drop the `---` fences that wrapped the legacy envelope form.
  content = content.replace(/^---\n/, "").replace(/\n---$/, "");
  return content.trim();
}

export function cleanMessageText(text: string): string {
  return stripInlineTimestampPrefix(
    stripMetadataEnvelopes(stripMemoryTags(text)),
  ).trim();
}
/**
 * Sanitize the current request, or a legacy prepared prompt when unavailable.
 *
 * Prefers the current request. Falls back to the legacy prompt, stripping
 * envelope formatting (System: lines, [Channel ...] headers, [from: X] footers).
 *
 * Returns null when no usable query meets minQueryChars (UTF-16 code units).
 */
export function extractRecallQuery(
  currentRequest: string | undefined,
  prompt: string | undefined,
  minQueryChars = 5,
): string | null {
  // Reject known metadata/system message patterns — these are not user queries
  const METADATA_PATTERNS = [
    /^\s*conversation info\s*\(untrusted metadata\)/i,
    /^\s*\(untrusted metadata\)/i,
    /^\s*system:/i,
    /^\s*\[Subagent Context\]/i,
    /^\s*\[Inter-session message\]/i,
  ];
  const isMetadata = (s: string) =>
    METADATA_PATTERNS.some((p) => p.test(s)) ||
    // 2026.8.1+ marker form: a leftover header line is metadata, not a query.
    isInboundMetaHeaderLine(s.split("\n")[0] ?? "");

  let recallQuery = currentRequest;
  // Strip sender metadata envelope before any checks
  if (recallQuery) {
    recallQuery = cleanMessageText(recallQuery);
  }
  if (
    !recallQuery ||
    typeof recallQuery !== "string" ||
    recallQuery.trim().length < minQueryChars ||
    isMetadata(recallQuery) ||
    isEphemeralOperationalText(recallQuery)
  ) {
    recallQuery = prompt;
    // Strip metadata envelopes from prompt too, then check if anything useful remains
    if (recallQuery) {
      recallQuery = cleanMessageText(recallQuery);
    }
    if (!recallQuery || recallQuery.length < minQueryChars) {
      return null;
    }

    // Strip envelope-formatted prompts from any channel
    let cleaned = recallQuery;

    // Remove leading "System: ..." lines (from prependSystemEvents)
    cleaned = cleaned.replace(/^(?:System:.*\n)+\n?/, "");

    // Remove session abort hint
    cleaned = cleaned.replace(
      /^Note: The previous agent run was aborted[^\n]*\n\n/,
      "",
    );

    if (isMetadata(cleaned) || isEphemeralOperationalText(cleaned)) {
      return null;
    }

    // Extract message after [ChannelName ...] envelope header
    const envelopeMatch = cleaned.match(
      /\[[A-Z][A-Za-z]*(?:\s[^\]]+)?\]\s*([\s\S]+)$/,
    );
    if (envelopeMatch) {
      cleaned = envelopeMatch[1];
    }

    // Remove trailing [from: SenderName] metadata (group chats)
    cleaned = cleaned.replace(/\n\[from:[^\]]*\]\s*$/, "");

    // Strip metadata envelopes again after channel envelope extraction, in case
    // the metadata block appeared after the [ChannelName] header
    cleaned = cleanMessageText(cleaned);

    recallQuery = cleaned.trim() || recallQuery;
  }

  const trimmed = recallQuery.trim();
  if (
    trimmed.length < minQueryChars ||
    isMetadata(trimmed) ||
    isEphemeralOperationalText(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

export function composeRecallQuery(
  latestQuery: string,
  messages: any[] | undefined,
  recallContextTurns: number,
  alreadyFiltered = false,
): string {
  const latest = stripMemoryTags(latestQuery).trim();
  if (
    recallContextTurns <= 1 ||
    !Array.isArray(messages) ||
    messages.length === 0
  ) {
    return latest;
  }

  const contextualMessages = sliceLastTurnsByUserBoundary(
    messages,
    recallContextTurns,
    alreadyFiltered,
  );
  const contextLines = contextualMessages
    .map((msg: any) => {
      const role = msg?.role;
      if (role !== "user" && role !== "assistant") {
        return null;
      }

      let content = "";
      if (typeof msg?.content === "string") {
        content = msg.content;
      } else if (Array.isArray(msg?.content)) {
        content = msg.content
          .filter(
            (block: any) =>
              block?.type === "text" && typeof block?.text === "string",
          )
          .map((block: any) => block.text)
          .join("\n");
      }

      content = cleanMessageText(content);
      if (!content) {
        return null;
      }
      if (
        role === "user" &&
        (content === latest || isEphemeralOperationalText(content))
      ) {
        return null;
      }
      return `${role}: ${content}`;
    })
    .filter((line: string | null): line is string => Boolean(line));

  if (contextLines.length === 0) {
    return latest;
  }

  return ["Prior context:", contextLines.join("\n"), latest].join("\n\n");
}

export function truncateRecallQuery(
  query: string,
  latestQuery: string,
  maxChars: number,
): string {
  if (maxChars <= 0) {
    return query;
  }

  const latest = latestQuery.trim();
  if (query.length <= maxChars) {
    return query;
  }

  const latestOnly =
    latest.length <= maxChars ? latest : latest.slice(0, maxChars);

  if (!query.includes("Prior context:")) {
    return latestOnly;
  }

  // New order: Prior context at top, latest user message at bottom.
  // Truncate by dropping oldest context lines first to preserve the suffix.
  const contextMarker = "Prior context:\n\n";
  const markerIndex = query.indexOf(contextMarker);
  if (markerIndex === -1) {
    return latestOnly;
  }

  const suffixMarker = "\n\n" + latest;
  const suffixIndex = query.lastIndexOf(suffixMarker);
  if (suffixIndex === -1) {
    return latestOnly;
  }

  const suffix = query.slice(suffixIndex); // \n\n<latest>
  if (suffix.length >= maxChars) {
    return latestOnly;
  }

  const contextBody = query.slice(
    markerIndex + contextMarker.length,
    suffixIndex,
  );
  const contextLines = contextBody.split("\n").filter(Boolean);
  const keptContextLines: string[] = [];

  // Add context lines from newest (bottom) to oldest (top), stopping when we exceed maxChars
  for (let i = contextLines.length - 1; i >= 0; i--) {
    keptContextLines.unshift(contextLines[i]);
    const candidate = `${contextMarker}${keptContextLines.join("\n")}${suffix}`;
    if (candidate.length > maxChars) {
      keptContextLines.shift();
      break;
    }
  }

  if (keptContextLines.length > 0) {
    return `${contextMarker}${keptContextLines.join("\n")}${suffix}`;
  }

  return latestOnly;
}
// OpenClaw-generated operational/session-bootstrap prefixes. These are not
// user-authored content, so they should not create recall/retain entries.
const OPERATIONAL_TEXT_PATTERNS: readonly RegExp[] = [
  /^A new session was started via \/(?:new|reset)\./i,
  /^Based on this conversation, generate a short 1-2/i,
  /^This (?:script|task|job|workflow) updates .* index/i,
  /^\[Subagent Context\]/i,
  /^Every subagent in this batch has now settled/i,
  /^Your prior run ended while waiting for descendant subagent completions/i,
  /^All pending descendants for that run have now settled/i,
  /^Child completion results:/i,
  /^\[Inter-session message\]/i,
  /^System Alert: The Gateway service has just restarted\./i,
  /^The conversation history before this point was compacted into the following summary:/i,
  /^The following is a summary of a branch that this conversation came back from:/i,
];

// OpenClaw internal in-turn continuation / recovery retry prompts injected
// when an embedded attempt retries after auto-compaction or incomplete output.
// These must not trigger memory recall and must not split or suppress the
// surrounding user turn during retention.
const CONTINUATION_RETRY_TEXT_PATTERNS: readonly RegExp[] = [
  /^Continue the current task from the existing transcript, preserving completed work\./i,
  /^The session context was compacted during this turn, and the previous reply only acknowledged starting the work\./i,
  /^A final-turn hook rejected the previous draft reply before delivery\./i,
  /^The previous assistant turn recorded reasoning but did not produce a user-visible answer\./i,
  /^The previous attempt did not produce a user-visible answer\./i,
  /^The previous assistant turn stopped for tool use but contained no tool call, so nothing ran\./i,
  /^The previous assistant turn completed its tool calls but did not produce a user-visible answer\./i,
];

const INTERNAL_CONTEXT_MARKER_RE = /<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>/i;

function isContinuationRetryPromptText(text: string | undefined): boolean {
  if (!text || typeof text !== "string") return false;

  let normalized = text
    .replace(/\[role:\s*[^\]]+\]\s*/gi, "")
    .replace(/\[[a-z]+:end\]\s*/gi, "")
    .trim();

  if (INTERNAL_CONTEXT_MARKER_RE.test(normalized)) {
    normalized = stripInternalRuntimeContext(normalized).trim();
  }
  if (!normalized) return false;

  return CONTINUATION_RETRY_TEXT_PATTERNS.some((pattern) =>
    pattern.test(normalized),
  );
}

export function isEphemeralOperationalText(text: string | undefined): boolean {
  if (!text || typeof text !== "string") return false;

  let normalized = text
    .replace(/\[role:\s*[^\]]+\]\s*/gi, "")
    .replace(/\[[a-z]+:end\]\s*/gi, "")
    .trim();

  // A protected runtime-context block is classified by what surrounds it, not
  // by its mere presence: a block on its own is internal, but genuine user text
  // that merely carries one must still be recalled/retained.
  if (INTERNAL_CONTEXT_MARKER_RE.test(normalized)) {
    normalized = stripInternalRuntimeContext(normalized).trim();
    if (!normalized) return true;
  }

  return (
    OPERATIONAL_TEXT_PATTERNS.some((pattern) => pattern.test(normalized)) ||
    CONTINUATION_RETRY_TEXT_PATTERNS.some((pattern) => pattern.test(normalized))
  );
}

/**
 * Whether input provenance marks an OpenClaw inter-session message or an
 * internal subagent coordination/settlement event.
 */
function isInternalProvenance(prov: InputProvenance | undefined): boolean {
  if (!prov) return false;
  return (
    prov.kind === "inter_session" ||
    prov.sourceChannel === "internal" ||
    prov.sourceRole === "subagent" ||
    prov.sourceTool === "subagent_settle" ||
    prov.sourceTool === "subagent_announce"
  );
}

/**
 * Check whether a hook context represents an OpenClaw inter-session
 * message or internal subagent coordination/settlement wake event.
 */
export function isInterSessionInternalEvent(
  ctx?: PluginHookAgentContext,
): boolean {
  if (ctx?.trigger === "subagent") return true;
  return (
    ctx?.inputProvenance?.kind === "internal_system" ||
    isInternalProvenance(ctx?.inputProvenance)
  );
}

/**
 * Extract combined text from a message content field (string or block array).
 */
export function extractMessageText(
  content: OpenClawMessage["content"],
): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const sanitized = sanitizeInternalRuntimeContextFromBlocks(content);
    return sanitized
      .filter(
        (block): block is OpenClawMessageContentBlock & { text: string } =>
          !!block &&
          typeof block === "object" &&
          (block.type === "text" || !block.type) &&
          typeof block.text === "string",
      )
      .map((block) => block.text)
      .join("\n");
  }
  return "";
}

/**
 * Check whether a message is a synthetic OpenClaw mid-turn continuation/retry
 * prompt injected during compaction or incomplete-turn recovery.
 */
function isContinuationRetryPromptMessage(
  msg: OpenClawMessage | null | undefined,
): boolean {
  if (!msg || typeof msg !== "object" || msg.role !== "user") return false;
  const rawText = extractMessageText(msg.content);
  const cleaned = cleanMessageText(rawText.replace(/^(?:System:.*\n)+\n?/, ""));
  if (!cleaned) return false;
  return isContinuationRetryPromptText(cleaned);
}

/** Recognize a standalone Context Engine envelope while preserving mixed user input. */
export function isOpenClawTurnContextMessage(
  msg: OpenClawMessage | null | undefined,
): boolean {
  if (msg?.role !== "user") return false;
  if (
    Array.isArray(msg.content) &&
    msg.content.some((block) => block?.type && block.type !== "text")
  )
    return false;
  const text = stripInlineTimestampPrefix(extractMessageText(msg.content));
  const remainder = text.replace(
    /<openclaw_turn_context\b[^>]*>[\s\S]*?<\/openclaw_turn_context>/gi,
    "",
  );
  return remainder !== text && !remainder.trim();
}

function isPluginSteeringMessage(message: unknown): boolean {
  const metadata = message as { __openclaw?: { pluginSteering?: unknown } };
  return metadata?.__openclaw?.pluginSteering !== undefined;
}

/**
 * Drop host plugin messages injected into an active turn. Genuine requests may
 * carry display: false or internal_system provenance.
 */
export function withoutPluginSteering<T>(messages: T[]): T[] {
  return messages.filter((message) => !isPluginSteeringMessage(message));
}

/**
 * Determine whether a message initiates an actual user turn (as opposed to
 * synthetic messages like tool results or mid-turn continuation prompts
 * normalized into role:"user").
 */
export function isUserTurnInitiator(
  msg: OpenClawMessage | null | undefined,
): boolean {
  if (!msg || msg.role !== "user") return false;
  if (
    isPluginSteeringMessage(msg) ||
    isContinuationRetryPromptMessage(msg) ||
    isOpenClawTurnContextMessage(msg)
  )
    return false;
  const content = msg.content;
  if (typeof content === "string") return true;
  if (Array.isArray(content)) {
    const hasToolResult = content.some((b) => b?.type === "tool_result");
    const hasText = content.some(
      (b) =>
        !!b &&
        (b.type === "text" || !b.type) &&
        typeof b.text === "string" &&
        b.text.trim().length > 0,
    );
    if (hasToolResult && !hasText) {
      return false;
    }
    return true;
  }
  return true;
}

/**
 * Check whether message content carries protected OpenClaw internal runtime
 * context markers (<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>> or <<<END_OPENCLAW_INTERNAL_CONTEXT>>>).
 */
function hasProtectedRuntimeContext(
  content: OpenClawMessage["content"],
): boolean {
  if (typeof content === "string") {
    return (
      content.includes("<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>") ||
      content.includes("<<<END_OPENCLAW_INTERNAL_CONTEXT>>>")
    );
  }
  if (Array.isArray(content)) {
    return content.some(
      (b: any) =>
        b &&
        typeof b === "object" &&
        typeof b.text === "string" &&
        (b.text.includes("<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>") ||
          b.text.includes("<<<END_OPENCLAW_INTERNAL_CONTEXT>>>")),
    );
  }
  return false;
}

/**
 * Check whether a message represents an internal, subagent, or operational turn
 * that should not be retained in long-term memory.
 *
 * Provenance markers skip immediately. Text classification runs only after the
 * protected runtime-context block and other envelopes are stripped, so genuine
 * user text that merely carries such a block is kept, while context-only and
 * residual settlement messages are discarded.
 */
export function isInternalOrOperationalTurnMessage(
  msg: OpenClawMessage | null | undefined,
): boolean {
  if (!msg || typeof msg !== "object") return false;

  if (msg.trigger === "subagent" || isOpenClawTurnContextMessage(msg))
    return true;
  if (isInternalProvenance(msg.inputProvenance ?? msg.provenance)) return true;

  const hadProtectedContext = hasProtectedRuntimeContext(msg.content);

  const rawText = extractMessageText(msg.content);
  const cleaned = cleanMessageText(rawText.replace(/^(?:System:.*\n)+\n?/, ""));

  if (!cleaned) {
    // Nothing user-authored survives. Only a protected runtime-context block
    // makes that internal; a metadata-only message keeps its prior handling.
    return hadProtectedContext;
  }

  return isEphemeralOperationalText(cleaned);
}

/**
 * Filter internal, subagent, or operational turns at the message/turn boundary.
 * For any turn whose initiating user message is internal/operational, the entire
 * turn (the user message and any subsequent assistant/tool messages) is omitted,
 * while preserving neighboring genuine user turns.
 */
export function filterInternalAndOperationalTurns<T extends OpenClawMessage>(
  messages: T[],
): T[] {
  if (!Array.isArray(messages) || messages.length === 0) {
    return [];
  }

  const keptMessages: T[] = [];
  let skipTurn = false;
  let hasGenuineUser = false;
  for (const msg of messages) {
    if (
      isPluginSteeringMessage(msg) ||
      isContinuationRetryPromptMessage(msg) ||
      isOpenClawTurnContextMessage(msg)
    ) {
      continue;
    }
    if (isUserTurnInitiator(msg)) {
      skipTurn = isInternalOrOperationalTurnMessage(msg);
      if (!skipTurn) hasGenuineUser = true;
    }
    if (!skipTurn) keptMessages.push(msg);
  }
  return hasGenuineUser ? keptMessages : [];
}

export function sliceLastTurnsByUserBoundary(
  messages: any[],
  turns: number,
  alreadyFiltered = false,
): any[] {
  if (!Array.isArray(messages) || messages.length === 0 || turns <= 0) {
    return [];
  }

  // Count only user messages that contain actual text content.
  // OpenClaw normalizes tool_result blocks into role:"user" messages with a
  // tool_result content block. Without this filter those synthetic messages
  // would be counted as real user turns, causing the window to exclude actual
  // user input from the retained transcript.
  function hasRealTextContent(msg: any): boolean {
    if (msg?.role !== "user") return false;
    const content = msg.content;
    if (typeof content === "string") return content.trim().length > 0;
    if (Array.isArray(content)) {
      return content.some(
        (b: any) =>
          b?.type === "text" &&
          typeof b?.text === "string" &&
          b.text.trim().length > 0,
      );
    }
    return false;
  }

  const conversation = alreadyFiltered
    ? messages
    : withoutPluginSteering(messages);
  let userTurnsSeen = 0;
  let startIndex = -1;

  for (let i = conversation.length - 1; i >= 0; i--) {
    const message = conversation[i];
    if (
      hasRealTextContent(message) &&
      (alreadyFiltered || !isInternalOrOperationalTurnMessage(message))
    ) {
      userTurnsSeen += 1;
      if (userTurnsSeen >= turns) {
        startIndex = i;
        break;
      }
    }
  }

  if (startIndex === -1) {
    return conversation;
  }

  return conversation.slice(startIndex);
}

import type {
  PluginConfig,
  PluginHookAgentContext,
  RetainRequest,
} from "./types.js";
import { resolveSessionIdentity } from "./bank-routing.js";
import {
  cleanMessageText,
  filterInternalAndOperationalTurns,
  isUserTurnInitiator,
  extractRetainedSender,
  stripTextRangesFromBlocks,
  stripMemoryTagsFromBlocks,
  sanitizeInternalRuntimeContextFromBlocks,
  findInboundMetaBlocks,
  type RetainedSender,
} from "./sanitize.js";
export const DEFAULT_RETAIN_CONTEXT =
  "This content is an AI-assistant conversation transcript from OpenClaw. " +
  "Retain request metadata may include routing identifiers such as " +
  "'sender_id' (an opaque user ID, not a human name), 'channel_id' (a chat identifier), " +
  "and 'provider' (the messaging platform name). " +
  "These are operational routing metadata, not semantic actors or people. " +
  "Messages with role 'assistant' are from the AI assistant; first-person statements " +
  "in assistant messages refer to the AI, not the human user. " +
  "Messages with role 'user' may have different speakers. The per-message 'sender' " +
  "object (id, name, username) " +
  "provides speaker attribution separate from the model role. Use only its supplied " +
  "fields; do not copy a sender onto other messages or guess missing identities. " +
  "Opaque sender IDs are identifiers, not human names. " +
  "Bank IDs, session keys, agent IDs, thread IDs, source systems, " +
  "and tags in metadata are also operational routing identifiers, " +
  "not human names, project names, or organizations.";
function sanitizeDocumentIdPart(
  value: string | undefined,
  fallback: string,
): string {
  const normalized = (value || "").trim();
  if (!normalized) return fallback;
  return (
    normalized
      .replace(/[^a-zA-Z0-9:_-]+/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_+|_+$/g, "") || fallback
  );
}

function getSessionDocumentBase(
  effectiveCtx: PluginHookAgentContext | undefined,
): string {
  const sessionKeyPart = sanitizeDocumentIdPart(
    effectiveCtx?.sessionKey,
    "session",
  );
  return `openclaw:${sessionKeyPart}`;
}

function extractThreadId(channelId: string | undefined): string | undefined {
  if (!channelId) return undefined;
  const match = channelId.match(/(?:^|:)topic:([^:]+)$/);
  return match?.[1];
}

export function formatDocumentRotationBucket(
  now: number,
  rotation: "weekly" | "monthly",
  timeZone?: string,
): string {
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  };
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", { ...options, timeZone });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    formatter = new Intl.DateTimeFormat("en-US", options);
  }
  const { year, month, day } = Object.fromEntries(
    formatter
      .formatToParts(new Date(now))
      .map(({ type, value }) => [type, value]),
  );
  if (rotation === "monthly") return `${year}-${month}`;

  // The Thursday of a Monday–Sunday week determines its ISO week-year.
  const thursday = new Date(
    Date.UTC(Number(year), Number(month) - 1, Number(day)),
  );
  const daysSinceMonday = (thursday.getUTCDay() + 6) % 7;
  thursday.setUTCDate(thursday.getUTCDate() + 3 - daysSinceMonday);
  const isoYear = thursday.getUTCFullYear();
  const isoWeek =
    Math.floor(
      (thursday.getTime() - Date.UTC(isoYear, 0, 1)) /
        (7 * 24 * 60 * 60 * 1000),
    ) + 1;
  return `${isoYear}-W${String(isoWeek).padStart(2, "0")}`;
}

export function buildRetainRequest(
  transcript: string,
  messageCount: number,
  effectiveCtx: PluginHookAgentContext | undefined,
  pluginConfig: PluginConfig,
  now = Date.now(),
  options?: {
    retentionScope?: "turn" | "window" | "manual";
    windowTurns?: number;
    turnIndex?: number;
    timeZone?: string;
    /** Stable UUID allocated before the initial asynchronous retain request. */
    operationId?: string;
  },
): RetainRequest {
  const resolvedCtx = resolveSessionIdentity(effectiveCtx);
  const retentionScope = options?.retentionScope || "turn";
  const documentBase = getSessionDocumentBase(resolvedCtx);
  const rotation = pluginConfig.retain?.documentRotation;
  let documentId = documentBase;
  if (rotation === "weekly" || rotation === "monthly") {
    documentId = `${documentBase}:${formatDocumentRotationBucket(now, rotation, options?.timeZone)}`;
  }
  const provider = resolvedCtx?.messageProvider;
  const channelId = resolvedCtx?.channelId;
  const channelType = effectiveCtx?.messageProvider;
  const threadId = extractThreadId(channelId);
  return {
    content: transcript,
    documentId,
    context: DEFAULT_RETAIN_CONTEXT,
    metadata: {
      retained_at: new Date(now).toISOString(),
      message_count: String(messageCount),
      source: "openclaw",
      retention_scope: retentionScope,
      ...(options?.turnIndex !== undefined && {
        turn_index: String(options.turnIndex),
      }),
      session_key: resolvedCtx?.sessionKey,
      agent_id: resolvedCtx?.agentId,
      provider,
      channel_type: channelType,
      channel_id: channelId,
      thread_id: threadId,
      sender_id: resolvedCtx?.senderId,
      ...(options?.windowTurns !== undefined
        ? { window_turns: String(options.windowTurns) }
        : {}),
    },
    ...(options?.operationId ? { operationId: options.operationId } : {}),
    updateMode: "append",
  };
}

export function prepareRetentionTranscript(
  messages: any[],
  retainFullWindow = false,
): { transcript: string; messageCount: number } | null {
  if (!messages || messages.length === 0) {
    return null;
  }

  let targetMessages: any[];
  if (retainFullWindow) {
    // Chunked retention: retain the full sliding window (omitting internal turns)
    targetMessages = filterInternalAndOperationalTurns(messages);
  } else {
    // Default: retain only the last turn (user message + assistant responses)
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === "user" && isUserTurnInitiator(messages[i])) {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx === -1) {
      return null; // No user message found in turn
    }
    const lastTurnMessages = messages.slice(lastUserIdx);
    const filteredLastTurn =
      filterInternalAndOperationalTurns(lastTurnMessages);
    if (filteredLastTurn.length === 0) {
      return null;
    }
    targetMessages = filteredLastTurn;
  }

  if (!targetMessages || targetMessages.length === 0) {
    return null;
  }

  const structured = buildAnthropicStructuredMessages(targetMessages);
  if (structured.length === 0) return null;
  const transcript = JSON.stringify(structured);
  if (!transcript.trim() || transcript.length < 10) return null;
  return { transcript, messageCount: structured.length };
}
// MCP tool name suffixes that are operational (recall/retain/search/CRUD) and
// shouldn't be retained — preserves agent reasoning without creating feedback
// loops on Hindsight's own MCP surface. Mirrors the claude-code integration.
const OPERATIONAL_TOOL_PATTERN =
  /(?:recall|retain|reflect|search|extract|create_|delete_|update_|get_|list_)/i;
const TOOL_RESULT_MAX_CHARS = 2000;

/**
 * Build an Anthropic-shaped message array from OpenClaw's session messages.
 *
 * OpenClaw stores assistant content as a block array that may contain
 * `text`, `thinking`, and `toolCall` entries, and emits tool results as
 * separate messages with `role: "toolResult"`. The Anthropic wire format
 * expected by Hindsight's Claude Code integration (and downstream consumers)
 * is: assistant messages carry `text` and `tool_use` blocks, and tool
 * results live in a following `user` message as `tool_result` blocks.
 * We translate to that shape here so stored documents are consistent
 * across integrations.
 */
function buildAnthropicStructuredMessages(messages: any[]): Array<{
  role: string;
  content: any[];
  timestamp?: string;
  sender?: RetainedSender;
}> {
  const allowedRoles = new Set(["user", "assistant"]);
  const out: Array<{
    role: string;
    content: any[];
    timestamp?: string;
    sender?: RetainedSender;
  }> = [];

  for (const msg of messages) {
    const rawRole = msg?.role;
    if (rawRole === "toolResult") {
      const toolResultBlock = buildToolResultBlock(msg);
      if (!toolResultBlock) continue;
      // Fold tool_result into a synthetic user message (Anthropic convention),
      // merging with an immediately-preceding synthetic user if one exists so
      // consecutive tool results stay together.
      const last = out[out.length - 1];
      if (
        last &&
        last.role === "user" &&
        last.content.every((b: any) => b.type === "tool_result")
      ) {
        last.content.push(toolResultBlock);
      } else {
        out.push({ role: "user", content: [toolResultBlock] });
      }
      continue;
    }

    if (!allowedRoles.has(rawRole)) continue;

    const blocks = extractStructuredBlocks(msg.content, rawRole);
    if (blocks.length > 0) {
      const timestamp = normalizeMessageTimestamp(msg);
      const sender = extractRetainedSender(msg);
      out.push({
        role: rawRole,
        content: blocks,
        ...(timestamp ? { timestamp } : {}),
        ...(sender ? { sender } : {}),
      });
    }
  }

  return out;
}

function normalizeMessageTimestamp(msg: any): string | undefined {
  const raw = msg?.timestamp;
  if (raw === undefined || raw === null) return undefined;
  const date =
    typeof raw === "number"
      ? new Date(raw)
      : typeof raw === "string"
        ? new Date(raw)
        : undefined;
  if (!date || Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
}

function extractStructuredBlocks(content: any, role: string): any[] {
  if (typeof content === "string") {
    const cleaned = cleanMessageText(content);
    return cleaned ? [{ type: "text", text: cleaned }] : [];
  }
  if (!Array.isArray(content)) return [];

  const sanitizedContent = stripTextRangesFromBlocks(
    stripMemoryTagsFromBlocks(
      sanitizeInternalRuntimeContextFromBlocks(content),
    ),
    findInboundMetaBlocks,
  );
  const blocks: any[] = [];
  for (const block of sanitizedContent) {
    if (!block || typeof block !== "object") continue;
    const blockType = block.type;

    if (blockType === "text") {
      const cleaned = cleanMessageText(block.text ?? "");
      if (cleaned) blocks.push({ type: "text", text: cleaned });
    } else if (blockType === "toolCall" && role === "assistant") {
      const name = typeof block.name === "string" ? block.name : "unknown";
      // Skip Hindsight's own MCP operational tools to avoid feedback loops.
      if (
        name.startsWith("mcp__") &&
        OPERATIONAL_TOOL_PATTERN.test(name.split("__").pop() ?? "")
      )
        continue;
      const input =
        block.arguments && typeof block.arguments === "object"
          ? block.arguments
          : {};
      const id = typeof block.id === "string" ? block.id : undefined;
      const toolUse: any = { type: "tool_use", name, input };
      if (id) toolUse.id = id;
      blocks.push(toolUse);
    }
    // thinking / unknown types are dropped
  }
  return blocks;
}

function buildToolResultBlock(msg: any): any | null {
  const toolUseId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
  const raw = msg.content;
  let text = "";
  if (typeof raw === "string") {
    text = raw;
  } else if (Array.isArray(raw)) {
    text = raw
      .filter((b: any) => b && b.type === "text" && typeof b.text === "string")
      .map((b: any) => b.text)
      .join("\n");
  }
  text = text.trim();
  if (!text) return null;
  if (text.length > TOOL_RESULT_MAX_CHARS) {
    text = text.slice(0, TOOL_RESULT_MAX_CHARS) + "... (truncated)";
  }
  const block: any = { type: "tool_result", content: text };
  if (toolUseId) block.tool_use_id = toolUseId;
  return block;
}

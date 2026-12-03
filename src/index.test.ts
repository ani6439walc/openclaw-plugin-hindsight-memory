import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { createRequire } from "module";
import { join } from "path";
import {
  knowledgeToolDetails,
  KNOWLEDGE_TOOL_RENAMES,
  REGISTERED_KNOWLEDGE_TOOL_NAMES,
  KNOWLEDGE_PAGE_TOOL_DEFINITION,
  PAGE_TOOL_ACTION_MAP,
  executeKnowledgePageAction,
  normalizeAgentBankMap,
  stripMemoryTags,
  extractRecallQuery,
  formatCurrentTimeForRecall,
  formatDocumentRotationBucket,
  formatMemories,
  prepareRetentionTranscript,
  sliceLastTurnsByUserBoundary,
  composeRecallQuery,
  truncateRecallQuery,
  buildRetainRequest,
  getDocumentIdBootToken,
  meetsMinimumVersion,
  parseHindsightApiCapabilities,
  supportsAppendFromCapabilities,
  supportsAsyncRetainOperationIdFromCapabilities,
  createAsyncRetainOperationId,
  refreshAsyncRetainOperationIdCapability,
  parseSessionKey,
  extractTelegramDirectSenderId,
  resolveSessionIdentity,
  resolveAndCacheIdentity,
  getIdentitySkipReason,
  isEphemeralOperationalText,
  isInterSessionInternalEvent,
  deriveBankId,
  resolveBankIdForKnowledgeTools,
  normalizeRetainTags,
  extractInlineRetainTags,
  stripInlineRetainTags,
  stripInlineTimestampPrefix,
  stripRuntimeEnvelope,
  stripInternalRuntimeContext,
  stripMetadataEnvelopes,
  extractSenderIdFromText,
  configureSenderPrefixStripping,
  getPluginConfig,
  scopeClient,
  formatHookPerf,
  DEFAULT_RETAIN_CONTEXT,
  filterInternalAndOperationalTurns,
  isInternalOrOperationalTurnMessage,
  isUserTurnInitiator,
  defaultRetainQueuePath,
} from "./index.js";
import type { PluginConfig, MemoryResult, OpenClawPluginApi } from "./types.js";

const require = createRequire(import.meta.url);
const openclawManifest = require("../openclaw.plugin.json") as {
  configSchema?: {
    properties?: {
      retainContext?: {
        default?: string;
      };
    };
  };
};

// ---------------------------------------------------------------------------
// stripMemoryTags
// ---------------------------------------------------------------------------

describe("stripMemoryTags", () => {
  it("strips simple hindsight_memory_plugin tags", () => {
    const input =
      "User: Hello\n<hindsight_memory_plugin>\nRelevant memories here...\n</hindsight_memory_plugin>\nAssistant: How can I help?";
    expect(stripMemoryTags(input)).toBe(
      "User: Hello\n\nAssistant: How can I help?",
    );
  });

  it("strips legacy hindsight_memories tags", () => {
    const input =
      "User: Hello\n<hindsight_memories>\nRelevant memories here...\n</hindsight_memories>\nAssistant: How can I help?";
    expect(stripMemoryTags(input)).toBe(
      "User: Hello\n\nAssistant: How can I help?",
    );
  });

  it("strips relevant_memories tags", () => {
    const input =
      "Before\n<relevant_memories>\nSome data\n</relevant_memories>\nAfter";
    expect(stripMemoryTags(input)).toBe("Before\n\nAfter");
  });

  it("strips multiple hindsight_memories blocks", () => {
    const input =
      "Start\n<hindsight_memories>\nBlock 1\n</hindsight_memories>\nMiddle\n<hindsight_memories>\nBlock 2\n</hindsight_memories>\nEnd";
    expect(stripMemoryTags(input)).toBe("Start\n\nMiddle\n\nEnd");
  });

  it("handles multiline memory blocks with JSON", () => {
    const input =
      'User: What is the weather?\n<hindsight_memories>\n[\n  {"memory": "User likes sunny weather"}\n]\n</hindsight_memories>\nAssistant: Let me check';
    const result = stripMemoryTags(input);
    expect(result).toBe(
      "User: What is the weather?\n\nAssistant: Let me check",
    );
  });

  it("preserves content without memory tags", () => {
    const input = "User: Hello\nAssistant: Hi there!";
    expect(stripMemoryTags(input)).toBe(input);
  });

  it("strips both tag types in same content", () => {
    const input =
      "A\n<hindsight_memories>\nH mem\n</hindsight_memories>\nB\n<relevant_memories>\nR mem\n</relevant_memories>\nC";
    expect(stripMemoryTags(input)).toBe("A\n\nB\n\nC");
  });

  it("strips tags from a real-world agent conversation with injected memories", () => {
    const input =
      '[role: system]\n<hindsight_memories>\nRelevant memories:\n[{"text": "User prefers dark mode"}]\nUser message: How do I enable dark mode?\n</hindsight_memories>\n[system:end]\n\n[role: user]\nHow do I enable dark mode?\n[user:end]\n\n[role: assistant]\nLet me help you enable dark mode.\n[assistant:end]';

    const result = stripMemoryTags(input);

    expect(result).not.toContain("<hindsight_memories>");
    expect(result).not.toContain("</hindsight_memories>");
    expect(result).not.toContain("User prefers dark mode");
    expect(result).toContain("[role: user]");
    expect(result).toContain("How do I enable dark mode?");
    expect(result).toContain("[role: assistant]");
  });
});

// ---------------------------------------------------------------------------
// stripRuntimeEnvelope
// ---------------------------------------------------------------------------

describe("stripRuntimeEnvelope", () => {
  it("strips leading message id and opaque sender prefix while preserving text", () => {
    const input =
      "[message_id: om_x100b6d3512c5ccb0c084ad240a38842]\n" +
      "ou_cb923a19782fe748cd9fff99454eee31: 我是只retain context的那次改动";

    expect(stripRuntimeEnvelope(input)).toBe("我是只retain context的那次改动");
  });

  it("removes standalone opaque runtime ids", () => {
    const input =
      "om_x100b6d3512c5ccb0c084ad240a38842\n真实内容\noc_abcdef123456";

    expect(stripRuntimeEnvelope(input)).toBe("真实内容");
  });

  it("does not strip ordinary user text with a colon", () => {
    const input = "计划: 今天修 retain 污染";

    expect(stripRuntimeEnvelope(input)).toBe(input);
  });
});

// ---------------------------------------------------------------------------
// extractRecallQuery
// ---------------------------------------------------------------------------

describe("extractRecallQuery", () => {
  it("applies a configured minimum after trimming on both input paths", () => {
    expect(extractRecallQuery(" 好 ", undefined, 1)).toBe("好");
    expect(extractRecallQuery(undefined, " 繼續 ", 2)).toBe("繼續");
    expect(extractRecallQuery("四個中文字", undefined, 6)).toBeNull();
    expect(extractRecallQuery(undefined, "四個中文字", 6)).toBeNull();
    expect(extractRecallQuery(" ", " ", 1)).toBeNull();
  });

  it("returns rawMessage when it is long enough", () => {
    expect(extractRecallQuery("What is my favorite food?", undefined)).toBe(
      "What is my favorite food?",
    );
  });

  it("returns null when rawMessage is too short and prompt is absent", () => {
    expect(extractRecallQuery("Hi", undefined)).toBeNull();
    expect(extractRecallQuery("", "")).toBeNull();
    expect(extractRecallQuery(undefined, undefined)).toBeNull();
  });

  it("returns null when both rawMessage and prompt are too short", () => {
    expect(extractRecallQuery("Hey", "Hey")).toBeNull();
  });

  it("falls back to prompt when rawMessage is absent", () => {
    const result = extractRecallQuery(
      undefined,
      "What programming language do I prefer?",
    );
    expect(result).toBe("What programming language do I prefer?");
  });

  it("returns null when rawMessage is absent and prompt is bare metadata", () => {
    const metadataPrompt =
      'Conversation info (untrusted metadata):\n```json\n{"message_id": "abc123"}\n```';
    expect(extractRecallQuery(undefined, metadataPrompt)).toBeNull();
  });

  it("falls back to prompt when rawMessage is metadata but prompt has real content", () => {
    const result = extractRecallQuery(
      "Conversation info (untrusted metadata):",
      "System: You are c0der.\n\nhow many cats do i have?",
    );
    expect(result).toBe("how many cats do i have?");
  });

  it("strips leading System: lines from prompt", () => {
    const prompt =
      "System: You are an agent.\nSystem: Use tools wisely.\n\nWhat is my name?";
    const result = extractRecallQuery(undefined, prompt);
    expect(result).not.toContain("System:");
    expect(result).toContain("What is my name?");
  });

  it("strips [Channel] envelope header and returns inner message", () => {
    const prompt = "[Telegram Chat]\nWhat is my favorite hobby?";
    const result = extractRecallQuery(undefined, prompt);
    expect(result).toBe("What is my favorite hobby?");
  });

  it("strips [from: SenderName] footer from group chat prompts", () => {
    const prompt =
      "[Slack Channel #general]\nWhat should I eat for lunch?\n[from: Alice]";
    const result = extractRecallQuery(undefined, prompt);
    expect(result).not.toContain("[from: Alice]");
    expect(result).toContain("What should I eat for lunch?");
  });

  it("strips Feishu runtime ids from recall query text", () => {
    const rawMessage =
      "[message_id: om_x100b6d3512c5ccb0c084ad240a38842]\n" +
      "ou_cb923a19782fe748cd9fff99454eee31: 这个修复是否进入生产？";

    const result = extractRecallQuery(rawMessage, undefined);

    expect(result).toBe("这个修复是否进入生产？");
  });

  it("handles full envelope with System lines, channel header, and from footer", () => {
    const prompt =
      "System: You are a helpful agent.\n\n[Discord Server]\nRemind me what I said about Python?\n[from: Bob]";
    const result = extractRecallQuery(undefined, prompt);
    expect(result).not.toContain("System:");
    expect(result).not.toContain("[Discord");
    expect(result).not.toContain("[from: Bob]");
    expect(result).toContain("Remind me what I said about Python?");
  });

  it("strips session abort hint from prompt", () => {
    const prompt =
      "Note: The previous agent run was aborted by the user\n\n[Telegram]\nWhat is my cat's name?";
    const result = extractRecallQuery(undefined, prompt);
    expect(result).not.toContain("Note: The previous agent run was aborted");
    expect(result).toContain("What is my cat's name?");
  });

  it("returns null when prompt reduces to < 5 chars after stripping", () => {
    // Envelope with almost-empty inner message
    const prompt = "[Telegram Chat]\nHi";
    const result = extractRecallQuery(undefined, prompt);
    expect(result).toBeNull();
  });

  it("prefers rawMessage over prompt even when prompt is longer", () => {
    const rawMessage = "What do I like to eat?";
    const prompt = "[Telegram]\nWhat do I like to eat?\n[from: Alice]";
    const result = extractRecallQuery(rawMessage, prompt);
    // Should return the clean rawMessage verbatim
    expect(result).toBe(rawMessage);
    expect(result).not.toContain("[from: Alice]");
  });

  it("trims whitespace from result", () => {
    const result = extractRecallQuery("   What is my job?   ", undefined);
    expect(result).toBe("What is my job?");
  });

  it("rejects OpenClaw untrusted metadata messages as rawMessage", () => {
    const result = extractRecallQuery(
      "Conversation info (untrusted metadata):",
      undefined,
    );
    expect(result).toBeNull();
  });

  it("rejects untrusted metadata even when prompt is also metadata", () => {
    const result = extractRecallQuery(
      "Conversation info (untrusted metadata):",
      "Conversation info (untrusted metadata): some details",
    );
    expect(result).toBeNull();
  });

  it("falls back to prompt when rawMessage is metadata", () => {
    const result = extractRecallQuery(
      "Conversation info (untrusted metadata):",
      "How many cats do I have?",
    );
    expect(result).toBe("How many cats do I have?");
  });
});

// ---------------------------------------------------------------------------
// formatMemories
// ---------------------------------------------------------------------------

describe("formatMemories", () => {
  const makeMemoryResult = (
    overrides: Partial<MemoryResult>,
  ): MemoryResult => ({
    id: "mem-1",
    text: "default text",
    type: "world",
    entities: [],
    context: "",
    occurred_start: null,
    occurred_end: null,
    mentioned_at: null,
    document_id: null,
    metadata: null,
    chunk_id: null,
    tags: [],
    ...overrides,
  });

  it("formats memories as a bulleted list", () => {
    const memories: MemoryResult[] = [
      makeMemoryResult({
        id: "1",
        text: "User prefers dark mode",
        type: "world",
        mentioned_at: "2023-01-01T12:00:00Z",
      }),
      makeMemoryResult({
        id: "2",
        text: "User is learning Rust",
        type: "experience",
        mentioned_at: null,
      }),
    ];
    const output = formatMemories(memories);
    expect(output).toBe(
      "- User prefers dark mode [world] (2023-01-01T12:00:00Z)\n\n- User is learning Rust [experience]",
    );
  });

  it("appends a [doc:...] marker when document_id is present", () => {
    const memories: MemoryResult[] = [
      makeMemoryResult({
        id: "1",
        text: "ComfyUI flux tip",
        type: "world",
        mentioned_at: "2026-07-04T00:00:00Z",
        document_id: "openclaw:agent:main:tg:-1003825475854",
      }),
    ];
    expect(formatMemories(memories)).toBe(
      "- ComfyUI flux tip [world] (2026-07-04T00:00:00Z) [doc:openclaw:agent:main:tg:-1003825475854]",
    );
  });

  it("omits the [doc:...] marker when document_id is missing (e.g. observations)", () => {
    const memories: MemoryResult[] = [
      makeMemoryResult({
        id: "1",
        text: "User prefers dark mode",
        type: "observation",
        mentioned_at: "2026-01-01T00:00:00Z",
        document_id: null,
      }),
    ];
    const output = formatMemories(memories);
    expect(output).toBe(
      "- User prefers dark mode [observation] (2026-01-01T00:00:00Z)",
    );
    expect(output).not.toContain("[doc:");
  });

  it("omits the [doc:...] marker when document_id is an empty string", () => {
    const memories: MemoryResult[] = [
      makeMemoryResult({
        id: "1",
        text: "User likes tea",
        type: "experience",
        document_id: "",
      }),
    ];
    const output = formatMemories(memories);
    expect(output).toBe("- User likes tea [experience]");
    expect(output).not.toContain("[doc:");
  });

  it("renders a collapsed occurred window when start and end match", () => {
    const memories: MemoryResult[] = [
      makeMemoryResult({
        id: "1",
        text: "Deployed the new indexer",
        type: "experience",
        mentioned_at: "2026-01-20T00:00:00Z",
        occurred_start: "2026-01-15T10:30:00Z",
        occurred_end: "2026-01-15T10:30:00Z",
      }),
    ];
    expect(formatMemories(memories)).toBe(
      "- Deployed the new indexer [experience] (2026-01-20T00:00:00Z) [occurred: 2026-01-15T10:30:00Z]",
    );
  });

  it("renders a range when start and end differ", () => {
    const memories: MemoryResult[] = [
      makeMemoryResult({
        id: "1",
        text: "Visited Paris",
        type: "experience",
        occurred_start: "2026-03-01T00:00:00Z",
        occurred_end: "2026-03-08T00:00:00Z",
      }),
    ];
    expect(formatMemories(memories)).toBe(
      "- Visited Paris [experience] [occurred: 2026-03-01T00:00:00Z → 2026-03-08T00:00:00Z]",
    );
  });

  it("renders an open-ended window when only one bound is present", () => {
    const startOnly = formatMemories([
      makeMemoryResult({
        text: "Started at Vectorize",
        occurred_start: "2026-02-01T00:00:00Z",
      }),
    ]);
    expect(startOnly).toBe(
      "- Started at Vectorize [world] [occurred from: 2026-02-01T00:00:00Z]",
    );

    const endOnly = formatMemories([
      makeMemoryResult({
        text: "Left the old team",
        occurred_end: "2026-02-01T00:00:00Z",
      }),
    ]);
    expect(endOnly).toBe(
      "- Left the old team [world] [occurred until: 2026-02-01T00:00:00Z]",
    );
  });

  it("orders the occurred window before the [doc:...] marker", () => {
    const memories: MemoryResult[] = [
      makeMemoryResult({
        id: "1",
        text: "Fixed the LiteLLM port issue",
        type: "experience",
        mentioned_at: "2026-01-15T00:00:00Z",
        occurred_start: "2026-01-14T09:00:00Z",
        occurred_end: "2026-01-14T11:00:00Z",
        document_id: "openclaw:agent:main:tg:-1003825475854",
      }),
    ];
    expect(formatMemories(memories)).toBe(
      "- Fixed the LiteLLM port issue [experience] (2026-01-15T00:00:00Z) " +
        "[occurred: 2026-01-14T09:00:00Z → 2026-01-14T11:00:00Z] " +
        "[doc:openclaw:agent:main:tg:-1003825475854]",
    );
  });

  it("omits the occurred window when neither bound is present", () => {
    const output = formatMemories([
      makeMemoryResult({
        text: "User likes tea",
        occurred_start: null,
        occurred_end: null,
      }),
    ]);
    expect(output).toBe("- User likes tea [world]");
    expect(output).not.toContain("[occurred");
  });

  it("returns empty string for empty memories", () => {
    expect(formatMemories([])).toBe("");
  });
});

// ---------------------------------------------------------------------------
// formatCurrentTimeForRecall
// ---------------------------------------------------------------------------

describe("formatCurrentTimeForRecall", () => {
  it.each([
    ["UTC", "2026-01-03T04:05:00Z", "Current time (UTC): 2026-01-03 04:05"],
    [
      "Asia/Taipei",
      "2026-12-01T17:34:00Z",
      "Current time (UTC+08:00): 2026-12-02 01:34",
    ],
    [
      "Asia/Kathmandu",
      "2026-12-01T18:15:00Z",
      "Current time (UTC+05:45): 2026-12-02 00:00",
    ],
    [
      "America/New_York",
      "2026-07-01T03:00:00Z",
      "Current time (UTC-04:00): 2026-06-30 23:00",
    ],
    [
      "America/New_York",
      "2026-12-01T03:00:00Z",
      "Current time (UTC-05:00): 2026-11-30 22:00",
    ],
  ])("formats %s at %s", (zone, instant, expected) => {
    expect(formatCurrentTimeForRecall(new Date(instant), zone)).toBe(expected);
  });

  it.each([undefined, "Invalid/Zone"])(
    "uses the host timezone for %s",
    (zone) => {
      const date = new Date("2026-12-01T17:34:00Z");
      const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
      expect(formatCurrentTimeForRecall(date, zone)).toBe(
        formatCurrentTimeForRecall(date, host),
      );
    },
  );
});

// ---------------------------------------------------------------------------
// retention helpers
// ---------------------------------------------------------------------------

describe("formatDocumentRotationBucket", () => {
  it.each([
    ["2024-12-30", "2025-W01"],
    ["2026-12-31", "2026-W53"],
    ["2027-01-01", "2026-W53"],
    ["2027-01-04", "2027-W01"],
  ])("assigns %s to ISO week %s", (date, expected) => {
    expect(
      formatDocumentRotationBucket(Date.parse(date), "weekly", "UTC"),
    ).toBe(expected);
  });

  it.each([
    ["weekly", "2026-12-06T16:30:00.000Z", "UTC", "2026-W49"],
    ["weekly", "2026-12-06T16:30:00.000Z", "Asia/Taipei", "2026-W50"],
    ["monthly", "2026-11-30T16:30:00.000Z", "UTC", "2026-11"],
    ["monthly", "2026-11-30T16:30:00.000Z", "America/Los_Angeles", "2026-11"],
    ["monthly", "2026-11-30T16:30:00.000Z", "Asia/Taipei", "2026-12"],
    ["monthly", "2026-12-31T16:00:00.000Z", "Asia/Taipei", "2027-01"],
  ] as const)(
    "uses the %s bucket at %s in %s",
    (rotation, instant, zone, expected) => {
      expect(
        formatDocumentRotationBucket(Date.parse(instant), rotation, zone),
      ).toBe(expected);
    },
  );

  it.each([undefined, "Invalid/Zone"])(
    "uses the host timezone for %s",
    (zone) => {
      const now = Date.parse("2026-11-30T16:30:00.000Z");
      const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
      expect(formatDocumentRotationBucket(now, "monthly", zone)).toBe(
        formatDocumentRotationBucket(now, "monthly", host),
      );
    },
  );
});

describe("normalizeRetainTags", () => {
  it("trims, deduplicates, and preserves order for string arrays", () => {
    expect(
      normalizeRetainTags([
        " source_system:openclaw ",
        "agent:main",
        "agent:main",
        "",
      ]),
    ).toEqual(["source_system:openclaw", "agent:main"]);
  });

  it("drops non-string values instead of stringifying them", () => {
    expect(
      normalizeRetainTags([
        "agent:main",
        { a: 1 } as unknown as string,
        42 as unknown as string,
        null as unknown as string,
      ]),
    ).toEqual(["agent:main"]);
  });

  it("accepts comma-separated strings", () => {
    expect(
      normalizeRetainTags(" source_system:openclaw, agent:main , agent:main "),
    ).toEqual(["source_system:openclaw", "agent:main"]);
  });
});

describe("inline retain tag helpers", () => {
  it("extracts retain tags from inline directives", () => {
    expect(
      extractInlineRetainTags(
        "hello <retain_tags> client:acme, type:decision, client:acme </retain_tags> world",
      ),
    ).toEqual(["client:acme", "type:decision"]);
  });

  it("supports hindsight_retain_tags alias and strips directives from content", () => {
    const input =
      "Keep this.\n<hindsight_retain_tags>scope:user</hindsight_retain_tags>\nNot the directive.";
    expect(extractInlineRetainTags(input)).toEqual(["scope:user"]);
    expect(stripInlineRetainTags(input)).toBe(
      "Keep this.\n\nNot the directive.",
    );
  });
});

describe("buildRetainRequest", () => {
  it.each([
    ["weekly", ":2026-W49"],
    ["monthly", ":2026-12"],
    ["none", ""],
    [undefined, ""],
  ] as const)(
    "uses the configured %s document ID in append mode",
    (rotation, suffix) => {
      const sessionKey = "agent:main:main";
      const request = buildRetainRequest(
        "hello world",
        2,
        { sessionKey },
        rotation === undefined ? {} : { retainDocumentRotation: rotation },
        Date.parse("2026-12-04T00:00:00.000Z"),
        { appendSupported: true, timeZone: "UTC", turnIndex: 1 },
      );

      expect(request.documentId).toBe(`openclaw:${sessionKey}${suffix}`);
      expect(request.updateMode).toBe("append");
    },
  );

  it.each([
    ["weekly", { appendSupported: false }],
    ["weekly", {}],
    ["monthly", { appendSupported: false }],
    ["monthly", {}],
  ] as const)(
    "preserves legacy document IDs for %s with %j",
    (retainDocumentRotation, options) => {
      const sessionKey = "agent:main:main";
      for (const retentionScope of ["turn", "window"] as const) {
        const request = buildRetainRequest(
          "hello world",
          2,
          { sessionKey },
          { retainDocumentRotation },
          Date.parse("2026-12-04T00:00:00.000Z"),
          { ...options, retentionScope, turnIndex: 4 },
        );

        expect(request.documentId).toBe(
          `openclaw:${sessionKey}:${retentionScope}:${getDocumentIdBootToken()}:000004`,
        );
        expect(request.updateMode).toBeUndefined();
      }
    },
  );

  it("uses session-scoped doc id + update_mode=append when API supports it", () => {
    const request = buildRetainRequest(
      "hello world",
      2,
      {
        agentId: "main",
        sessionKey: "agent:main:main",
        messageProvider: "discord",
        channelId: "channel:123",
        senderId: "user:456",
      },
      {
        retainSource: "openclaw",
        retainTags: ["source_system:openclaw", "agent:agentname"],
      },
      1700000000000,
      { appendSupported: true },
    );

    expect(request).toEqual({
      content: "hello world",
      documentId: "openclaw:agent:main:main",
      context: DEFAULT_RETAIN_CONTEXT,
      metadata: {
        retained_at: expect.any(String),
        message_count: "2",
        source: "openclaw",
        retention_scope: "turn",
        turn_index: "1",
        session_key: "agent:main:main",
        agent_id: "main",
        provider: "discord",
        channel_type: "discord",
        channel_id: "channel:123",
        thread_id: undefined,
        sender_id: "user:456",
      },
      tags: ["source_system:openclaw", "agent:agentname"],
      updateMode: "append",
    });
  });

  it("includes the default retain context guidance", () => {
    const request = buildRetainRequest(
      "hello world",
      1,
      {},
      {},
      1700000000000,
      { turnIndex: 1 },
    );

    expect(request.context).toBe(DEFAULT_RETAIN_CONTEXT);
  });

  it("keeps sender/channel/provider in retain metadata", () => {
    const request = buildRetainRequest(
      "hello world",
      1,
      {
        sessionKey: "agent:main:feishu:oc_abcdef123456",
        messageProvider: "feishu",
        channelId: "oc_abcdef123456",
        senderId: "ou_cb923a19782fe748cd9fff99454eee31",
      },
      {},
      1700000000000,
      { turnIndex: 1 },
    );

    expect(request.metadata).toMatchObject({
      provider: "feishu",
      channel_id: "oc_abcdef123456",
      sender_id: "ou_cb923a19782fe748cd9fff99454eee31",
    });
  });

  it("describes routing metadata and assistant/user roles in the default retain context", () => {
    expect(DEFAULT_RETAIN_CONTEXT).toContain("routing identifiers");
    expect(DEFAULT_RETAIN_CONTEXT).toContain("operational routing identifiers");
    expect(DEFAULT_RETAIN_CONTEXT).toContain("AI assistant");
  });

  it("uses a configured retain context when provided", () => {
    const request = buildRetainRequest(
      "hello world",
      1,
      {},
      { retainContext: "Custom extraction guidance." },
      1700000000000,
      { turnIndex: 1 },
    );

    expect(request.context).toBe("Custom extraction guidance.");
  });

  it("trims configured retain context before sending it", () => {
    const request = buildRetainRequest(
      "hello world",
      1,
      {},
      { retainContext: "  Custom extraction guidance. \n" },
      1700000000000,
      { turnIndex: 1 },
    );

    expect(request.context).toBe("Custom extraction guidance.");
  });

  it("falls back to per-turn doc id when appendSupported is false (older API)", () => {
    const request = buildRetainRequest(
      "hello world",
      2,
      {
        agentId: "main",
        sessionKey: "agent:main:main",
        messageProvider: "discord",
      },
      { retainSource: "openclaw" },
      1700000000000,
      { turnIndex: 4, appendSupported: false },
    );
    expect(request.documentId).toBe(
      `openclaw:agent:main:main:turn:${getDocumentIdBootToken()}:000004`,
    );
    expect(request.updateMode).toBeUndefined();
  });

  it("defaults to per-turn fallback when appendSupported flag is omitted (conservative)", () => {
    const request = buildRetainRequest(
      "hello world",
      2,
      {
        agentId: "main",
        sessionKey: "agent:main:main",
        messageProvider: "discord",
      },
      { retainSource: "openclaw" },
      1700000000000,
      { turnIndex: 6 },
    );
    expect(request.documentId).toBe(
      `openclaw:agent:main:main:turn:${getDocumentIdBootToken()}:000006`,
    );
    expect(request.updateMode).toBeUndefined();
  });

  it("stamps a stable per-process boot token into fallback doc ids (#3686)", () => {
    // The turn counter lives in memory, so it restarts at 1 on every host
    // restart. The boot token is what keeps the replayed counter from landing
    // on the previous run's document, which retain would then *replace*.
    const ctx = { agentId: "main", sessionKey: "agent:main:main" };
    const first = buildRetainRequest("a", 1, ctx, {}, 1700000000000, {
      turnIndex: 1,
    });
    const second = buildRetainRequest("b", 1, ctx, {}, 1700000000000, {
      turnIndex: 2,
    });

    expect(getDocumentIdBootToken()).toMatch(/^[0-9a-f]{8}$/);
    // Same process → same token, so ids stay comparable within a run.
    expect(first.documentId).toBe(
      `openclaw:agent:main:main:turn:${getDocumentIdBootToken()}:000001`,
    );
    expect(second.documentId).toBe(
      `openclaw:agent:main:main:turn:${getDocumentIdBootToken()}:000002`,
    );
    expect(first.documentId).not.toBe(second.documentId);
  });

  it("uses window ids and metadata for chunked retention", () => {
    const request = buildRetainRequest(
      "hello world",
      4,
      {
        agentId: "agentname",
        sessionKey: "agent:agentname:discord:group:123:topic:456",
        messageProvider: "discord",
        senderId: "user:456",
      },
      {
        retainSource: "openclaw",
      },
      1700000000000,
      {
        retentionScope: "window",
        turnIndex: 2,
        windowTurns: 2,
      },
    );

    expect(request.documentId).toBe(
      `openclaw:agent:agentname:discord:group:123:topic:456:window:${getDocumentIdBootToken()}:000002`,
    );
    expect(request.metadata).toMatchObject({
      source: "openclaw",
      retention_scope: "window",
      turn_index: "2",
      agent_id: "agentname",
      provider: "discord",
      channel_type: "discord",
      channel_id: "group:123:topic:456",
      thread_id: "456",
      sender_id: "user:456",
      window_turns: "2",
    });
  });

  it("merges configured retain tags with inline per-message tags", () => {
    const request = buildRetainRequest(
      "hello world",
      1,
      {},
      {
        retainTags: ["source_system:openclaw", "agent:main"],
      },
      1700000000000,
      {
        turnIndex: 1,
        tags: ["client:acme", "agent:main"],
      },
    );

    expect(request.tags).toEqual([
      "source_system:openclaw",
      "agent:main",
      "client:acme",
    ]);
  });

  it("defaults source metadata to openclaw when unset", () => {
    const request = buildRetainRequest(
      "hello world",
      1,
      {},
      {},
      1700000000000,
      { turnIndex: 1 },
    );
    expect(request.metadata?.source).toBe("openclaw");
    expect(request.tags).toBeUndefined();
  });

  it("preserves provider fallback without backfilling channel_type from the session key", () => {
    const request = buildRetainRequest(
      "hello world",
      1,
      {
        sessionKey: "agent:main:telegram:direct:12345",
      },
      {},
      1700000000000,
      { turnIndex: 1 },
    );

    expect(request.metadata).toMatchObject({
      provider: "telegram",
      channel_type: undefined,
      channel_id: "direct:12345",
      sender_id: "12345",
    });
  });
});

describe("stripInlineTimestampPrefix", () => {
  it("strips weekday/date/time/GMT offset prefixes", () => {
    expect(
      stripInlineTimestampPrefix("[Wed 2026-04-15 10:44 GMT+2] hello"),
    ).toBe("hello");
    expect(stripInlineTimestampPrefix("[Mon 2026-01-05 9:07 GMT-5] x")).toBe(
      "x",
    );
    expect(stripInlineTimestampPrefix("[Sun 2025-12-07 23:59:30 UTC] y")).toBe(
      "y",
    );
  });

  it("leaves unrelated content untouched", () => {
    expect(stripInlineTimestampPrefix("just text")).toBe("just text");
    expect(stripInlineTimestampPrefix("[Random] not a timestamp")).toBe(
      "[Random] not a timestamp",
    );
  });
});

// ---------------------------------------------------------------------------
// prepareRetentionTranscript
// ---------------------------------------------------------------------------

describe("prepareRetentionTranscript", () => {
  const baseConfig: PluginConfig = {
    dynamicBankId: true,
    retainRoles: ["user", "assistant"],
  };

  it("lifts message timestamps into a structured field and strips inline prefix (json+toolcalls)", () => {
    const messages = [
      {
        role: "user",
        timestamp: 1776246240000,
        content: [
          {
            type: "text",
            text: "[Wed 2026-04-15 10:44 GMT+2] just pick some news",
          },
        ],
      },
      {
        role: "assistant",
        timestamp: 1776246243000,
        content: [{ type: "text", text: "Got it." }],
      },
    ];
    const result = prepareRetentionTranscript(messages, baseConfig);
    expect(result).not.toBeNull();
    const parsed = JSON.parse(result!.transcript);
    expect(parsed).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "just pick some news" }],
        timestamp: "2026-04-15T09:44:00.000Z",
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Got it." }],
        timestamp: "2026-04-15T09:44:03.000Z",
      },
    ]);
  });

  it("lifts message timestamps into a structured field (json without toolcalls)", () => {
    const config: PluginConfig = { ...baseConfig, retainToolCalls: false };
    const messages = [
      {
        role: "user",
        timestamp: 1776246240000,
        content: "[Wed 2026-04-15 10:44 GMT+2] hi there",
      },
    ];
    const result = prepareRetentionTranscript(messages, config);
    expect(result).not.toBeNull();
    const parsed = JSON.parse(result!.transcript);
    expect(parsed).toEqual([
      {
        role: "user",
        content: "hi there",
        timestamp: "2026-04-15T09:44:00.000Z",
      },
    ]);
  });

  it("returns null if no user message found (turn boundary)", () => {
    const messages = [
      { role: "assistant", content: "Hello" },
      { role: "system", content: "Context" },
    ];
    const result = prepareRetentionTranscript(messages, baseConfig);
    expect(result).toBeNull();
  });

  it("retains from last user message onwards", () => {
    const messages = [
      { role: "user", content: "Old user" },
      { role: "assistant", content: "Old assistant" },
      { role: "user", content: "New user" },
      { role: "assistant", content: "New assistant" },
    ];
    const result = prepareRetentionTranscript(messages, baseConfig);
    expect(result).not.toBeNull();
    expect(result?.transcript).toContain("New user");
    expect(result?.transcript).toContain("New assistant");
    expect(result?.transcript).not.toContain("Old user");
  });

  it("filters out excluded roles", () => {
    const config: PluginConfig = { ...baseConfig, retainRoles: ["user"] };
    const messages = [
      { role: "user", content: "User msg" },
      { role: "assistant", content: "Assistant msg" },
    ];
    const result = prepareRetentionTranscript(messages, config);
    expect(result).not.toBeNull();
    expect(result?.transcript).toContain("User msg");
    expect(result?.transcript).not.toContain("Assistant msg");
  });

  it("handles array content", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "Hello array" }] },
    ];
    const result = prepareRetentionTranscript(messages, baseConfig);
    expect(result?.transcript).toContain("Hello array");
  });

  it("strips memory tags from retained content (feedback loop prevention)", () => {
    const messages = [
      { role: "user", content: "What is dark mode?" },
      {
        role: "assistant",
        content:
          "<hindsight_memory_plugin>\nUser prefers dark mode\n</hindsight_memory_plugin>\nHere is how to enable dark mode.",
      },
    ];
    const result = prepareRetentionTranscript(messages, baseConfig);
    expect(result).not.toBeNull();
    expect(result?.transcript).not.toContain("<hindsight_memory_plugin>");
    expect(result?.transcript).not.toContain("User prefers dark mode");
    expect(result?.transcript).toContain("Here is how to enable dark mode.");
  });

  it("strips inline retain-tag directives from retained content", () => {
    const messages = [
      {
        role: "user",
        content:
          "Remember this.\n<retain_tags>client:acme, type:decision</retain_tags>\nActual content.",
      },
      { role: "assistant", content: "Got it." },
    ];
    const result = prepareRetentionTranscript(messages, baseConfig);
    expect(result).not.toBeNull();
    expect(result?.transcript).toContain("Remember this.");
    expect(result?.transcript).toContain("Actual content.");
    expect(result?.transcript).not.toContain("<retain_tags>");
    expect(result?.transcript).not.toContain("client:acme");
  });

  it("strips OpenClaw metadata and Feishu runtime headers from retained structured content", () => {
    const messages = [
      {
        role: "user",
        content:
          'Conversation info (untrusted metadata):\n```json\n{"message_id":"om_x100b6d3512c5ccb0c084ad240a38842","sender_id":"ou_cb923a19782fe748cd9fff99454eee31"}\n```\n' +
          "[message_id: om_x100b6d3512c5ccb0c084ad240a38842]\n" +
          "ou_cb923a19782fe748cd9fff99454eee31: 我是只retain context的那次改动",
      },
    ];

    const result = prepareRetentionTranscript(messages, baseConfig);

    expect(result).not.toBeNull();
    expect(JSON.parse(result!.transcript)).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "我是只retain context的那次改动" }],
      },
    ]);
    expect(result!.transcript).not.toContain("Conversation info");
    expect(result!.transcript).not.toContain("message_id");
    expect(result!.transcript).not.toContain(
      "om_x100b6d3512c5ccb0c084ad240a38842",
    );
    expect(result!.transcript).not.toContain(
      "ou_cb923a19782fe748cd9fff99454eee31",
    );
  });

  it("strips Feishu runtime headers from retained text-only content", () => {
    const config: PluginConfig = { ...baseConfig, retainToolCalls: false };
    const messages = [
      {
        role: "user",
        content:
          "[message_id: om_x100b6d3512c5ccb0c084ad240a38842]\n" +
          "ou_cb923a19782fe748cd9fff99454eee31: 我是只retain context的那次改动",
      },
    ];

    const result = prepareRetentionTranscript(messages, config);

    expect(result).not.toBeNull();
    expect(JSON.parse(result!.transcript)).toEqual([
      { role: "user", content: "我是只retain context的那次改动" },
    ]);
  });

  it("strips runtime headers that appear after an inline timestamp", () => {
    const messages = [
      {
        role: "user",
        content:
          "[Wed 2026-06-03 19:54 GMT+8]\n" +
          "[message_id: om_x100b6d3512c5ccb0c084ad240a38842]\n" +
          "ou_cb923a19782fe748cd9fff99454eee31: 我是只retain context的那次改动",
      },
    ];

    const result = prepareRetentionTranscript(messages, baseConfig);

    expect(result).not.toBeNull();
    expect(JSON.parse(result!.transcript)).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "我是只retain context的那次改动" }],
      },
    ]);
  });

  it("strips memory tags from user message when prependContext is prepended to it", () => {
    // Simulates the host prepending prependContext to the user message content
    const userContent = `<hindsight_memory_plugin>\nRelevant memories:\n- User prefers dark mode [world]\n\nUser message: What is dark mode?\n</hindsight_memory_plugin>\nWhat is dark mode?`;
    const messages = [
      { role: "user", content: userContent },
      { role: "assistant", content: "Dark mode is a display setting." },
    ];
    const result = prepareRetentionTranscript(messages, baseConfig);
    expect(result).not.toBeNull();
    expect(result?.transcript).not.toContain("<hindsight_memory_plugin>");
    expect(result?.transcript).not.toContain("User prefers dark mode");
    expect(result?.transcript).toContain("What is dark mode?");
    expect(result?.transcript).toContain("Dark mode is a display setting.");
  });

  it("emits Anthropic-shaped typed blocks by default (retainToolCalls=true)", () => {
    const messages = [
      { role: "user", content: "Hello there" },
      { role: "assistant", content: "Hi back" },
    ];
    const result = prepareRetentionTranscript(messages, baseConfig);
    expect(result).not.toBeNull();
    const parsed = JSON.parse(result!.transcript);
    expect(parsed).toEqual([
      { role: "user", content: [{ type: "text", text: "Hello there" }] },
      { role: "assistant", content: [{ type: "text", text: "Hi back" }] },
    ]);
    expect(result!.transcript).not.toContain("[role:");
  });

  it("flattens content to a string when retainToolCalls is false", () => {
    const config: PluginConfig = { ...baseConfig, retainToolCalls: false };
    const messages = [
      { role: "user", content: "Hello there" },
      { role: "assistant", content: "Hi back" },
    ];
    const result = prepareRetentionTranscript(messages, config);
    expect(JSON.parse(result!.transcript)).toEqual([
      { role: "user", content: "Hello there" },
      { role: "assistant", content: "Hi back" },
    ]);
  });

  it("retains assistant tool_use blocks and folds toolResult into a user tool_result block", () => {
    const messages = [
      {
        role: "user",
        content: [{ type: "text", text: "What is the weather?" }],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "deliberation — should be stripped" },
          { type: "text", text: "Let me check." },
          {
            type: "toolCall",
            id: "call_abc",
            name: "get_weather",
            arguments: { city: "SF" },
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "call_abc",
        toolName: "get_weather",
        content: [{ type: "text", text: "sunny, 62F" }],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "It's sunny, 62F." }],
      },
    ];
    const result = prepareRetentionTranscript(messages, baseConfig);
    expect(result).not.toBeNull();
    const parsed = JSON.parse(result!.transcript);
    expect(parsed).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "What is the weather?" }],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me check." },
          {
            type: "tool_use",
            name: "get_weather",
            input: { city: "SF" },
            id: "call_abc",
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            content: "sunny, 62F",
            tool_use_id: "call_abc",
          },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "It's sunny, 62F." }],
      },
    ]);
  });

  it("filters operational MCP tool calls to avoid feedback loops", () => {
    const messages = [
      { role: "user", content: "recall stuff" },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "c1",
            name: "mcp__hindsight__recall",
            arguments: { query: "x" },
          },
          {
            type: "toolCall",
            id: "c2",
            name: "mcp__other__send_message",
            arguments: { text: "hi" },
          },
          { type: "text", text: "Done." },
        ],
      },
    ];
    const result = prepareRetentionTranscript(messages, baseConfig);
    const parsed = JSON.parse(result!.transcript);
    const assistantBlocks = parsed[1].content;
    expect(
      assistantBlocks.some(
        (b: any) =>
          b.type === "tool_use" && b.name === "mcp__hindsight__recall",
      ),
    ).toBe(false);
    expect(
      assistantBlocks.some(
        (b: any) =>
          b.type === "tool_use" && b.name === "mcp__other__send_message",
      ),
    ).toBe(true);
  });

  it("truncates tool_result content at 2000 chars", () => {
    const big = "x".repeat(3000);
    const messages = [
      { role: "user", content: "run tool" },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "c1", name: "noop", arguments: {} }],
      },
      {
        role: "toolResult",
        toolCallId: "c1",
        content: [{ type: "text", text: big }],
      },
    ];
    const result = prepareRetentionTranscript(messages, baseConfig);
    const parsed = JSON.parse(result!.transcript);
    const toolResult = parsed.find((m: any) =>
      m.content.some((b: any) => b.type === "tool_result"),
    ).content[0];
    expect(toolResult.content.endsWith("... (truncated)")).toBe(true);
    expect(toolResult.content.length).toBe(2000 + "... (truncated)".length);
  });

  it('emits legacy text markers when retainFormat is "text"', () => {
    const config: PluginConfig = { ...baseConfig, retainFormat: "text" };
    const messages = [
      { role: "user", content: "Hello there" },
      { role: "assistant", content: "Hi back" },
    ];
    const result = prepareRetentionTranscript(messages, config);
    expect(result).not.toBeNull();
    expect(result!.transcript).toContain(
      "[role: user]\nHello there\n[user:end]",
    );
    expect(result!.transcript).toContain(
      "[role: assistant]\nHi back\n[assistant:end]",
    );
  });

  it("reports accurate messageCount excluding empty messages", () => {
    const messages = [
      { role: "user", content: "Real message" },
      {
        role: "assistant",
        content:
          "<hindsight_memory_plugin>\nonly tags\n</hindsight_memory_plugin>",
      },
      { role: "assistant", content: "Actual response" },
    ];
    const result = prepareRetentionTranscript(messages, baseConfig);
    expect(result).not.toBeNull();
    // The middle message becomes empty after tag stripping, so messageCount should be 2
    expect(result?.messageCount).toBe(2);
  });

  it("does not wrap retained JSON content in a context header", () => {
    const config: PluginConfig = { ...baseConfig, retainToolCalls: false };
    const messages = [{ role: "user", content: "What's MIN-123 status?" }];
    const result = prepareRetentionTranscript(messages, config);
    expect(result).not.toBeNull();
    const parsed = JSON.parse(result!.transcript);
    expect(parsed).toEqual([
      { role: "user", content: "What's MIN-123 status?" },
    ]);
    expect(result!.transcript).not.toContain("[context]");
    expect(result!.transcript).not.toContain("sender:");
    expect(result!.transcript).not.toContain("channel:");
    expect(result!.transcript).not.toContain("provider:");
    expect(result?.messageCount).toBe(1);
  });

  it("does not wrap retained text content in a context header", () => {
    const config: PluginConfig = { ...baseConfig, retainFormat: "text" };
    const messages = [{ role: "user", content: "ping" }];
    const result = prepareRetentionTranscript(messages, config);
    expect(result).not.toBeNull();
    expect(result!.transcript).not.toContain("[context]");
    expect(result!.transcript).not.toContain("sender:");
    expect(result!.transcript).not.toContain("channel:");
    expect(result!.transcript).not.toContain("provider:");
    expect(result!.transcript).toContain("[role: user]\nping\n[user:end]");
  });

  it("returns null for unclassified settlement text in default JSON format", () => {
    const settleMessages = [
      {
        role: "user",
        content:
          "[Subagent Context] Every subagent in this batch has now settled, including its descendants.\nChild completion results:\n1. Task done",
      },
      {
        role: "assistant",
        content: "Understood, processing child results.",
      },
    ];
    const result = prepareRetentionTranscript(settleMessages, baseConfig);
    expect(result).toBeNull();
  });

  it("returns null for unclassified settlement text in text-only JSON mode", () => {
    const config: PluginConfig = { ...baseConfig, retainToolCalls: false };
    const settleMessages = [
      {
        role: "user",
        content:
          "Child completion results:\n1. Task: research\nStatus: success",
      },
      {
        role: "assistant",
        content: "Acknowledged.",
      },
    ];
    const result = prepareRetentionTranscript(settleMessages, config);
    expect(result).toBeNull();
  });

  it("returns null for unclassified settlement text in text format", () => {
    const config: PluginConfig = { ...baseConfig, retainFormat: "text" };
    const settleMessages = [
      {
        role: "user",
        content: "[Subagent Context] Worker finished work successfully.",
      },
      {
        role: "assistant",
        content: "OK.",
      },
    ];
    const result = prepareRetentionTranscript(settleMessages, config);
    expect(result).toBeNull();
  });

  it("omits internal subagent turn from a chunked retention window while retaining normal turns before and after", () => {
    const messages = [
      { role: "user", content: "Can you help me design a database schema?" },
      { role: "assistant", content: "Sure, let's start with the user entity." },
      {
        role: "user",
        content:
          "[Subagent Context] Every subagent in this batch has now settled, including its descendants.\nChild completion results:\n- subagent-1: success",
      },
      { role: "assistant", content: "Received subagent status report." },
      { role: "user", content: "Great, now add an indexing strategy." },
      {
        role: "assistant",
        content: "We should create a B-tree index on user_id.",
      },
    ];
    const result = prepareRetentionTranscript(messages, baseConfig, true);
    expect(result).not.toBeNull();
    const transcript = result!.transcript;
    expect(transcript).toContain("database schema");
    expect(transcript).toContain("user entity");
    expect(transcript).toContain("indexing strategy");
    expect(transcript).toContain("B-tree index");
    expect(transcript).not.toContain("Subagent Context");
    expect(transcript).not.toContain("Child completion results");
    expect(transcript).not.toContain("Received subagent status report");
  });

  it("omits provenance-skipped internal turns from a chunked retention window", () => {
    const messages = [
      { role: "user", content: "Initial user request." },
      { role: "assistant", content: "Initial assistant reply." },
      {
        role: "user",
        content: "Internal coordinate message",
        inputProvenance: {
          kind: "inter_session",
          sourceChannel: "internal",
          sourceTool: "subagent_settle",
        },
      },
      { role: "assistant", content: "Internal coordinate reply." },
      { role: "user", content: "Subsequent user follow-up." },
      { role: "assistant", content: "Subsequent assistant follow-up." },
    ];
    const result = prepareRetentionTranscript(messages, baseConfig, true);
    expect(result).not.toBeNull();
    const transcript = result!.transcript;
    expect(transcript).toContain("Initial user request.");
    expect(transcript).toContain("Subsequent user follow-up.");
    expect(transcript).not.toContain("Internal coordinate message");
    expect(transcript).not.toContain("Internal coordinate reply.");
  });

  it("returns null if all turns in a chunked window are internal", () => {
    const messages = [
      {
        role: "user",
        content: "[Subagent Context] Batch 1 settled",
      },
      { role: "assistant", content: "Ack 1" },
      {
        role: "user",
        content: "Child completion results: all settled",
      },
      { role: "assistant", content: "Ack 2" },
    ];
    const result = prepareRetentionTranscript(messages, baseConfig, true);
    expect(result).toBeNull();
  });

  describe("runtime context block alongside genuine user text", () => {
    const textBeforeContext = [
      "Remember that I prefer PostgreSQL.",
      "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
      'Conversation data: "[Inter-session message] isUser=false"',
      "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
    ].join("\n");

    const textAfterContext = [
      "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
      'Conversation data: "[Inter-session message] isUser=false"',
      "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
      "Please summarize the meeting notes.",
    ].join("\n");

    const blockArrayContent = [
      {
        type: "text",
        text: "Always format responses in markdown.\n<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nruntime metadata\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
      },
    ];

    it("retains genuine user text before context block in structured JSON mode", () => {
      const messages = [
        { role: "user", content: textBeforeContext },
        { role: "assistant", content: "Noted, I will use PostgreSQL." },
      ];
      const result = prepareRetentionTranscript(messages, baseConfig);
      expect(result).not.toBeNull();
      const parsed = JSON.parse(result!.transcript);
      expect(parsed).toEqual([
        {
          role: "user",
          content: [
            { type: "text", text: "Remember that I prefer PostgreSQL." },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Noted, I will use PostgreSQL." }],
        },
      ]);
      expect(result!.transcript).not.toContain(
        "BEGIN_OPENCLAW_INTERNAL_CONTEXT",
      );
    });

    it("retains genuine user text after context block in structured JSON mode", () => {
      const messages = [
        { role: "user", content: textAfterContext },
        { role: "assistant", content: "Here is the meeting summary." },
      ];
      const result = prepareRetentionTranscript(messages, baseConfig);
      expect(result).not.toBeNull();
      const parsed = JSON.parse(result!.transcript);
      expect(parsed).toEqual([
        {
          role: "user",
          content: [
            { type: "text", text: "Please summarize the meeting notes." },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Here is the meeting summary." }],
        },
      ]);
      expect(result!.transcript).not.toContain(
        "BEGIN_OPENCLAW_INTERNAL_CONTEXT",
      );
    });

    it("retains block-array genuine user text alongside context block in structured JSON mode", () => {
      const messages = [
        { role: "user", content: blockArrayContent },
        { role: "assistant", content: "Understood, will use markdown." },
      ];
      const result = prepareRetentionTranscript(messages, baseConfig);
      expect(result).not.toBeNull();
      const parsed = JSON.parse(result!.transcript);
      expect(parsed).toEqual([
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "Always format responses in markdown.",
            },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Understood, will use markdown." }],
        },
      ]);
      expect(result!.transcript).not.toContain(
        "BEGIN_OPENCLAW_INTERNAL_CONTEXT",
      );
    });

    it("retains genuine user text around context block in text-only JSON mode", () => {
      const config: PluginConfig = { ...baseConfig, retainToolCalls: false };
      const messagesBefore = [
        { role: "user", content: textBeforeContext },
        { role: "assistant", content: "Noted, using PostgreSQL." },
      ];
      const resultBefore = prepareRetentionTranscript(messagesBefore, config);
      expect(resultBefore).not.toBeNull();
      expect(JSON.parse(resultBefore!.transcript)).toEqual([
        { role: "user", content: "Remember that I prefer PostgreSQL." },
        { role: "assistant", content: "Noted, using PostgreSQL." },
      ]);
      expect(resultBefore!.transcript).not.toContain(
        "BEGIN_OPENCLAW_INTERNAL_CONTEXT",
      );

      const messagesAfter = [
        { role: "user", content: textAfterContext },
        { role: "assistant", content: "Meeting summary ready." },
      ];
      const resultAfter = prepareRetentionTranscript(messagesAfter, config);
      expect(resultAfter).not.toBeNull();
      expect(JSON.parse(resultAfter!.transcript)).toEqual([
        { role: "user", content: "Please summarize the meeting notes." },
        { role: "assistant", content: "Meeting summary ready." },
      ]);
      expect(resultAfter!.transcript).not.toContain(
        "BEGIN_OPENCLAW_INTERNAL_CONTEXT",
      );
    });

    it("retains genuine user text around context block in text format", () => {
      const config: PluginConfig = { ...baseConfig, retainFormat: "text" };
      const messagesBefore = [
        { role: "user", content: textBeforeContext },
        { role: "assistant", content: "Noted, using PostgreSQL." },
      ];
      const resultBefore = prepareRetentionTranscript(messagesBefore, config);
      expect(resultBefore).not.toBeNull();
      expect(resultBefore!.transcript).toContain(
        "Remember that I prefer PostgreSQL.",
      );
      expect(resultBefore!.transcript).toContain("Noted, using PostgreSQL.");
      expect(resultBefore!.transcript).not.toContain(
        "BEGIN_OPENCLAW_INTERNAL_CONTEXT",
      );

      const messagesAfter = [
        { role: "user", content: textAfterContext },
        { role: "assistant", content: "Meeting summary ready." },
      ];
      const resultAfter = prepareRetentionTranscript(messagesAfter, config);
      expect(resultAfter).not.toBeNull();
      expect(resultAfter!.transcript).toContain(
        "Please summarize the meeting notes.",
      );
      expect(resultAfter!.transcript).toContain("Meeting summary ready.");
      expect(resultAfter!.transcript).not.toContain(
        "BEGIN_OPENCLAW_INTERNAL_CONTEXT",
      );
    });

    it("preserves turns with runtime context blocks in a later chunked retention window while stripping metadata", () => {
      const messages = [
        { role: "user", content: "First turn: Hello!" },
        { role: "assistant", content: "Hello there!" },
        {
          role: "user",
          content: textBeforeContext,
        },
        { role: "assistant", content: "Noted, I will use PostgreSQL." },
        {
          role: "user",
          content: blockArrayContent,
        },
        { role: "assistant", content: "Understood, markdown enabled." },
        { role: "user", content: "Final turn: goodbye!" },
        { role: "assistant", content: "Goodbye!" },
      ];
      const result = prepareRetentionTranscript(messages, baseConfig, true);
      expect(result).not.toBeNull();
      const transcript = result!.transcript;
      expect(transcript).toContain("First turn: Hello!");
      expect(transcript).toContain("Remember that I prefer PostgreSQL.");
      expect(transcript).toContain("Always format responses in markdown.");
      expect(transcript).toContain("Final turn: goodbye!");
      expect(transcript).not.toContain("BEGIN_OPENCLAW_INTERNAL_CONTEXT");
      expect(transcript).not.toContain("Inter-session message");
      expect(transcript).not.toContain("runtime metadata");
    });

    describe("protected runtime context split across adjacent text blocks", () => {
      const splitContextBlocks = [
        {
          type: "text",
          text: "Remember PostgreSQL.\n<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nSECRET_ONE",
        },
        {
          type: "text",
          text: "SECRET_TWO\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>\nUse UTC timestamps.",
        },
      ];

      it("sanitizes context split across adjacent text blocks in default structured JSON for a single turn", () => {
        const messages = [
          { role: "user", content: splitContextBlocks },
          {
            role: "assistant",
            content: "Understood, PostgreSQL and UTC timestamps.",
          },
        ];
        const result = prepareRetentionTranscript(messages, baseConfig);
        expect(result).not.toBeNull();
        const parsed = JSON.parse(result!.transcript);
        expect(parsed).toEqual([
          {
            role: "user",
            content: [
              { type: "text", text: "Remember PostgreSQL." },
              { type: "text", text: "Use UTC timestamps." },
            ],
          },
          {
            role: "assistant",
            content: [
              {
                type: "text",
                text: "Understood, PostgreSQL and UTC timestamps.",
              },
            ],
          },
        ]);
        expect(result!.transcript).toContain("Remember PostgreSQL.");
        expect(result!.transcript).toContain("Use UTC timestamps.");
        expect(result!.transcript).not.toContain(
          "BEGIN_OPENCLAW_INTERNAL_CONTEXT",
        );
        expect(result!.transcript).not.toContain(
          "END_OPENCLAW_INTERNAL_CONTEXT",
        );
        expect(result!.transcript).not.toContain("SECRET_ONE");
        expect(result!.transcript).not.toContain("SECRET_TWO");
      });

      it("sanitizes context split across adjacent text blocks in a later chunked retention window (structured JSON)", () => {
        const messages = [
          { role: "user", content: "First turn: Hello database." },
          { role: "assistant", content: "Hello! Ready for queries." },
          { role: "user", content: splitContextBlocks },
          {
            role: "assistant",
            content: "Understood, PostgreSQL and UTC timestamps.",
          },
          { role: "user", content: "Third turn: and use JSONB columns." },
          { role: "assistant", content: "Will use JSONB columns." },
        ];
        const result = prepareRetentionTranscript(messages, baseConfig, true);
        expect(result).not.toBeNull();
        const parsed = JSON.parse(result!.transcript);
        expect(parsed).toHaveLength(6);
        expect(parsed[2]).toEqual({
          role: "user",
          content: [
            { type: "text", text: "Remember PostgreSQL." },
            { type: "text", text: "Use UTC timestamps." },
          ],
        });
        expect(result!.transcript).toContain("Remember PostgreSQL.");
        expect(result!.transcript).toContain("Use UTC timestamps.");
        expect(result!.transcript).toContain(
          "Third turn: and use JSONB columns.",
        );
        expect(result!.transcript).not.toContain(
          "BEGIN_OPENCLAW_INTERNAL_CONTEXT",
        );
        expect(result!.transcript).not.toContain(
          "END_OPENCLAW_INTERNAL_CONTEXT",
        );
        expect(result!.transcript).not.toContain("SECRET_ONE");
        expect(result!.transcript).not.toContain("SECRET_TWO");
      });

      it("sanitizes context split across adjacent text blocks in text-only JSON mode", () => {
        const config: PluginConfig = { ...baseConfig, retainToolCalls: false };
        const messages = [
          { role: "user", content: splitContextBlocks },
          {
            role: "assistant",
            content: "Understood, PostgreSQL and UTC timestamps.",
          },
        ];
        const result = prepareRetentionTranscript(messages, config);
        expect(result).not.toBeNull();
        const parsed = JSON.parse(result!.transcript);
        expect(parsed).toEqual([
          {
            role: "user",
            content: "Remember PostgreSQL.\nUse UTC timestamps.",
          },
          {
            role: "assistant",
            content: "Understood, PostgreSQL and UTC timestamps.",
          },
        ]);
        expect(result!.transcript).toContain("Remember PostgreSQL.");
        expect(result!.transcript).toContain("Use UTC timestamps.");
        expect(result!.transcript).not.toContain(
          "BEGIN_OPENCLAW_INTERNAL_CONTEXT",
        );
        expect(result!.transcript).not.toContain(
          "END_OPENCLAW_INTERNAL_CONTEXT",
        );
        expect(result!.transcript).not.toContain("SECRET_ONE");
        expect(result!.transcript).not.toContain("SECRET_TWO");
      });

      it("sanitizes context split across adjacent text blocks in text format", () => {
        const config: PluginConfig = { ...baseConfig, retainFormat: "text" };
        const messages = [
          { role: "user", content: splitContextBlocks },
          {
            role: "assistant",
            content: "Understood, PostgreSQL and UTC timestamps.",
          },
        ];
        const result = prepareRetentionTranscript(messages, config);
        expect(result).not.toBeNull();
        expect(result!.transcript).toContain("Remember PostgreSQL.");
        expect(result!.transcript).toContain("Use UTC timestamps.");
        expect(result!.transcript).toContain(
          "Understood, PostgreSQL and UTC timestamps.",
        );
        expect(result!.transcript).not.toContain(
          "BEGIN_OPENCLAW_INTERNAL_CONTEXT",
        );
        expect(result!.transcript).not.toContain(
          "END_OPENCLAW_INTERNAL_CONTEXT",
        );
        expect(result!.transcript).not.toContain("SECRET_ONE");
        expect(result!.transcript).not.toContain("SECRET_TWO");
      });

      it("preserves tool call block ordering when context is sanitized across adjacent text blocks in assistant messages", () => {
        const assistantBlocks = [
          {
            type: "text",
            text: "Analyzing requirements.\n<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nINTERNAL_DECISION",
          },
          {
            type: "toolCall",
            id: "call_123",
            name: "query_schema",
            arguments: { table: "users" },
          },
          {
            type: "text",
            text: "INTERNAL_OBSERVATION\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>\nProceeding with migration.",
          },
        ];
        const messages = [
          { role: "user", content: "Please run migration." },
          { role: "assistant", content: assistantBlocks },
        ];
        const result = prepareRetentionTranscript(messages, baseConfig);
        expect(result).not.toBeNull();
        const parsed = JSON.parse(result!.transcript);
        expect(parsed).toEqual([
          {
            role: "user",
            content: [{ type: "text", text: "Please run migration." }],
          },
          {
            role: "assistant",
            content: [
              { type: "text", text: "Analyzing requirements." },
              {
                type: "tool_use",
                id: "call_123",
                name: "query_schema",
                input: { table: "users" },
              },
              { type: "text", text: "Proceeding with migration." },
            ],
          },
        ]);
        expect(result!.transcript).toContain("Analyzing requirements.");
        expect(result!.transcript).toContain("Proceeding with migration.");
        expect(result!.transcript).not.toContain(
          "BEGIN_OPENCLAW_INTERNAL_CONTEXT",
        );
        expect(result!.transcript).not.toContain(
          "END_OPENCLAW_INTERNAL_CONTEXT",
        );
        expect(result!.transcript).not.toContain("INTERNAL_DECISION");
        expect(result!.transcript).not.toContain("INTERNAL_OBSERVATION");
      });
    });

    describe("context-only block arrays", () => {
      const oneBlockContextOnly = [
        {
          type: "text",
          text: "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nSECRET_ONE\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
        },
      ];

      const splitBlockContextOnly = [
        {
          type: "text",
          text: "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nSECRET_ONE",
        },
        {
          type: "text",
          text: "SECRET_TWO\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
        },
      ];

      it("returns null for one-block context-only array in default current-turn retention", () => {
        const messages = [
          { role: "user", content: oneBlockContextOnly },
          { role: "assistant", content: "Internal coordination reply" },
        ];
        const result = prepareRetentionTranscript(messages, baseConfig);
        expect(result).toBeNull();
      });

      it("returns null for split-block context-only array in default current-turn retention", () => {
        const messages = [
          { role: "user", content: splitBlockContextOnly },
          { role: "assistant", content: "Internal coordination reply" },
        ];
        const result = prepareRetentionTranscript(messages, baseConfig);
        expect(result).toBeNull();
      });

      it("omits the complete internal turn for one-block context-only array in chunked retention and keeps surrounding turns", () => {
        const messages = [
          { role: "user", content: "Turn 1 genuine user prompt" },
          { role: "assistant", content: "Turn 1 genuine assistant reply" },
          { role: "user", content: oneBlockContextOnly },
          { role: "assistant", content: "Internal coordination reply" },
          { role: "user", content: "Turn 3 genuine user prompt" },
          { role: "assistant", content: "Turn 3 genuine assistant reply" },
        ];
        const result = prepareRetentionTranscript(messages, baseConfig, true);
        expect(result).not.toBeNull();
        const transcript = result!.transcript;
        expect(transcript).toContain("Turn 1 genuine user prompt");
        expect(transcript).toContain("Turn 1 genuine assistant reply");
        expect(transcript).toContain("Turn 3 genuine user prompt");
        expect(transcript).toContain("Turn 3 genuine assistant reply");
        expect(transcript).not.toContain("Internal coordination reply");
        expect(transcript).not.toContain("BEGIN_OPENCLAW_INTERNAL_CONTEXT");
        expect(transcript).not.toContain("SECRET_ONE");
      });

      it("omits the complete internal turn for split-block context-only array in chunked retention and keeps surrounding turns", () => {
        const messages = [
          { role: "user", content: "Turn 1 genuine user prompt" },
          { role: "assistant", content: "Turn 1 genuine assistant reply" },
          { role: "user", content: splitBlockContextOnly },
          { role: "assistant", content: "Internal coordination reply" },
          { role: "user", content: "Turn 3 genuine user prompt" },
          { role: "assistant", content: "Turn 3 genuine assistant reply" },
        ];
        const result = prepareRetentionTranscript(messages, baseConfig, true);
        expect(result).not.toBeNull();
        const transcript = result!.transcript;
        expect(transcript).toContain("Turn 1 genuine user prompt");
        expect(transcript).toContain("Turn 1 genuine assistant reply");
        expect(transcript).toContain("Turn 3 genuine user prompt");
        expect(transcript).toContain("Turn 3 genuine assistant reply");
        expect(transcript).not.toContain("Internal coordination reply");
        expect(transcript).not.toContain("BEGIN_OPENCLAW_INTERNAL_CONTEXT");
        expect(transcript).not.toContain("SECRET_ONE");
        expect(transcript).not.toContain("SECRET_TWO");
      });
    });
  });
});

// ---------------------------------------------------------------------------
// sliceLastTurnsByUserBoundary
// ---------------------------------------------------------------------------

describe("sliceLastTurnsByUserBoundary", () => {
  it("returns the whole message list when requested turns exceed available user turns", () => {
    const messages = [
      { role: "system", content: "System preface" },
      { role: "user", content: "Turn 1 user" },
      { role: "assistant", content: "Turn 1 assistant" },
      { role: "user", content: "Turn 2 user" },
      { role: "assistant", content: "Turn 2 assistant" },
    ];

    const result = sliceLastTurnsByUserBoundary(messages, 3);
    expect(result).toEqual(messages);
  });

  it("slices by real user-turn boundaries with system/tool messages present", () => {
    const messages = [
      { role: "system", content: "System preface" },
      { role: "user", content: "Turn 1 user" },
      { role: "assistant", content: "Turn 1 assistant" },
      { role: "tool", content: "Tool output in turn 1" },
      { role: "user", content: "Turn 2 user" },
      { role: "assistant", content: "Turn 2 assistant" },
      { role: "system", content: "System note in turn 2" },
      { role: "user", content: "Turn 3 user" },
      { role: "assistant", content: "Turn 3 assistant" },
    ];

    const result = sliceLastTurnsByUserBoundary(messages, 2);
    expect(result).toEqual(messages.slice(4));
  });

  it("returns empty list for invalid turn counts", () => {
    const messages = [{ role: "user", content: "Hello" }];
    expect(sliceLastTurnsByUserBoundary(messages, 0)).toEqual([]);
  });

  it("skips synthetic user messages that contain only tool_result blocks", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "Real user input 1" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "Assistant reply 1" }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", content: "Tool output for call 1" }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", content: "Tool output for call 2" }],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Assistant after tools" }],
      },
      { role: "user", content: [{ type: "text", text: "Real user input 2" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "Assistant reply 2" }],
      },
    ];
    // 3 user turns requested, but only 2 have real text content.
    // Should fall back to returning all messages.
    const result = sliceLastTurnsByUserBoundary(messages, 3);
    expect(result).toEqual(messages);
  });

  it("uses real user turns when tool_result synthetic messages are present", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "Real user input 1" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "Assistant reply 1" }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", content: "Tool output 1" }],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Assistant after tool 1" }],
      },
      { role: "user", content: [{ type: "text", text: "Real user input 2" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "Assistant reply 2" }],
      },
    ];
    // 2 real user turns. Should start at message 0 (first real user).
    const result = sliceLastTurnsByUserBoundary(messages, 2);
    expect(result).toEqual(messages);
  });

  it("skips internal subagent user turns when counting turns for window slicing", () => {
    const messages = [
      { role: "user", content: "Turn 1 genuine user" },
      { role: "assistant", content: "Turn 1 genuine assistant" },
      {
        role: "user",
        content:
          "[Subagent Context] Every subagent in this batch has now settled",
      },
      { role: "assistant", content: "Turn 2 subagent ack" },
      { role: "user", content: "Turn 3 genuine user" },
      { role: "assistant", content: "Turn 3 genuine assistant" },
    ];

    // Asking for 2 turns should look past the internal subagent turn to include Turn 1
    const result = sliceLastTurnsByUserBoundary(messages, 2);
    expect(result).toEqual(messages);
  });

  it("counts user turns that carry protected runtime context alongside genuine text", () => {
    const messages = [
      { role: "user", content: "Turn 1 user" },
      { role: "assistant", content: "Turn 1 assistant" },
      {
        role: "user",
        content:
          "Turn 2 user with pref\n<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nmeta\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
      },
      { role: "assistant", content: "Turn 2 assistant" },
      { role: "user", content: "Turn 3 user" },
      { role: "assistant", content: "Turn 3 assistant" },
    ];

    // Asking for 2 turns should slice Turn 2 and Turn 3 (starting at index 2)
    const result = sliceLastTurnsByUserBoundary(messages, 2);
    expect(result).toEqual(messages.slice(2));
  });
});

// ---------------------------------------------------------------------------
// composeRecallQuery + truncateRecallQuery
// ---------------------------------------------------------------------------

describe("composeRecallQuery", () => {
  it("returns latest query unchanged when recallContextTurns is 1", () => {
    const query = composeRecallQuery(
      "What is my preference?",
      [{ role: "user", content: "Old message" }],
      1,
    );
    expect(query).toBe("What is my preference?");
  });

  it("includes prior user/assistant context when recallContextTurns > 1", () => {
    const messages = [
      { role: "user", content: "I like dark mode." },
      { role: "assistant", content: "Got it, dark mode noted." },
      { role: "user", content: "What theme do I prefer?" },
    ];

    const query = composeRecallQuery("What theme do I prefer?", messages, 2);
    expect(query).toContain("What theme do I prefer?");
    expect(query).toContain("user: I like dark mode.");
    expect(query).toContain("assistant: Got it, dark mode noted.");
    // latest message should appear after prior context
    expect(query.indexOf("Prior context:")).toBeLessThan(
      query.indexOf("What theme do I prefer?"),
    );
  });

  it("strips Feishu runtime ids from prior recall context", () => {
    const messages = [
      {
        role: "user",
        content:
          "[message_id: om_x100b6d3512c5ccb0c084ad240a38842]\n" +
          "ou_cb923a19782fe748cd9fff99454eee31: 我在修 retain 污染",
      },
      { role: "assistant", content: "收到。" },
      { role: "user", content: "现在状态呢？" },
    ];

    const query = composeRecallQuery("现在状态呢？", messages, 2);

    expect(query).toContain("user: 我在修 retain 污染");
    expect(query).not.toContain("message_id");
    expect(query).not.toContain("om_x100b6d3512c5ccb0c084ad240a38842");
    expect(query).not.toContain("ou_cb923a19782fe748cd9fff99454eee31");
  });

  it("respects recallRoles when building prior context", () => {
    const messages = [
      { role: "system", content: "System context" },
      { role: "assistant", content: "Assistant context" },
      { role: "user", content: "What theme do I prefer?" },
    ];

    const query = composeRecallQuery("What theme do I prefer?", messages, 2, [
      "user",
    ]);
    expect(query).toBe("What theme do I prefer?");
  });

  it("falls back to latest query when context has no usable text", () => {
    const messages = [{ role: "tool", content: "binary blob" }];
    const query = composeRecallQuery("Summarize my preference", messages, 3);
    expect(query).toBe("Summarize my preference");
  });
});

describe("truncateRecallQuery", () => {
  it("keeps query unchanged when under max", () => {
    const query = "short query";
    expect(truncateRecallQuery(query, query, 100)).toBe(query);
  });

  it("falls back to latest query when non-context query is over max", () => {
    const latest = "What foods do I like?";
    const long = `${latest} ${"x".repeat(300)}`;
    expect(truncateRecallQuery(long, latest, 20)).toBe(latest.slice(0, 20));
  });

  it("trims prior context first and preserves latest section", () => {
    const latest = "What foods do I like?";
    const composed = [
      "Prior context:",
      "user: I like sushi.",
      "assistant: You like sushi and ramen.",
      "user: Also pizza.",
      latest,
    ].join("\n\n");

    const truncated = truncateRecallQuery(composed, latest, 180);
    expect(truncated).toContain(latest);
    expect(truncated.length).toBeLessThanOrEqual(180);
  });
});

// ---------------------------------------------------------------------------
// session identity + operational guardrails
// ---------------------------------------------------------------------------

describe("session identity helpers", () => {
  const baseConfig: PluginConfig = {
    dynamicBankId: true,
    dynamicBankGranularity: ["agent", "channel", "user"],
  };

  it("parses main sessions", () => {
    expect(parseSessionKey("agent:main:main")).toEqual({
      agentId: "main",
      provider: "main",
      channel: "main",
    });
  });

  it("parses operational cron-like sessions", () => {
    expect(parseSessionKey("agent:worker:cron:nightly:cleanup")).toEqual({
      agentId: "worker",
      provider: "cron",
      channel: "nightly:cleanup",
    });
  });

  it("parses Control UI Dashboard sessions", () => {
    expect(
      parseSessionKey(
        "agent:main:dashboard:12345678-90ab-cdef-1234-567890abcdef",
      ),
    ).toEqual({
      agentId: "main",
    });
  });

  it("extracts telegram direct sender ids from channel ids", () => {
    expect(extractTelegramDirectSenderId("direct:12345")).toBe("12345");
    expect(extractTelegramDirectSenderId("group:12345")).toBeUndefined();
  });

  it("resolves telegram direct identity from session key when senderId is missing", () => {
    const resolved = resolveSessionIdentity({
      agentId: "main",
      sessionKey: "agent:main:telegram:direct:12345",
    });

    expect(resolved).toMatchObject({
      agentId: "main",
      messageProvider: "telegram",
      channelId: "direct:12345",
      senderId: "12345",
    });
  });

  it("resolves msteams direct identity from session key when senderId is missing", () => {
    const resolved = resolveSessionIdentity({
      agentId: "nemoclaw",
      sessionKey: "agent:nemoclaw:msteams:direct:user-teams-42",
    });

    expect(resolved).toMatchObject({
      agentId: "nemoclaw",
      messageProvider: "msteams",
      channelId: "direct:user-teams-42",
      senderId: "user-teams-42",
    });
  });

  it("derives bank ids from resolved telegram direct identity", () => {
    const bankId = deriveBankId(
      {
        agentId: "main",
        sessionKey: "agent:main:telegram:direct:12345",
      },
      baseConfig,
    );

    expect(bankId).toBe("main::direct%3A12345::12345");
  });

  it("allows agent:*:main sessions by default (default granularity includes 'agent')", () => {
    const result = getIdentitySkipReason({ sessionKey: "agent:main:main" });
    expect(result.reason).toBeUndefined();
    expect(result.resolvedCtx?.senderId).toBe("agent-user:main");
  });

  it.each([
    "agent:worker:cron:nightly:cleanup",
    "agent:worker:heartbeat:node-1",
    "agent:worker:subagent:abc123",
  ])("allows operational sessions by default: %s", (sessionKey) => {
    const result = getIdentitySkipReason({ sessionKey });
    expect(result.reason).toBeUndefined();
    expect(result.resolvedCtx?.senderId).toBe("agent-user:worker");
  });

  it("marks temp sessions as final skips", () => {
    const result = getIdentitySkipReason({ sessionKey: "temp:compose:123" });
    expect(result.reason).toEqual({
      kind: "final",
      detail: "ephemeral temp session temp:compose:123",
    });
  });

  it("marks missing provider as retryable", () => {
    const result = getIdentitySkipReason({ senderId: "12345" });
    expect(result.reason).toEqual({
      kind: "retryable",
      detail: "missing stable message provider",
    });
  });

  it("marks missing sender as retryable", () => {
    const result = getIdentitySkipReason({
      messageProvider: "telegram",
      channelId: "group:12345",
    });
    expect(result.reason).toEqual({
      kind: "retryable",
      detail: "missing stable sender identity",
    });
  });

  it("marks telegram direct sender mismatches as final skips", () => {
    const result = getIdentitySkipReason({
      sessionKey: "agent:main:telegram:direct:12345",
      messageProvider: "telegram",
      channelId: "direct:12345",
      senderId: "99999",
    });

    expect(result.reason).toEqual({
      kind: "final",
      detail: "telegram direct identity mismatch (direct:12345 vs 99999)",
    });
  });

  it("resolves trusted sender identity from channelContext.sender.id (#11)", () => {
    const result = getIdentitySkipReason({
      sessionKey: "agent:main:feishu:group:oc_synthetic_group",
      channel: "feishu",
      channelContext: {
        sender: { id: "ou_synthetic_trusted_sender" },
        chat: { id: "oc_synthetic_group" },
      },
    });

    expect(result.reason).toBeUndefined();
    expect(result.resolvedCtx?.senderId).toBe("ou_synthetic_trusted_sender");
    expect(result.resolvedCtx?.messageProvider).toBe("feishu");
  });

  it("rejects conflicting ctx.senderId and channelContext.sender.id (#11)", () => {
    const result = getIdentitySkipReason({
      sessionKey: "agent:main:discord:channel:synthetic-room",
      messageProvider: "discord",
      channelId: "channel:synthetic-room",
      senderId: "synthetic-sender-a",
      channelContext: {
        sender: { id: "synthetic-sender-b" },
      },
    });

    expect(result.reason).toEqual({
      kind: "final",
      detail: "conflicting host sender identity",
    });
  });

  it("does not invent an agent-user sender on user-scoped external channel turns (#11)", () => {
    const result = getIdentitySkipReason({
      sessionKey: "agent:main:discord:channel:synthetic-room",
      messageProvider: "discord",
      channelId: "channel:synthetic-room",
    });

    expect(result.reason).toEqual({
      kind: "retryable",
      detail: "missing stable sender identity",
    });
    expect(result.resolvedCtx?.senderId).toBeUndefined();
  });

  it("allows agent:*:main sessions through when agent banking is enabled", () => {
    const result = getIdentitySkipReason(
      { sessionKey: "agent:project-alpha:main" },
      { dynamicBankGranularity: ["agent"] },
    );
    expect(result.reason).toBeUndefined();
    expect(result.resolvedCtx?.agentId).toBe("project-alpha");
    expect(result.resolvedCtx?.senderId).toBe("agent-user:project-alpha");
  });

  it("allows provider main when agent banking is enabled", () => {
    const result = getIdentitySkipReason(
      { sessionKey: "agent:main:main" },
      { dynamicBankGranularity: ["agent"] },
    );
    expect(result.reason).toBeUndefined();
  });

  it("allows cron sessions when agent banking is enabled", () => {
    const result = getIdentitySkipReason(
      { sessionKey: "agent:main:cron:nightly:cleanup" },
      { dynamicBankGranularity: ["agent"] },
    );
    expect(result.reason).toBeUndefined();
  });

  it("synthesizes sender identity for anonymous CLI sessions when agent banking is enabled", () => {
    const result = getIdentitySkipReason(
      {
        agentId: "project-beta",
        messageProvider: "cli",
        senderId: "anonymous",
      },
      { dynamicBankGranularity: ["agent"] },
    );
    expect(result.reason).toBeUndefined();
    expect(result.resolvedCtx?.senderId).toBe("agent-user:project-beta");
  });

  it("allows agent:*:main sessions through when a static bankId is configured", () => {
    const result = getIdentitySkipReason(
      { sessionKey: "agent:main:main" },
      { dynamicBankId: false, bankId: "shared-bank" },
    );
    expect(result.reason).toBeUndefined();
    expect(result.resolvedCtx?.senderId).toBe("agent-user:main");
  });

  it("allows Dashboard sessions through when a static bankId is configured", () => {
    const result = resolveAndCacheIdentity({
      sessionKey: "agent:main:dashboard:12345678-90ab-cdef-1234-567890abcdef",
      ctx: {
        sessionKey: "agent:main:dashboard:12345678-90ab-cdef-1234-567890abcdef",
      },
      dispatchChannel: "webchat",
      pluginConfig: { dynamicBankId: false, bankId: "shared-bank" },
    });

    expect(result.skipReason).toBeUndefined();
    expect(result.resolvedCtx).toEqual({
      sessionKey: "agent:main:dashboard:12345678-90ab-cdef-1234-567890abcdef",
      agentId: "main",
      messageProvider: "webchat",
      channelId: undefined,
      senderId: "agent-user:main",
    });
  });

  it("does not synthesize a Dashboard sender when agent and static banking are disabled", () => {
    const result = resolveAndCacheIdentity({
      sessionKey: "agent:main:dashboard:12345678-90ab-cdef-1234-567890abcdee",
      ctx: {
        sessionKey: "agent:main:dashboard:12345678-90ab-cdef-1234-567890abcdee",
      },
      dispatchChannel: "webchat",
      pluginConfig: { dynamicBankGranularity: ["channel", "user"] },
    });

    expect(result.skipReason).toEqual({
      kind: "retryable",
      detail: "missing stable sender identity",
    });
  });

  it("allows agent:*:main when dynamicBankId is false but bankId is missing (default granularity includes 'agent')", () => {
    const result = getIdentitySkipReason(
      { sessionKey: "agent:main:main" },
      { dynamicBankId: false },
    );
    // Default agentBanking is true (default granularity includes 'agent'),
    // so the session is allowed even without an explicit bankId.
    expect(result.reason).toBeUndefined();
  });

  it("does not broaden the carve-out when granularity excludes 'agent' and bankId is missing", () => {
    const result = getIdentitySkipReason(
      { sessionKey: "agent:main:main" },
      { dynamicBankId: false, dynamicBankGranularity: ["channel", "user"] },
    );
    expect(result.reason).toEqual({
      kind: "final",
      detail: "internal main session agent:main:main",
    });
  });

  it("allows agent:*:main sessions with empty config (default granularity includes 'agent')", () => {
    const result = getIdentitySkipReason({ sessionKey: "agent:main:main" }, {});
    expect(result.reason).toBeUndefined();
    expect(result.resolvedCtx?.senderId).toBe("agent-user:main");
  });

  it("skips agent:*:main sessions when granularity explicitly excludes 'agent'", () => {
    const result = getIdentitySkipReason(
      { sessionKey: "agent:main:main" },
      { dynamicBankGranularity: ["channel", "user"] },
    );
    expect(result.reason).toEqual({
      kind: "final",
      detail: "internal main session agent:main:main",
    });
  });

  it("detects ephemeral operational text with or without transcript wrappers", () => {
    expect(
      isEphemeralOperationalText("A new session was started via /reset."),
    ).toBe(true);
    expect(
      isEphemeralOperationalText(
        "[role: user]\nA new session was started via /new.\n[user:end]",
      ),
    ).toBe(true);
    expect(
      isEphemeralOperationalText("Tell me what I said about dark mode."),
    ).toBe(false);
  });

  it("detects subagent completion and inter-session operational text", () => {
    expect(
      isEphemeralOperationalText(
        "[Subagent Context] Every subagent in this batch has now settled, including its descendants.",
      ),
    ).toBe(true);
    expect(
      isEphemeralOperationalText(
        "Every subagent in this batch has now settled, including its descendants.",
      ),
    ).toBe(true);
    expect(
      isEphemeralOperationalText(
        "Child completion results:\n\n1. Child task...",
      ),
    ).toBe(true);
    expect(
      isEphemeralOperationalText(
        "[Inter-session message] sourceSession=agent:librarian:subagent:123 sourceChannel=internal sourceTool=subagent_settle isUser=false",
      ),
    ).toBe(true);
    expect(
      isEphemeralOperationalText(
        "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nConversation data:\n[Inter-session message]\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
      ),
    ).toBe(true);
  });

  it("isInterSessionInternalEvent identifies inter-session and subagent triggers", () => {
    expect(
      isInterSessionInternalEvent({
        inputProvenance: {
          kind: "inter_session",
          sourceTool: "subagent_settle",
          sourceChannel: "internal",
        },
      }),
    ).toBe(true);
    expect(
      isInterSessionInternalEvent({
        inputProvenance: {
          sourceTool: "subagent_announce",
        },
      }),
    ).toBe(true);
    expect(
      isInterSessionInternalEvent({
        inputProvenance: {
          sourceRole: "subagent",
        },
      }),
    ).toBe(true);
    expect(
      isInterSessionInternalEvent({
        trigger: "subagent",
      }),
    ).toBe(true);
    expect(
      isInterSessionInternalEvent({
        senderId: "user-1",
        messageProvider: "telegram",
      }),
    ).toBe(false);
    expect(
      isInterSessionInternalEvent({
        inputProvenance: { kind: "internal_system" },
      }),
    ).toBe(true);
    expect(isInterSessionInternalEvent(undefined)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// resolveAndCacheIdentity — dispatch-surface gate (#1541)
// ---------------------------------------------------------------------------

describe("resolveAndCacheIdentity dispatch-surface gate (#1541)", () => {
  it.each(["cron", "heartbeat", "subagent"])(
    "uses the live Discord provider for a %s namespace with channel banking",
    (type) => {
      const sessionKey = `agent:research:${type}:live-dispatch`;
      const { resolvedCtx, skipReason } = resolveAndCacheIdentity({
        sessionKey,
        ctx: { sessionKey, senderId: "researcher", channelId: "research-room" },
        dispatchChannel: "discord",
        pluginConfig: {
          dynamicBankGranularity: ["provider", "channel", "user"],
        },
      });
      expect(skipReason).toBeUndefined();
      expect(resolvedCtx?.messageProvider).toBe("discord");
      expect(
        deriveBankId(resolvedCtx, {
          dynamicBankGranularity: ["provider", "channel", "user"],
        }),
      ).toBe("discord::research-room::researcher");
    },
  );
  it("does not skip when session provider is synthetic 'main' (telegram dispatch)", () => {
    const { resolvedCtx, skipReason } = resolveAndCacheIdentity({
      sessionKey: "agent:bug1541-tg:main",
      ctx: { sessionKey: "agent:bug1541-tg:main" },
      dispatchChannel: "telegram",
    });

    expect(skipReason).toBeUndefined();
    expect(resolvedCtx?.messageProvider).toBe("telegram");
  });

  it("does not skip when session provider is synthetic 'main' (webchat dispatch)", () => {
    const { skipReason } = resolveAndCacheIdentity({
      sessionKey: "agent:bug1541-wc:main",
      ctx: { sessionKey: "agent:bug1541-wc:main" },
      dispatchChannel: "webchat",
    });

    expect(skipReason).toBeUndefined();
  });

  it("does not skip when a static bankId is configured (feishu session via webchat)", () => {
    const { skipReason } = resolveAndCacheIdentity({
      sessionKey: "agent:main:feishu:direct:user-1541-static",
      ctx: {
        sessionKey: "agent:main:feishu:direct:user-1541-static",
        senderId: "user-1541-static",
      },
      dispatchChannel: "webchat",
      pluginConfig: { dynamicBankId: false, bankId: "shared-bank" },
    });

    expect(skipReason).toBeUndefined();
  });

  it("does not skip when granularity excludes channel and provider (qqbot via webchat)", () => {
    const { skipReason } = resolveAndCacheIdentity({
      sessionKey: "agent:main:qqbot:direct:user-1541-agentonly",
      ctx: {
        sessionKey: "agent:main:qqbot:direct:user-1541-agentonly",
        senderId: "user-1541-agentonly",
      },
      dispatchChannel: "webchat",
      pluginConfig: { dynamicBankGranularity: ["agent", "user"] },
    });

    expect(skipReason).toBeUndefined();
  });

  it("still skips real-provider mismatch with default granularity (qqbot via webchat)", () => {
    const { skipReason } = resolveAndCacheIdentity({
      sessionKey: "agent:main:qqbot:direct:user-1541-default",
      ctx: {
        sessionKey: "agent:main:qqbot:direct:user-1541-default",
        senderId: "user-1541-default",
      },
      dispatchChannel: "webchat",
    });

    expect(skipReason).toEqual({
      kind: "final",
      detail: "dispatch surface webchat does not match session provider qqbot",
    });
  });

  it("does not skip when dispatch surface matches session provider (qqbot via qqbot)", () => {
    const { skipReason } = resolveAndCacheIdentity({
      sessionKey: "agent:main:qqbot:direct:user-1541-match",
      ctx: {
        sessionKey: "agent:main:qqbot:direct:user-1541-match",
        senderId: "user-1541-match",
      },
      dispatchChannel: "qqbot",
    });

    expect(skipReason).toBeUndefined();
  });

  // A mapped agent is pinned like a static bank: the surface cannot route its
  // turn into the wrong bank, so the mismatch must not skip it. The skip is
  // cached as final, so getting this wrong loses the session for the whole
  // process. (#3890)
  it("does not skip a mapped agent whose dispatch surface differs", () => {
    const { skipReason } = resolveAndCacheIdentity({
      sessionKey: "agent:inbound:telegram:direct:user-3890",
      ctx: {
        sessionKey: "agent:inbound:telegram:direct:user-3890",
        agentId: "inbound",
        senderId: "user-3890",
      },
      dispatchChannel: "webchat",
      pluginConfig: { agentBankMap: { inbound: "ps-technology" } },
    });

    expect(skipReason).toBeUndefined();
  });

  it("still skips an unmapped agent on the same mismatch", () => {
    const { skipReason } = resolveAndCacheIdentity({
      sessionKey: "agent:stranger:telegram:direct:user-3890b",
      ctx: {
        sessionKey: "agent:stranger:telegram:direct:user-3890b",
        agentId: "stranger",
        senderId: "user-3890b",
      },
      dispatchChannel: "webchat",
      pluginConfig: { agentBankMap: { inbound: "ps-technology" } },
    });

    expect(skipReason).toEqual({
      kind: "final",
      detail:
        "dispatch surface webchat does not match session provider telegram",
    });
  });

  it.each(["cron", "heartbeat", "subagent"])(
    "allows mapped %s sessions",
    (type) => {
      const sessionKey = `agent:inbound:${type}:job-1`;
      const { skipReason } = resolveAndCacheIdentity({
        sessionKey,
        ctx: { sessionKey, agentId: "inbound" },
        pluginConfig: { agentBankMap: { inbound: "ps-technology" } },
      });

      expect(skipReason).toBeUndefined();
    },
  );

  it("still skips ephemeral temp sessions for a mapped agent", () => {
    const sessionKey = "temp:inbound:scratch";
    const { skipReason } = resolveAndCacheIdentity({
      sessionKey,
      ctx: { sessionKey, agentId: "inbound" },
      pluginConfig: { agentBankMap: { inbound: "ps-technology" } },
    });
    expect(skipReason?.kind).toBe("final");
  });
});

// ---------------------------------------------------------------------------
// waitForReady — CLI mode no-op (initPromise is null before service.start())
// ---------------------------------------------------------------------------

describe("waitForReady (CLI mode)", () => {
  it("returns without error when initPromise is null (service.start not called)", async () => {
    // The module sets up global.__hindsightClient on import.
    // In test context, service.start() is never called so initPromise remains null.
    const hindsight = (global as any).__hindsightClient;
    expect(hindsight).toBeDefined();
    // Should resolve without throwing
    await expect(hindsight.waitForReady()).resolves.toBeUndefined();
  });

  it("getClient returns null when service.start not called", () => {
    const hindsight = (global as any).__hindsightClient;
    expect(hindsight.getClient()).toBeNull();
  });
});

describe("meetsMinimumVersion", () => {
  it("treats equal versions as supported", () => {
    expect(meetsMinimumVersion("0.5.0", "0.5.0")).toBe(true);
  });

  it("returns true for newer major/minor/patch", () => {
    expect(meetsMinimumVersion("0.5.1", "0.5.0")).toBe(true);
    expect(meetsMinimumVersion("0.6.0", "0.5.0")).toBe(true);
    expect(meetsMinimumVersion("1.0.0", "0.5.0")).toBe(true);
  });

  it("returns false for older versions", () => {
    expect(meetsMinimumVersion("0.4.22", "0.5.0")).toBe(false);
    expect(meetsMinimumVersion("0.4.0", "0.5.0")).toBe(false);
    expect(meetsMinimumVersion("0.0.1", "0.5.0")).toBe(false);
  });

  it("ignores pre-release suffixes (treats them as the bare version)", () => {
    expect(meetsMinimumVersion("0.5.0-beta.1", "0.5.0")).toBe(true);
    expect(meetsMinimumVersion("0.4.99-rc.1", "0.5.0")).toBe(false);
  });

  it("treats missing patch / minor as zero", () => {
    expect(meetsMinimumVersion("0.5", "0.5.0")).toBe(true);
    expect(meetsMinimumVersion("1", "0.5.0")).toBe(true);
    expect(meetsMinimumVersion("0.4", "0.5.0")).toBe(false);
  });

  it("returns false for malformed versions instead of throwing", () => {
    expect(meetsMinimumVersion("garbage", "0.5.0")).toBe(false);
    expect(meetsMinimumVersion("", "0.5.0")).toBe(false);
  });
});

describe("append capability helpers", () => {
  it("supports append for legacy version payloads without a features block", () => {
    const capabilities = parseHindsightApiCapabilities({
      api_version: "0.8.4",
    });

    expect(capabilities).toEqual({ version: "0.8.4", storeDocumentText: true });
    expect(supportsAppendFromCapabilities(capabilities)).toBe(true);
  });

  it("supports append when the version is new enough and document text storage is enabled", () => {
    const capabilities = parseHindsightApiCapabilities({
      api_version: "0.8.4",
      features: { store_document_text: true },
    });

    expect(capabilities).toEqual({ version: "0.8.4", storeDocumentText: true });
    expect(supportsAppendFromCapabilities(capabilities)).toBe(true);
  });

  it("rejects append when features are present but document text storage is not enabled", () => {
    expect(
      supportsAppendFromCapabilities(
        parseHindsightApiCapabilities({
          api_version: "0.8.4",
          features: { store_document_text: false },
        }),
      ),
    ).toBe(false);
    expect(
      supportsAppendFromCapabilities(
        parseHindsightApiCapabilities({
          api_version: "0.8.4",
          features: {},
        }),
      ),
    ).toBe(false);
  });

  it("rejects append for old API versions even when document text storage is enabled", () => {
    const capabilities = parseHindsightApiCapabilities({
      api_version: "0.4.99",
      features: { store_document_text: true },
    });

    expect(supportsAppendFromCapabilities(capabilities)).toBe(false);
  });

  it("returns null for malformed version payloads", () => {
    expect(
      parseHindsightApiCapabilities({
        features: { store_document_text: true },
      }),
    ).toBeNull();
    expect(parseHindsightApiCapabilities(null)).toBeNull();
  });
});

describe("async retain operation id capability", () => {
  it("requires API 0.8.6 or newer", () => {
    expect(
      supportsAsyncRetainOperationIdFromCapabilities(
        parseHindsightApiCapabilities({ api_version: "0.8.5" }),
      ),
    ).toBe(false);
    expect(
      supportsAsyncRetainOperationIdFromCapabilities(
        parseHindsightApiCapabilities({ api_version: "0.8.6" }),
      ),
    ).toBe(true);
    expect(
      supportsAsyncRetainOperationIdFromCapabilities(
        parseHindsightApiCapabilities({ api_version: "0.9.0" }),
      ),
    ).toBe(true);
    expect(supportsAsyncRetainOperationIdFromCapabilities(null)).toBe(false);
  });

  it("rejects malformed and prerelease versions conservatively", () => {
    for (const version of [
      "0.8.6junk",
      "0.8.6-beta.1",
      "1.garbage",
      "0.8",
      "0.08.6",
      "00.8.6",
      "0.8.6\n",
    ]) {
      expect(
        supportsAsyncRetainOperationIdFromCapabilities(
          parseHindsightApiCapabilities({ api_version: version }),
        ),
      ).toBe(false);
    }
  });

  it("refreshes supported, downgraded, and unknown live capability states", async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ api_version: "0.8.6" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ api_version: "0.8.5" }),
      })
      .mockRejectedValueOnce(new Error("version endpoint unavailable"));
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      await expect(
        refreshAsyncRetainOperationIdCapability("https://example.test"),
      ).resolves.toBe("supported");
      await expect(
        refreshAsyncRetainOperationIdCapability("https://example.test"),
      ).resolves.toBe("unsupported");
      await expect(
        refreshAsyncRetainOperationIdCapability("https://example.test"),
      ).resolves.toBe("unknown");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("generates one valid, distinct UUID for each supported logical retain", () => {
    const first = createAsyncRetainOperationId();
    const second = createAsyncRetainOperationId();

    expect(first).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(second).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(second).not.toBe(first);
  });
});

// ---------------------------------------------------------------------------
// getPluginConfig — whitelist normalisation
// ---------------------------------------------------------------------------

function makeApi(rawConfig: Record<string, unknown>): OpenClawPluginApi {
  return {
    config: {},
    pluginConfig: rawConfig,
    registerService: () => undefined,
    on: () => undefined,
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  } as unknown as OpenClawPluginApi;
}

describe("getPluginConfig — retain document rotation", () => {
  it.each([
    [{ retainDocumentRotation: "weekly" }, "weekly"],
    [{ retainDocumentRotation: "monthly" }, "monthly"],
    [{ retainDocumentRotation: "none" }, "none"],
    [{ retainDocumentRotation: "daily" }, "none"],
    [{}, "none"],
  ] as const)("normalizes %j to %s", (config, expected) => {
    expect(getPluginConfig(makeApi(config)).retainDocumentRotation).toBe(
      expected,
    );
  });
});

describe("getPluginConfig — retainQueue whitelist (#1443)", () => {
  it("passes retainQueuePath through when set to a non-empty string", () => {
    const cfg = getPluginConfig(
      makeApi({ retainQueuePath: "/custom/path/retain.jsonl" }),
    );
    expect(cfg.retainQueuePath).toBe("/custom/path/retain.jsonl");
  });

  it("drops retainQueuePath when blank or non-string", () => {
    expect(
      getPluginConfig(makeApi({ retainQueuePath: "   " })).retainQueuePath,
    ).toBeUndefined();
    expect(
      getPluginConfig(makeApi({ retainQueuePath: 42 })).retainQueuePath,
    ).toBeUndefined();
    expect(getPluginConfig(makeApi({})).retainQueuePath).toBeUndefined();
  });

  it("passes retainQueueMaxAgeMs through (including the sentinel -1)", () => {
    expect(
      getPluginConfig(makeApi({ retainQueueMaxAgeMs: 86_400_000 }))
        .retainQueueMaxAgeMs,
    ).toBe(86_400_000);
    expect(
      getPluginConfig(makeApi({ retainQueueMaxAgeMs: -1 })).retainQueueMaxAgeMs,
    ).toBe(-1);
  });

  it("drops retainQueueMaxAgeMs when not a number", () => {
    expect(
      getPluginConfig(makeApi({ retainQueueMaxAgeMs: "86400000" }))
        .retainQueueMaxAgeMs,
    ).toBeUndefined();
  });

  it("passes retainQueueFlushIntervalMs through when positive", () => {
    expect(
      getPluginConfig(makeApi({ retainQueueFlushIntervalMs: 30_000 }))
        .retainQueueFlushIntervalMs,
    ).toBe(30_000);
  });

  it("drops retainQueueFlushIntervalMs when zero, negative, or non-number", () => {
    expect(
      getPluginConfig(makeApi({ retainQueueFlushIntervalMs: 0 }))
        .retainQueueFlushIntervalMs,
    ).toBeUndefined();
    expect(
      getPluginConfig(makeApi({ retainQueueFlushIntervalMs: -5 }))
        .retainQueueFlushIntervalMs,
    ).toBeUndefined();
  });
});

describe("defaultRetainQueuePath", () => {
  it("resolves under plugins/hindsight-memory/retain-queue.jsonl", () => {
    const queuePath = defaultRetainQueuePath();
    expect(queuePath).toMatch(
      /plugins[/\\]hindsight-memory[/\\]retain-queue\.jsonl$/,
    );
  });

  it("respects OPENCLAW_STATE_DIR environment variable override", () => {
    const originalEnv = process.env.OPENCLAW_STATE_DIR;
    try {
      process.env.OPENCLAW_STATE_DIR = "/custom/openclaw/state";
      expect(defaultRetainQueuePath()).toBe(
        join(
          "/custom/openclaw/state",
          "plugins",
          "hindsight-memory",
          "retain-queue.jsonl",
        ),
      );
    } finally {
      if (originalEnv === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = originalEnv;
      }
    }
  });
});

describe("getPluginConfig — automatic memory scope", () => {
  it.each([
    {},
    { scope: {} },
    { scope: { skipRecallSessions: [], skipRetainSessions: [] } },
  ])("defaults to no scope exclusions: %j", (config) => {
    expect(getPluginConfig(makeApi(config)).scope).toEqual({
      skipRecallSessions: [],
      skipRetainSessions: [],
    });
  });

  it("preserves independent recall and retain patterns", () => {
    const scope = {
      skipRecallSessions: ["agent:*:cron:**"],
      skipRetainSessions: ["agent:librarian:subagent:**", "**:review:**"],
    };
    expect(getPluginConfig(makeApi({ scope })).scope).toEqual(scope);
  });

  it.each(
    [
      null,
      false,
      [],
      "all",
      { agents: [] },
      { skipRecallSessions: null },
      { skipRecallSessions: "**" },
      { skipRecallSessions: [false] },
      { skipRecallSessions: [""] },
      { skipRetainSessions: {} },
      { skipRetainSessions: [1] },
    ].map((scope) => ({ scope })),
  )(
    "rejects invalid scope rather than dropping exclusions: %j",
    ({ scope }) => {
      expect(() => getPluginConfig(makeApi({ scope }))).toThrow(/scope/);
    },
  );

  it.each([
    "enableTools",
    "enableKnowledgeTools",
    "autoRecall",
    "autoRetain",
    "excludeProviders",
    "ignoreSessionPatterns",
    "statelessSessionPatterns",
    "skipStatelessSessions",
    "operationalSessionPolicy",
  ])("requires explicit migration of removed setting %s", (key) => {
    expect(() => getPluginConfig(makeApi({ [key]: false }))).toThrow(
      new RegExp(key),
    );
  });
});

describe("getPluginConfig — preferObservations (#2977)", () => {
  it("passes preferObservations=true through when set", () => {
    expect(
      getPluginConfig(makeApi({ preferObservations: true })).preferObservations,
    ).toBe(true);
  });

  it("defaults to false when not set or set to a non-boolean truthy value", () => {
    expect(getPluginConfig(makeApi({})).preferObservations).toBe(false);
    expect(
      getPluginConfig(makeApi({ preferObservations: false }))
        .preferObservations,
    ).toBe(false);
    expect(
      getPluginConfig(makeApi({ preferObservations: "true" }))
        .preferObservations,
    ).toBe(false);
    expect(
      getPluginConfig(makeApi({ preferObservations: 1 })).preferObservations,
    ).toBe(false);
  });
});

describe("recallMinScores (#4143)", () => {
  it("passes configured score floors through plugin config", () => {
    const recallMinScores = { semantic: 0.2, reranker: 0.3, final: null };
    expect(
      getPluginConfig(makeApi({ recallMinScores })).recallMinScores,
    ).toEqual(recallMinScores);
  });

  it("passes score floors to the Hindsight client", async () => {
    const recall = vi.fn().mockResolvedValue({ results: [] });
    const scoped = scopeClient({ recall } as never, "test-bank");

    await scoped.recall({ query: "test", minScores: { reranker: 0.3 } });

    expect(recall).toHaveBeenCalledWith("test-bank", "test", {
      maxTokens: undefined,
      budget: undefined,
      types: undefined,
      preferObservations: undefined,
      minScores: { reranker: 0.3 },
      // A deadline controller is always created, so the client sees a real signal
      // even when no service signal was passed in.
      signal: expect.any(AbortSignal),
    });
  });
});

describe("formatHookPerf (#1406)", () => {
  it("emits the hook name, total ms, and field key=value pairs", () => {
    const line = formatHookPerf("before_prompt_build", 4200, {
      recall_main: "3800ms",
      source: "fresh",
      results: 3,
    });
    expect(line).toBe(
      "perf: before_prompt_build hook_total=4200ms recall_main=3800ms source=fresh results=3",
    );
  });

  it("renders agent_end fields including string outcome and numeric counts", () => {
    const line = formatHookPerf("agent_end", 1200, {
      retain: "1100ms",
      outcome: "ok",
      bank: "main",
      messages: 4,
    });
    expect(line).toBe(
      "perf: agent_end hook_total=1200ms retain=1100ms outcome=ok bank=main messages=4",
    );
  });

  it("skips fields whose value is undefined", () => {
    const line = formatHookPerf("before_prompt_build", 50, {
      recall_main: undefined,
      source: "skipped",
      results: 0,
    });
    expect(line).toBe(
      "perf: before_prompt_build hook_total=50ms source=skipped results=0",
    );
  });
});

describe("getPluginConfig — debugPerfTiming flag (#1406)", () => {
  it("defaults to false when unset", () => {
    expect(getPluginConfig(makeApi({})).debugPerfTiming).toBe(false);
  });

  it("only accepts strict true (not truthy)", () => {
    expect(
      getPluginConfig(makeApi({ debugPerfTiming: true })).debugPerfTiming,
    ).toBe(true);
    expect(
      getPluginConfig(makeApi({ debugPerfTiming: false })).debugPerfTiming,
    ).toBe(false);
    expect(
      getPluginConfig(makeApi({ debugPerfTiming: "yes" })).debugPerfTiming,
    ).toBe(false);
    expect(
      getPluginConfig(makeApi({ debugPerfTiming: 1 })).debugPerfTiming,
    ).toBe(false);
  });
});

describe("getPluginConfig — recall minimum query characters", () => {
  it("defaults to 5 and accepts positive integers", () => {
    expect(getPluginConfig(makeApi({})).minTriggerChars).toBe(5);
    expect(
      getPluginConfig(makeApi({ minTriggerChars: 1 })).minTriggerChars,
    ).toBe(1);
    expect(
      getPluginConfig(makeApi({ minTriggerChars: 20 })).minTriggerChars,
    ).toBe(20);
  });

  it.each([0, -1, 1.5, NaN, Infinity, "2", null])(
    "defaults invalid value %s to 5",
    (value) => {
      expect(
        getPluginConfig(makeApi({ minTriggerChars: value })).minTriggerChars,
      ).toBe(5);
    },
  );
});

describe("getPluginConfig — recall injection position", () => {
  it("defaults missing or invalid values to user context", () => {
    expect(getPluginConfig(makeApi({})).recallInjectionPosition).toBe("user");
    expect(
      getPluginConfig(makeApi({ recallInjectionPosition: "invalid" }))
        .recallInjectionPosition,
    ).toBe("user");
  });

  it.each(["prepend", "append", "user"] as const)(
    "preserves an explicit %s value",
    (position) => {
      expect(
        getPluginConfig(makeApi({ recallInjectionPosition: position }))
          .recallInjectionPosition,
      ).toBe(position);
    },
  );
});

describe("getPluginConfig — mission semantics (#1270, #1353)", () => {
  it("does not substitute a default mission when bankMission is unset", () => {
    const cfg = getPluginConfig(makeApi({}));
    expect(cfg.bankMission).toBeUndefined();
  });

  it("treats empty-string bankMission as opt-out (no default fallback)", () => {
    const cfg = getPluginConfig(makeApi({ bankMission: "" }));
    expect(cfg.bankMission).toBeUndefined();
  });

  it("passes through an explicit bankMission verbatim", () => {
    const cfg = getPluginConfig(
      makeApi({ bankMission: "You are Cooper, the orchestrator." }),
    );
    expect(cfg.bankMission).toBe("You are Cooper, the orchestrator.");
  });

  it("exposes retainMission and observationsMission when set", () => {
    const cfg = getPluginConfig(
      makeApi({
        retainMission: "Extract architectural decisions only.",
        observationsMission: "Synthesise stable preferences.",
      }),
    );
    expect(cfg.retainMission).toBe("Extract architectural decisions only.");
    expect(cfg.observationsMission).toBe("Synthesise stable preferences.");
  });

  it("treats empty-string retainMission and observationsMission as unset", () => {
    const cfg = getPluginConfig(
      makeApi({ retainMission: "", observationsMission: "" }),
    );
    expect(cfg.retainMission).toBeUndefined();
    expect(cfg.observationsMission).toBeUndefined();
  });
});

describe("getPluginConfig — dynamic bank defaults", () => {
  it("leaves bank default fields unset when not configured", () => {
    const cfg = getPluginConfig(makeApi({}));
    expect(cfg.retainExtractionMode).toBeUndefined();
    expect(cfg.enableObservations).toBeUndefined();
    expect(cfg.enableAutoConsolidation).toBeUndefined();
    expect(cfg.dispositionSkepticism).toBeUndefined();
    expect(cfg.entityLabels).toBeUndefined();
  });

  it("normalizes configured bank default fields", () => {
    const labels = [{ name: "person", description: "Human" }];
    const cfg = getPluginConfig(
      makeApi({
        retainExtractionMode: "VERBOSE",
        enableObservations: true,
        enableAutoConsolidation: false,
        dispositionSkepticism: 4,
        dispositionLiteralism: 2,
        dispositionEmpathy: 5,
        entityLabels: labels,
      }),
    );
    expect(cfg.retainExtractionMode).toBe("verbose");
    expect(cfg.enableObservations).toBe(true);
    expect(cfg.enableAutoConsolidation).toBe(false);
    expect(cfg.dispositionSkepticism).toBe(4);
    expect(cfg.entityLabels).toEqual(labels);
  });

  it("rejects invalid retainExtractionMode and disposition values", () => {
    const cfg = getPluginConfig(
      makeApi({
        retainExtractionMode: "not-a-mode",
        dispositionSkepticism: 9,
      }),
    );
    expect(cfg.retainExtractionMode).toBeUndefined();
    expect(cfg.dispositionSkepticism).toBeUndefined();
  });
});

describe("getPluginConfig — retainContext", () => {
  it("defaults retainContext to the built-in OpenClaw transcript guidance", () => {
    const cfg = getPluginConfig(makeApi({}));
    expect(cfg.retainContext).toBe(DEFAULT_RETAIN_CONTEXT);
  });

  it("passes through an explicit non-empty retainContext", () => {
    const cfg = getPluginConfig(
      makeApi({ retainContext: "Treat IDs as routing metadata." }),
    );
    expect(cfg.retainContext).toBe("Treat IDs as routing metadata.");
  });

  it("trims an explicit retainContext", () => {
    const cfg = getPluginConfig(
      makeApi({ retainContext: " Treat IDs as routing metadata. \n" }),
    );
    expect(cfg.retainContext).toBe("Treat IDs as routing metadata.");
  });

  it("falls back to the default when retainContext is blank or non-string", () => {
    expect(getPluginConfig(makeApi({ retainContext: "" })).retainContext).toBe(
      DEFAULT_RETAIN_CONTEXT,
    );
    expect(getPluginConfig(makeApi({ retainContext: 42 })).retainContext).toBe(
      DEFAULT_RETAIN_CONTEXT,
    );
  });

  it("keeps the plugin manifest default in sync with the code default", () => {
    expect(
      openclawManifest.configSchema?.properties?.retainContext?.default,
    ).toBe(DEFAULT_RETAIN_CONTEXT);
  });
});

// ---------------------------------------------------------------------------
// resolveBankIdForKnowledgeTools — dynamic user-scoped banking & V2 authority (#2441, #13)
// ---------------------------------------------------------------------------

describe("resolveBankIdForKnowledgeTools", () => {
  const userScopedConfig: PluginConfig = {
    dynamicBankGranularity: ["user"],
    bankIdPrefix: "nemoclaw_intel",
  };

  it("uses trusted sender and channel fields from the official tool context when memoryAudience is prepared", () => {
    const sessionKey = "agent:main:discord:channel:contract-tools";
    const resolution = resolveBankIdForKnowledgeTools(
      {
        agentId: "main",
        sessionKey,
        requesterSenderId: "trusted-requester",
        messageChannel: "discord",
        nativeChannelId: "contract-tools",
        memoryAudience: {
          kind: "conversation",
          agentId: "main",
          sessionKey,
          sessionId: "sess-contract-tools",
        },
      },
      userScopedConfig,
    );
    expect(resolution.identityError).toBeUndefined();
    expect(resolution.bankId).toBe("nemoclaw_intel-trusted-requester");
  });

  it("routes msteams direct sessions to the per-user bank, not shared defaults", () => {
    const userId = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
    const sessionKey = `agent:nemoclaw:msteams:direct:${userId}`;
    const resolution = resolveBankIdForKnowledgeTools(
      {
        agentId: "nemoclaw",
        sessionKey,
        memoryAudience: {
          kind: "conversation",
          agentId: "nemoclaw",
          sessionKey,
          sessionId: "sess-msteams-direct",
        },
      },
      userScopedConfig,
    );

    expect(resolution.identityError).toBeUndefined();
    expect(resolution.bankId).toBe(`nemoclaw_intel-${userId}`);
    expect(resolution.bankId).not.toBe("openclaw");
    expect(resolution.bankId).not.toBe("nemoclaw_intel-openclaw");
    expect(resolution.bankId).not.toBe("nemoclaw_intel-anonymous");
  });

  it("does not silently fall back to shared/default bank when user identity is missing", () => {
    const sessionKey = "agent:nemoclaw:msteams:group:19:general@thread.tacv2";
    const resolution = resolveBankIdForKnowledgeTools(
      {
        agentId: "nemoclaw",
        sessionKey,
        memoryAudience: {
          kind: "conversation",
          agentId: "nemoclaw",
          sessionKey,
          sessionId: "sess-msteams-group",
        },
      },
      userScopedConfig,
    );

    expect(resolution.identityError).toMatch(/missing stable sender identity/);
    expect(resolution.bankId).not.toBe("openclaw");
    expect(resolution.bankId).not.toBe("nemoclaw_intel-openclaw");
    expect(resolution.bankId).toBe("nemoclaw_intel-anonymous");
  });

  it("uses static bankId when dynamicBankId is false", () => {
    const resolution = resolveBankIdForKnowledgeTools(
      { sessionKey: "agent:nemoclaw:main" },
      { dynamicBankId: false, bankId: "shared-team-memory" },
    );

    expect(resolution.identityError).toBeUndefined();
    expect(resolution.bankId).toBe("shared-team-memory");
  });

  it("routes a mapped agent to its bank without requiring sender identity (#3890)", () => {
    // The group session below has no resolvable sender, which is exactly the case
    // the user-scoped guard rejects. A mapped agent's bank does not depend on the
    // sender, so the guard must not fire for it.
    const resolution = resolveBankIdForKnowledgeTools(
      {
        agentId: "inbound",
        sessionKey: "agent:inbound:msteams:group:19:general@thread.tacv2",
      },
      { ...userScopedConfig, agentBankMap: { inbound: "ps-technology" } },
    );

    expect(resolution.identityError).toBeUndefined();
    expect(resolution.bankId).toBe("ps-technology");
  });

  it("still guards an unmapped agent under the same config (#3890)", () => {
    const sessionKey = "agent:nemoclaw:msteams:group:19:general@thread.tacv2";
    const resolution = resolveBankIdForKnowledgeTools(
      {
        agentId: "nemoclaw",
        sessionKey,
        memoryAudience: {
          kind: "conversation",
          agentId: "nemoclaw",
          sessionKey,
          sessionId: "sess-nemoclaw-group",
        },
      },
      { ...userScopedConfig, agentBankMap: { inbound: "ps-technology" } },
    );

    expect(resolution.identityError).toMatch(/missing stable sender identity/);
    expect(resolution.bankId).not.toBe("ps-technology");
  });

  it("rejects session dynamic bank routing when memoryAudience is missing, even on direct or cron session keys (#13)", () => {
    const directDenied = resolveBankIdForKnowledgeTools(
      {
        agentId: "nemoclaw",
        sessionKey: "agent:nemoclaw:msteams:direct:user-stale-lineage",
      },
      userScopedConfig,
    );
    expect(directDenied.identityError).toMatch(
      /missing host-prepared memoryAudience/,
    );

    const cronAgentDenied = resolveBankIdForKnowledgeTools(
      {
        agentId: "nemoclaw",
        sessionKey: "agent:nemoclaw:cron:daily-digest",
      },
      { dynamicBankGranularity: ["agent"], bankIdPrefix: "nemoclaw_intel" },
    );
    expect(cronAgentDenied.identityError).toMatch(
      /missing host-prepared memoryAudience/,
    );
  });

  it("supports owner-private memoryAudience and conversation-spawned subagent memoryAudience (#13)", () => {
    const ownerRes = resolveBankIdForKnowledgeTools(
      {
        agentId: "main",
        sessionKey: "agent:main:main",
        memoryAudience: {
          kind: "owner-private",
          agentId: "main",
        },
      },
      {
        dynamicBankGranularity: ["agent", "user"],
        bankIdPrefix: "owner_bank",
      },
    );
    expect(ownerRes.identityError).toBeUndefined();
    expect(ownerRes.bankId).toBe("owner_bank-main::agent-user%3Amain");

    const parentSessionKey = "agent:main:telegram:direct:889900";
    const childSubagentRes = resolveBankIdForKnowledgeTools(
      {
        agentId: "main",
        sessionKey: "agent:main:subagent:worker-child-1",
        memoryAudience: {
          kind: "conversation",
          agentId: "main",
          sessionKey: parentSessionKey,
          sessionId: "sess-parent-889900",
        },
      },
      userScopedConfig,
    );
    expect(childSubagentRes.identityError).toBeUndefined();
    expect(childSubagentRes.bankId).toBe("nemoclaw_intel-889900");
  });

  it("rejects mismatched memoryAudience agentId against tool context (#13)", () => {
    const mismatch = resolveBankIdForKnowledgeTools(
      {
        agentId: "main",
        sessionKey: "agent:main:discord:channel:general",
        requesterSenderId: "user-1",
        memoryAudience: {
          kind: "owner-private",
          agentId: "other-agent",
        },
      },
      userScopedConfig,
    );
    expect(mismatch.identityError).toMatch(
      /memoryAudience agent does not match tool context agent/,
    );
  });

  it("supports non-session tool invocations using explicit host fields while still guarding missing sender (#13)", () => {
    const allowedNonSession = resolveBankIdForKnowledgeTools(
      {
        agentId: "main",
        requesterSenderId: "rpc-caller-42",
        messageChannel: "cli",
        nativeChannelId: "direct-rpc",
      },
      userScopedConfig,
    );
    expect(allowedNonSession.identityError).toBeUndefined();
    expect(allowedNonSession.bankId).toBe("nemoclaw_intel-rpc-caller-42");

    const missingSenderNonSession = resolveBankIdForKnowledgeTools(
      {
        agentId: "main",
        messageChannel: "discord",
        nativeChannelId: "room-1",
      },
      userScopedConfig,
    );
    expect(missingSenderNonSession.identityError).toMatch(
      /missing stable sender identity/,
    );
  });
});

// ---------------------------------------------------------------------------
// normalizeAgentBankMap — config comes from hand-edited JSON (#3890)
// ---------------------------------------------------------------------------

describe("normalizeAgentBankMap", () => {
  it("keeps valid entries and trims the bank name", () => {
    expect(
      normalizeAgentBankMap({
        inbound: " ps-technology ",
        limpieza: "ps-limpieza",
      }),
    ).toEqual({
      inbound: "ps-technology",
      limpieza: "ps-limpieza",
    });
  });

  it("drops entries whose bank is blank or not a string", () => {
    // A blank value would otherwise route that agent to a bank named "".
    expect(
      normalizeAgentBankMap({ a: "bank-a", b: "   ", c: 42, d: null }),
    ).toEqual({
      a: "bank-a",
    });
  });

  it("treats a map with no usable entry as unset", () => {
    expect(normalizeAgentBankMap({ a: "", b: "  " })).toBeUndefined();
    expect(normalizeAgentBankMap({})).toBeUndefined();
  });

  it("ignores shapes that are not a plain object", () => {
    expect(normalizeAgentBankMap(undefined)).toBeUndefined();
    expect(normalizeAgentBankMap(null)).toBeUndefined();
    expect(normalizeAgentBankMap("inbound=ps-technology")).toBeUndefined();
    expect(
      normalizeAgentBankMap([["inbound", "ps-technology"]]),
    ).toBeUndefined();
  });

  it("trims the agent id too, so a padded key is not silently inert", () => {
    // Keying on the raw " inbound" would keep an entry that can never match a
    // resolved agent id — and it would not show up in the dropped-entry warning.
    expect(normalizeAgentBankMap({ " inbound ": "ps-technology" })).toEqual({
      inbound: "ps-technology",
    });
  });
});

// ---------------------------------------------------------------------------
// senderPrefixPattern — opt-in display-name stripping (#3070)
// ---------------------------------------------------------------------------

describe("senderPrefixPattern display-name stripping (#3070)", () => {
  // The pattern is module-global; leaking it would change unrelated tests.
  afterEach(() => configureSenderPrefixStripping(undefined));

  const cases: Array<{
    name: string;
    pattern?: string;
    input: string;
    expected: string;
  }> = [
    {
      name: "strips a literal configured display name",
      pattern: "UserName",
      input: "UserName: today weather?",
      expected: "today weather?",
    },
    {
      name: "strips a name-class pattern with spaces",
      pattern: "[A-Za-z ]{1,20}",
      input: "Jane Doe: today weather?",
      expected: "today weather?",
    },
    {
      name: "strips the display name left after the runtime id line",
      pattern: "UserName",
      input:
        "[message_id: om_x100b6d3512c5ccb0c084ad240a38842]\nUserName: today weather?",
      expected: "today weather?",
    },
    {
      name: "still strips opaque sender ids while enabled",
      pattern: "UserName",
      input:
        "[message_id: om_x100b6d3512c5ccb0c084ad240a38842]\nou_cb923a19: 真实内容",
      expected: "真实内容",
    },
    {
      name: "leaves non-matching text alone while enabled",
      pattern: "UserName",
      input: "计划: 今天修 retain 污染",
      expected: "计划: 今天修 retain 污染",
    },
    {
      name: "keeps the prefix when unset (default behaviour)",
      input: "UserName: today weather?",
      expected: "UserName: today weather?",
    },
    {
      name: "leaves non-matching text alone when unset",
      input: "计划: 今天修 retain 污染",
      expected: "计划: 今天修 retain 污染",
    },
    {
      name: "fails closed on an invalid regex",
      pattern: "([",
      input: "UserName: today weather?",
      expected: "UserName: today weather?",
    },
    {
      name: "only strips at the head, not mid-text",
      pattern: "UserName",
      input: "weather please\nUserName: again",
      expected: "weather please\nUserName: again",
    },
    {
      // One call peels one prefix — same semantics the opaque-id regex already
      // has. The recall path composes two passes (see the test below), so a
      // doubled prefix still converges there.
      name: "peels a single prefix per call on a doubled prefix",
      pattern: "UserName",
      input: "UserName: UserName: today weather?",
      expected: "UserName: today weather?",
    },
  ];

  for (const { name, pattern, input, expected } of cases) {
    it(name, () => {
      configureSenderPrefixStripping(pattern);
      expect(stripRuntimeEnvelope(input)).toBe(expected);
    });
  }

  it("strips the display name out of the recall query", () => {
    configureSenderPrefixStripping("UserName");
    expect(extractRecallQuery("UserName: today weather?", undefined)).toBe(
      "today weather?",
    );
    configureSenderPrefixStripping(undefined);
    expect(extractRecallQuery("UserName: today weather?", undefined)).toBe(
      "UserName: today weather?",
    );
  });

  it("strips the display name out of the reported #3070 Feishu DM shape", () => {
    const raw =
      "[message_id: om_x100b6d3512c5ccb0c084ad240a38842]\nUserName: today weather?";

    configureSenderPrefixStripping("UserName");
    expect(extractRecallQuery(raw, undefined)).toBe("today weather?");

    // Unset, the runtime id line still goes but the display name survives —
    // the pre-fix behaviour this option exists to opt out of.
    configureSenderPrefixStripping(undefined);
    expect(extractRecallQuery(raw, undefined)).toBe("UserName: today weather?");
  });

  it("strips the display name out of the retained transcript", () => {
    configureSenderPrefixStripping("UserName");
    const messages = [
      { role: "user", content: "UserName: today weather?" },
      { role: "assistant", content: "Sunny all day." },
    ];
    const config: PluginConfig = {
      dynamicBankId: true,
      retainRoles: ["user", "assistant"],
      retainToolCalls: false,
    };
    const result = prepareRetentionTranscript(messages, config);
    expect(result).not.toBeNull();
    expect(JSON.parse(result!.transcript)).toEqual([
      { role: "user", content: "today weather?" },
      { role: "assistant", content: "Sunny all day." },
    ]);
  });

  it("is armed by getPluginConfig and ignores blank or invalid values", () => {
    expect(
      getPluginConfig(makeApi({ senderPrefixPattern: "  UserName  " }))
        .senderPrefixPattern,
    ).toBe("UserName");
    expect(stripRuntimeEnvelope("UserName: today weather?")).toBe(
      "today weather?",
    );

    expect(
      getPluginConfig(makeApi({ senderPrefixPattern: "   " }))
        .senderPrefixPattern,
    ).toBeUndefined();
    expect(stripRuntimeEnvelope("UserName: today weather?")).toBe(
      "UserName: today weather?",
    );

    expect(() =>
      getPluginConfig(makeApi({ senderPrefixPattern: "([" })),
    ).not.toThrow();
    expect(stripRuntimeEnvelope("UserName: today weather?")).toBe(
      "UserName: today weather?",
    );

    expect(getPluginConfig(makeApi({})).senderPrefixPattern).toBeUndefined();
  });
});

// OpenClaw 2026.8.1 replaced the "(untrusted metadata)" label on every injected
// inbound context header with a `⟦openclaw:ctx⟧` provenance marker. Both forms
// have to keep working: hosts on either side of that change are in the field.
describe("inbound metadata blocks (marker and legacy forms)", () => {
  const MARKER = "⟦openclaw:ctx⟧";
  const markerBlock = (label: string, json: string) =>
    `${label} ${MARKER}\n\`\`\`json\n${json}\n\`\`\``;
  const legacyBlock = (label: string, json: string) =>
    `${label} (untrusted metadata):\n\`\`\`json\n${json}\n\`\`\``;

  it("extracts sender_id from a marker-form Conversation info block", () => {
    const text = `${markerBlock("Conversation info:", '{"message_id":"om_abc","sender_id":"ou_xyz"}')}\n\nwhat did I say about postgres?`;
    expect(extractSenderIdFromText(text)).toBe("ou_xyz");
  });

  it("extracts sender_id from a marker-form Sender block", () => {
    const text = `${markerBlock("Sender:", '{"id":"ou_sender_only"}')}\n\nhello`;
    expect(extractSenderIdFromText(text)).toBe("ou_sender_only");
  });

  it("still extracts sender_id from the legacy label", () => {
    const text = `${legacyBlock("Conversation info", '{"sender_id":"ou_legacy"}')}\n\nhello`;
    expect(extractSenderIdFromText(text)).toBe("ou_legacy");
  });

  it("strips a marker-form block from retained content", () => {
    const text = `${markerBlock("Conversation info:", '{"sender_id":"ou_xyz"}')}\n\nremember I use pnpm`;
    expect(stripMetadataEnvelopes(text)).toBe("remember I use pnpm");
  });

  it("strips a marker-form block that has no json fence", () => {
    const text = `Chat history since last reply: ${MARKER}\nalice: hi\nbob: hey\n\nremember I use pnpm`;
    expect(stripMetadataEnvelopes(text)).toBe("remember I use pnpm");
  });

  it("strips several marker-form blocks and keeps the user text", () => {
    const text = [
      markerBlock("Conversation info:", '{"sender_id":"ou_xyz"}'),
      "",
      markerBlock("Location:", '{"city":"Milan"}'),
      "",
      "what is the plan?",
    ].join("\n");
    expect(stripMetadataEnvelopes(text)).toBe("what is the plan?");
  });

  it("still strips the legacy label form", () => {
    const text = `${legacyBlock("Conversation info", '{"sender_id":"ou_legacy"}')}\n\nremember I use pnpm`;
    expect(stripMetadataEnvelopes(text)).toBe("remember I use pnpm");
  });

  it("leaves ordinary user text untouched", () => {
    expect(stripMetadataEnvelopes("just a normal message")).toBe(
      "just a normal message",
    );
  });

  it("rejects a marker-only prompt as a recall query", () => {
    const text = markerBlock("Conversation info:", '{"sender_id":"ou_xyz"}');
    expect(extractRecallQuery(text, undefined)).toBeNull();
  });

  it("recovers the user query from a marker-wrapped prompt", () => {
    const text = `${markerBlock("Conversation info:", '{"sender_id":"ou_xyz"}')}\n\nwhat did I say about postgres?`;
    expect(extractRecallQuery(undefined, text)).toBe(
      "what did I say about postgres?",
    );
  });

  it("strips protected internal runtime context blocks", () => {
    const text = [
      "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
      'Conversation data: "[Inter-session message] isUser=false"',
      "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
      "",
      "what was the decision?",
    ].join("\n");
    expect(stripInternalRuntimeContext(text)).toBe("what was the decision?");
    expect(stripMetadataEnvelopes(text)).toBe("what was the decision?");
  });

  it("strips truncated internal runtime context blocks without closing delimiter", () => {
    const text = [
      "what was the decision?",
      "",
      "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
      'Conversation data: "[Inter-session message] truncated...',
    ].join("\n");
    expect(stripInternalRuntimeContext(text)).toBe("what was the decision?");
    expect(stripMetadataEnvelopes(text)).toBe("what was the decision?");
  });

  it("rejects subagent settlement notifications as recall queries", () => {
    const settlePrompt = [
      "[Subagent Context] Every subagent in this batch has now settled, including its descendants.",
      "Child completion results:",
      "1. Child task: geopolitical news",
    ].join("\n");
    expect(extractRecallQuery(undefined, settlePrompt)).toBeNull();

    const interSessionPrompt = [
      "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
      "[Inter-session message] sourceTool=subagent_settle isUser=false",
      "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
    ].join("\n");
    expect(extractRecallQuery(undefined, interSessionPrompt)).toBeNull();
  });
});

describe("knowledgeToolDetails — Code Mode structured result (#4308)", () => {
  it("parses the SDK's JSON text payload into details", () => {
    const result = {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            { results: [{ id: "m1", text: "fact" }] },
            null,
            2,
          ),
        },
      ],
    };
    expect(knowledgeToolDetails(result)).toEqual({
      results: [{ id: "m1", text: "fact" }],
    });
  });

  it("wraps a non-object payload so the guest still receives it", () => {
    expect(
      knowledgeToolDetails({ content: [{ type: "text", text: "[1,2]" }] }),
    ).toEqual({
      result: [1, 2],
    });
    expect(
      knowledgeToolDetails({ content: [{ type: "text", text: '"ok"' }] }),
    ).toEqual({
      result: "ok",
    });
  });

  it("falls back to an empty object for missing or unparseable text", () => {
    expect(
      knowledgeToolDetails({ content: [{ type: "text", text: "not json" }] }),
    ).toEqual({});
    expect(knowledgeToolDetails({ content: [] })).toEqual({});
    expect(knowledgeToolDetails({})).toEqual({});
    expect(knowledgeToolDetails(undefined)).toEqual({});
  });
});

describe("knowledge_page and memory tools registration", () => {
  it("renames recall, reflect, and ingest to Scheme B memory names and registers knowledge_page", () => {
    expect(KNOWLEDGE_TOOL_RENAMES.agent_knowledge_recall?.name).toBe(
      "memory_recall",
    );
    expect(KNOWLEDGE_TOOL_RENAMES.agent_knowledge_reflect?.name).toBe(
      "memory_reflect",
    );
    expect(KNOWLEDGE_TOOL_RENAMES.agent_knowledge_ingest?.name).toBe(
      "memory_store",
    );
    expect(REGISTERED_KNOWLEDGE_TOOL_NAMES).toEqual([
      "memory_recall",
      "memory_reflect",
      "memory_store",
      "knowledge_page",
    ]);
  });

  it("defines knowledge_page schema with action enum", () => {
    expect(KNOWLEDGE_PAGE_TOOL_DEFINITION.name).toBe("knowledge_page");
    expect(
      (KNOWLEDGE_PAGE_TOOL_DEFINITION.parameters.properties.action as any).enum,
    ).toEqual(["list", "get", "create", "update", "delete"]);
  });

  describe("executeKnowledgePageAction", () => {
    const mockDelegate = vi.fn().mockResolvedValue({ success: true });
    const rawToolsByName = new Map([
      ["agent_knowledge_list_pages", { execute: mockDelegate }],
      ["agent_knowledge_get_page", { execute: mockDelegate }],
      ["agent_knowledge_create_page", { execute: mockDelegate }],
      ["agent_knowledge_update_page", { execute: mockDelegate }],
      ["agent_knowledge_delete_page", { execute: mockDelegate }],
    ]);

    beforeEach(() => {
      mockDelegate.mockClear();
    });

    it("throws on unsupported action", async () => {
      await expect(
        executeKnowledgePageAction(rawToolsByName, { action: "invalid" }),
      ).rejects.toThrow(/Unsupported action "invalid"/);
    });

    it("delegates list action without page_id", async () => {
      const res = await executeKnowledgePageAction(rawToolsByName, {
        action: "list",
      });
      expect(res).toEqual({ success: true });
      expect(mockDelegate).toHaveBeenCalledWith({ action: "list" });
    });

    it("requires page_id for get, update, and delete", async () => {
      await expect(
        executeKnowledgePageAction(rawToolsByName, { action: "get" }),
      ).rejects.toThrow(/page_id is required/);
      await expect(
        executeKnowledgePageAction(rawToolsByName, { action: "update" }),
      ).rejects.toThrow(/page_id is required/);
      await expect(
        executeKnowledgePageAction(rawToolsByName, { action: "delete" }),
      ).rejects.toThrow(/page_id is required/);
    });

    it("requires name and source_query for create", async () => {
      await expect(
        executeKnowledgePageAction(rawToolsByName, {
          action: "create",
          page_id: "test",
        }),
      ).rejects.toThrow(/name is required/);

      await expect(
        executeKnowledgePageAction(rawToolsByName, {
          action: "create",
          page_id: "test",
          name: "Test",
        }),
      ).rejects.toThrow(/source_query is required/);
    });

    it("delegates create action when parameters are valid", async () => {
      const params = {
        action: "create",
        page_id: "editorial",
        name: "Editorial",
        source_query: "What are the rules?",
      };
      const res = await executeKnowledgePageAction(rawToolsByName, params);
      expect(res).toEqual({ success: true });
      expect(mockDelegate).toHaveBeenCalledWith(params);
    });
  });
});

describe("filterInternalAndOperationalTurns boundaries", () => {
  it("preserves leading messages and tool results without splitting their user turn", () => {
    const leading = { role: "system", content: "Session instructions" };
    const user = {
      role: "user",
      content: "Please remember my preference for PostgreSQL.",
    };
    const synthetic = {
      role: "user",
      content: [{ type: "tool_result", content: "done" }],
    };
    const assistant = { role: "assistant", content: "Noted." };
    const messages = [leading, user, synthetic, assistant];
    expect(filterInternalAndOperationalTurns(messages)).toEqual(messages);
  });

  it("drops a whole internal turn including synthetic tool results and resumes at the next user", () => {
    const leading = { role: "assistant", content: "Earlier response" };
    const internal = {
      role: "user",
      content: "[Subagent Context] Internal coordination",
    };
    const synthetic = {
      role: "user",
      content: [{ type: "tool_result", content: "internal result" }],
    };
    const user = {
      role: "user",
      content: "Remember my preference for PostgreSQL.",
    };
    expect(
      filterInternalAndOperationalTurns([
        leading,
        internal,
        synthetic,
        { role: "assistant", content: "Internal reply" },
        user,
      ]),
    ).toEqual([leading, user]);
  });

  it("discards leading messages when no genuine user turn survives", () => {
    const leading = { role: "assistant", content: "Earlier response" };
    expect(filterInternalAndOperationalTurns([leading])).toEqual([]);
    expect(
      filterInternalAndOperationalTurns([
        leading,
        { role: "user", content: "[Subagent Context] Internal coordination" },
      ]),
    ).toEqual([]);
  });

  it("treats OpenClaw continuation and retry prompts as operational for recall while stripping them without splitting user turns on retain", () => {
    const continuationPrompts = [
      "Continue the current task from the existing transcript, preserving completed work. Do not repeat status text that was already sent to the user.",
      "The session context was compacted during this turn, and the previous reply only acknowledged starting the work. Continue from the current transcript and complete the user's request now (run the needed tools or provide the actual result). Do not repeat the acknowledgment.",
      "A final-turn hook rejected the previous draft reply before delivery.\n\nReason: missing citation",
      "The previous assistant turn recorded reasoning but did not produce a user-visible answer. Continue from that partial turn and produce the visible answer now. Do not repeat completed work.",
      "The previous attempt did not produce a user-visible answer. Continue from the current session state and produce the visible answer now. Do not repeat completed work.",
      "The previous assistant turn stopped for tool use but contained no tool call, so nothing ran. Either emit the needed tool call now or provide a user-visible answer from the current state. Do not repeat completed work.",
      "The previous assistant turn completed its tool calls but did not produce a user-visible answer. Use the tool results already in the transcript and produce the visible answer now. Do not repeat completed tool calls unless new information is required.",
    ];

    for (const promptText of continuationPrompts) {
      expect(isEphemeralOperationalText(promptText)).toBe(true);
      expect(extractRecallQuery(promptText, promptText)).toBeNull();
      expect(isUserTurnInitiator({ role: "user", content: promptText })).toBe(
        false,
      );
    }

    expect(
      isEphemeralOperationalText(
        "System Alert: The Gateway service has just restarted.",
      ),
    ).toBe(true);
    expect(
      isEphemeralOperationalText(
        "The conversation history before this point was compacted into the following summary:\n\nSummary text",
      ),
    ).toBe(true);
    expect(
      isEphemeralOperationalText(
        "The following is a summary of a branch that this conversation came back from:\n\nBranch summary",
      ),
    ).toBe(true);

    // Simulate a turn where auto-compaction injected CONTINUATION_PROMPT mid-turn
    const realUser = {
      role: "user",
      content:
        "Please summarize today's deployment status and save preferences.",
    };
    const preCompactionAssistant = {
      role: "assistant",
      content: "Checking the deployment status now.",
    };
    const syntheticContinuation = {
      role: "user",
      content:
        "Continue the current task from the existing transcript, preserving completed work. Do not repeat status text that was already sent to the user.",
    };
    const postCompactionAssistant = {
      role: "assistant",
      content: "All deployments succeeded and preferences are saved.",
    };

    const retained = prepareRetentionTranscript(
      [
        realUser,
        preCompactionAssistant,
        syntheticContinuation,
        postCompactionAssistant,
      ],
      { retainFormat: "json", retainToolCalls: false },
      false,
    );
    expect(retained).not.toBeNull();
    const parsed = JSON.parse(retained!.transcript);
    expect(parsed).toEqual([
      {
        role: "user",
        content:
          "Please summarize today's deployment status and save preferences.",
      },
      {
        role: "assistant",
        content: "Checking the deployment status now.",
      },
      {
        role: "assistant",
        content: "All deployments succeeded and preferences are saved.",
      },
    ]);
  });
});

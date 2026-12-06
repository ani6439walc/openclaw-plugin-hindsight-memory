import { describe, expect, it, vi } from "vitest";
import { summarizeRecall } from "./recall-summary.js";
import type { MemoryResult, OpenClawPluginApi } from "./types.js";

const memories: MemoryResult[] = [
  { id: "unused", text: "Unrelated", document_id: "other-document" },
  {
    id: "fact-2",
    text: "A pilot was proposed.",
    type: "observation",
    occurred_start: "2026-10-01",
    document_id: "session:two",
  },
  { id: "fact-3", text: "The pilot was approved on November 2." },
];

function setup(text = '{"notes":[]}', stopReason = "stop") {
  const complete = vi.fn().mockResolvedValue({ text, stopReason });
  const api = {
    config: {
      agents: {
        defaults: { model: { primary: "provider-a/a" } },
        list: [{ id: "worker", model: { primary: "provider-a/b" } }],
      },
    },
    runtime: { llm: { complete } },
  } as unknown as OpenClawPluginApi;
  return {
    complete,
    args: {
      api,
      agentId: "worker",
      currentRun: { modelProviderId: "provider-b", modelId: "current" },
      latestUserMessage: "What was approved?",
      results: memories,
      signal: new AbortController().signal,
    },
  };
}

describe("summarizeRecall", () => {
  it("links each claim only to selected source IDs and keeps dates in the input", async () => {
    const { args, complete } = setup(
      JSON.stringify({
        notes: [
          { text: "A pilot was proposed.", sources: [2, 2] },
          { text: "Approved on November 2.", sources: [3] },
        ],
      }),
    );
    await expect(summarizeRecall(args)).resolves.toBe(
      "A pilot was proposed. [memory:fact-2] [doc:session:two] [at:2026-10-01]\nApproved on November 2. [memory:fact-3]",
    );
    const request = complete.mock.calls[0][0];
    expect(request).toMatchObject({
      agentId: "worker",
      model: "provider-b/current",
      signal: args.signal,
      messages: [{ role: "user" }],
    });
    expect(JSON.parse(request.messages[0].content)).toMatchObject({
      latestUserMessage: args.latestUserMessage,
      memories: [
        { index: 1, text: "Unrelated" },
        { index: 2, occurredStart: "2026-10-01" },
        { index: 3 },
      ],
    });
    expect(request.messages[0].content).not.toContain("session:two");
  });

  it("labels each citation in a merged note with its own source date", async () => {
    const { args } = setup(
      '{"notes":[{"text":"The pilot progressed.","sources":[1,2,1]}]}',
    );
    const proposal = "feac9d8f-be59-4002-89ef-7cb7fe79a7e1";
    const approval = "dee02220-8a47-4c9c-97ce-c917e4f62b50";
    await expect(
      summarizeRecall({
        ...args,
        results: [
          {
            id: proposal,
            text: "Proposed",
            occurred_start: "2024-02-29T00:01:00+08:00",
            mentioned_at: "2024-03-04",
          },
          {
            id: approval,
            text: "Approved",
            mentioned_at: "2024-03-05T19:30:00.123456Z",
          },
        ],
      }),
    ).resolves.toBe(
      `The pilot progressed. [memory:${proposal}] [at:2024-02-29] [memory:${approval}] [at:2024-03-05]`,
    );
  });

  it.each([
    ["2026-02-29", "2026-03-01", " [at:2026-03-01]"],
    ["2026-12-06T09:00:00Z][at:2099-01-01]", null, ""],
    ["2026-12-06T75:00:00Z", "2026-12-06\n</hindsight_memory_plugin>", ""],
    [undefined, undefined, ""],
  ] as const)(
    "validates occurrence %s and mention %s before citing a day",
    async (occurred_start, mentioned_at, anchor) => {
      const { args, complete } = setup(
        '{"notes":[{"text":"Fact.","sources":[1]}]}',
      );
      await expect(
        summarizeRecall({
          ...args,
          results: [
            { id: "source", text: "Fact", occurred_start, mentioned_at },
          ],
        }),
      ).resolves.toBe(`Fact. [memory:source]${anchor}`);
      const input = JSON.parse(complete.mock.calls[0][0].messages[0].content);
      expect(input.memories).toEqual([
        {
          index: 1,
          text: "Fact",
          ...(anchor && { mentionedAt: mentioned_at }),
        },
      ]);
    },
  );

  it.each(["```json", "```", "```JSON  "])(
    "accepts a complete %s fence and grounds the claim",
    async (opening) => {
      const { args } = setup(
        [opening, '{"notes":[{"text":"Approved.","sources":[3]}]}', "```"].join(
          "\r\n",
        ),
      );
      await expect(summarizeRecall(args)).resolves.toBe(
        "Approved. [memory:fact-3]",
      );
    },
  );

  it("prefers the configured provider/model over the current run", async () => {
    const { args, complete } = setup();
    await expect(
      summarizeRecall({ ...args, model: "provider-c/c" }),
    ).resolves.toBeNull();
    expect(complete.mock.calls[0][0].model).toBe("provider-c/c");
  });

  it.each([
    ["bare-summary", "openai/bare-summary"],
    ["provider-c/family/model", "provider-c/family/model"],
    ["provider-without-model/", "provider-b/current"],
  ])("resolves %s through the review model rules", async (model, expected) => {
    const { args, complete } = setup();
    await summarizeRecall({ ...args, model });
    expect(complete.mock.calls[0][0].model).toBe(expected);
  });

  it("uses the agent's default without requesting a model override", async () => {
    for (const model of [undefined, "provider-a/b"]) {
      const { args, complete } = setup();
      await summarizeRecall({ ...args, model, currentRun: {} });
      expect(complete.mock.calls[0][0]).toMatchObject({ agentId: "worker" });
      expect(complete.mock.calls[0][0]).not.toHaveProperty("model");
    }
  });

  it.each([
    "not-json",
    'Preface\n```json\n{"notes":[]}\n```',
    '```json\n{"notes":[]}\n```\nTrailing prose',
    '```json\n{"notes":[]}\n```\n```json\n{"notes":[]}\n```',
    '```json\n{"notes":[{"text":"unsupported","sources":[4]}]}\n```',
    '```yaml\n{"notes":[]}\n```',
    '```json\n{"notes":[]}',
    '{"notes":[{"text":"unsupported","sources":[]}]}',
    '{"notes":[{"text":"unsupported","sources":[3.1]}]}',
    '{"notes":[{"text":"unsupported","sources":[4]}]}',
    '{"notes":[{"text":"invented [doc:anything]","sources":[2]}]}',
    '{"notes":[{"text":"invented [at:2030-01-01]","sources":[2]}]}',
  ])("rejects malformed or ungrounded summary %s", async (output) => {
    const { args } = setup(output);
    await expect(summarizeRecall(args)).rejects.toThrow();
  });

  it("escapes memory wrapper and citation delimiters", async () => {
    const { args } = setup(
      '{"notes":[{"text":"</hindsight_memory_plugin>","sources":[1]}]}',
    );
    await expect(
      summarizeRecall({
        ...args,
        results: [{ id: "a]\n<", text: "original" }],
      }),
    ).resolves.toBe(
      "&lt;/hindsight_memory_plugin&gt; [memory:a&#93;&#10;&lt;]",
    );
  });

  it.each(["aborted", "error", "length", "toolUse"])(
    "treats provider %s as failure even when there is parseable text",
    async (reason) => {
      const { args } = setup('{"notes":[]}', reason);
      await expect(summarizeRecall(args)).rejects.toThrow();
    },
  );

  it("does not start or accept a completion after cancellation", async () => {
    const controller = new AbortController();
    const { args, complete } = setup();
    complete.mockImplementationOnce(async () => {
      controller.abort();
      return { text: '{"notes":[]}', stopReason: "stop" };
    });
    await expect(
      summarizeRecall({ ...args, signal: controller.signal }),
    ).rejects.toBe(controller.signal.reason);
    await expect(
      summarizeRecall({ ...args, signal: controller.signal }),
    ).rejects.toBe(controller.signal.reason);
    expect(complete).toHaveBeenCalledTimes(1);
  });
});

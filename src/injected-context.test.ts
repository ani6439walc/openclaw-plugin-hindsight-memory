import { describe, expect, it } from "vitest";
import {
  composeRecallQuery,
  extractRecallQuery,
  extractInlineRetainTags,
  prepareRetentionTranscript,
  stripMemoryTags,
  filterInternalAndOperationalTurns,
  isInternalOrOperationalTurnMessage,
  isUserTurnInitiator,
  sliceLastTurnsByUserBoundary,
} from "./index.js";

const injectedContext = [
  "<hindsight_memory_plugin>Old recalled preference</hindsight_memory_plugin>",
  '<skill_harness_plugin><matched_skills><skill name="old-skill">Old skill guidance</skill></matched_skills></skill_harness_plugin>',
  "Context:\n<active_memory_plugin>Old native memory</active_memory_plugin>",
].join("\n");

describe("plugin context sanitization", () => {
  it("removes repeated plugin blocks while preserving surrounding text", () => {
    const text = `Before\n${injectedContext}\nBetween\n${injectedContext}\nAfter`;
    const cleaned = stripMemoryTags(text);

    expect(cleaned.replace(/\s+/g, " ").trim()).toBe("Before Between After");
    expect(stripMemoryTags(cleaned)).toBe(cleaned);
  });

  it("preserves ordinary text and unrelated XML", () => {
    const text =
      "Discuss skill_harness_plugin and <project>database</project>.";
    expect(stripMemoryTags(text)).toBe(text);
  });

  it.each(["current", "legacy"])(
    "cleans injected context from the %s recall input",
    (source) => {
      const text = `${injectedContext}\nWhat did we decide about the database?`;
      expect(
        source === "current"
          ? extractRecallQuery(text, undefined)
          : extractRecallQuery(undefined, text),
      ).toBe("What did we decide about the database?");
    },
  );

  it.each(["current", "legacy"])(
    "skips a %s recall input containing only injected context",
    (source) => {
      expect(
        source === "current"
          ? extractRecallQuery(injectedContext, undefined)
          : extractRecallQuery(undefined, injectedContext),
      ).toBeNull();
    },
  );

  it("cleans prior recall turns in string and block-array messages without mutating them", () => {
    const messages = [
      { role: "user", content: `${injectedContext}\nWe chose SQLite.` },
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: `${injectedContext}\nSQLite is the chosen store.`,
          },
          { type: "image", data: "fixture-image" },
        ],
      },
      { role: "user", content: "What did we decide about the database?" },
    ];
    const original = structuredClone(messages);

    expect(
      composeRecallQuery("What did we decide about the database?", messages, 2),
    ).toBe(
      "Prior context:\n\nuser: We chose SQLite.\nassistant: SQLite is the chosen store.\n\nWhat did we decide about the database?",
    );
    expect(messages).toEqual(original);
  });

  it("cleans the latest recall query even when prior context is disabled", () => {
    expect(
      composeRecallQuery(
        `${injectedContext}\nFind the database decision`,
        [],
        1,
      ),
    ).toBe("Find the database decision");
  });

  it.each([true, false])(
    "cleans retained user and assistant text with retainToolCalls=%s",
    (retainToolCalls) => {
      const messages = [
        { role: "user", content: `${injectedContext}\nWe chose SQLite.` },
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: `${injectedContext}\nI recorded that decision.`,
            },
          ],
        },
      ];
      const original = structuredClone(messages);
      const result = prepareRetentionTranscript(messages, {
        retain: {
          everyNTurns: 1,
          toolCalls: retainToolCalls,
          roles: ["user", "assistant"],
        },
      });

      expect(result).not.toBeNull();
      expect(JSON.parse(result!.transcript)).toEqual([
        {
          role: "user",
          content: retainToolCalls
            ? [{ type: "text", text: "We chose SQLite." }]
            : "We chose SQLite.",
        },
        {
          role: "assistant",
          content: retainToolCalls
            ? [{ type: "text", text: "I recorded that decision." }]
            : "I recorded that decision.",
        },
      ]);
      expect(messages).toEqual(original);
    },
  );

  it.each([true, false])(
    "does not retain injection-only messages with retainToolCalls=%s",
    (retainToolCalls) => {
      expect(
        prepareRetentionTranscript(
          [{ role: "user", content: injectedContext }],
          { retain: { everyNTurns: 1, toolCalls: retainToolCalls } },
        ),
      ).toBeNull();
    },
  );

  it.each([
    "skill_harness_plugin",
    "hindsight_memory_plugin",
    "active_memory_plugin",
    "openclaw_turn_context",
    "hindsight_memories",
    "relevant_memories",
  ])(
    "cleans %s split across text blocks while preserving tool order",
    (tag) => {
      const messages = [
        { role: "user", content: "We chose SQLite." },
        {
          role: "assistant",
          content: [
            { type: "text", text: `Before\n<${tag}>Old injected guidance` },
            {
              type: "toolCall",
              id: "tool-1",
              name: "read",
              arguments: { path: "notes.md" },
            },
            { type: "text", text: `More injected guidance</${tag}>\nAfter` },
          ],
        },
      ];
      const original = structuredClone(messages);
      const result = prepareRetentionTranscript(messages, {
        retain: { toolCalls: true },
      });

      expect(JSON.parse(result!.transcript)[1].content).toEqual([
        { type: "text", text: "Before" },
        {
          type: "tool_use",
          id: "tool-1",
          name: "read",
          input: { path: "notes.md" },
        },
        { type: "text", text: "After" },
      ]);
      expect(messages).toEqual(original);
    },
  );
});

describe("Context Engine turn boundaries", () => {
  const envelope =
    '<openclaw_turn_context version="1">\n' +
    injectedContext +
    "\n</openclaw_turn_context>";
  it("excludes retain tags from injected evidence", () => {
    const text =
      '<openclaw_turn_context version="1"><retain_tags>hidden</retain_tags></openclaw_turn_context> question <retain_tags>real</retain_tags>';
    expect(extractInlineRetainTags(text)).toEqual(["real"]);
  });
  describe.each(["", "[Sat 2026-12-05 14:00 GMT+8] "])(
    "timestamp prefix %j",
    (prefix) => {
      const text = prefix + envelope;
      const carrier = { role: "user", content: [{ type: "text", text }] };
      const question = (n: number) => ({
        role: "user",
        content: "Question " + n,
      });
      const reply = { role: "assistant", content: "A real answer." };
      it("removes only the carrier, preserving genuine mixed content and following replies", () => {
        expect(stripMemoryTags(text)).toBe("");
        for (const content of [text, carrier.content]) {
          expect(isUserTurnInitiator({ role: "user", content })).toBe(false);
          expect(
            isInternalOrOperationalTurnMessage({ role: "user", content }),
          ).toBe(true);
          expect(
            filterInternalAndOperationalTurns([
              question(1),
              { role: "user", content },
              reply,
            ]),
          ).toEqual([question(1), reply]);
        }
        const mixed = { role: "user", content: text + "\nWhat about it?" };
        expect(isUserTurnInitiator(mixed)).toBe(true);
        expect(isInternalOrOperationalTurnMessage(mixed)).toBe(false);
        expect(
          prepareRetentionTranscript([mixed], { retain: { toolCalls: false } })
            ?.transcript,
        ).toContain("What about it?");
        expect(
          isUserTurnInitiator({
            ...carrier,
            content: [...carrier.content, { type: "image" }],
          }),
        ).toBe(true);
      });
      it.each([1, 20])(
        "preserves the same transcript and window boundaries every %i turns",
        (n) => {
          const messages = Array.from({ length: n + 2 }, (_, i) => [
            question(i),
            reply,
          ]).flat();
          const withCarriers = messages.flatMap((msg) =>
            msg.role === "user" ? [carrier, msg] : [msg, carrier],
          );
          const config = { retain: { everyNTurns: n, toolCalls: false } };
          const expected = prepareRetentionTranscript(
            sliceLastTurnsByUserBoundary(messages, n),
            config,
            n > 1,
          );
          const actual = prepareRetentionTranscript(
            sliceLastTurnsByUserBoundary(withCarriers, n),
            config,
            n > 1,
          );
          expect(actual).toEqual(expected);
          expect(actual?.messageCount).toBe(2 * n);
          expect(actual?.transcript).not.toContain("openclaw_turn_context");
          expect(
            prepareRetentionTranscript([carrier], config, n > 1),
          ).toBeNull();
        },
      );
    },
  );
});

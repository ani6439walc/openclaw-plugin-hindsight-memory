import { expect, it } from "vitest";
import { resolveMemoryBank } from "./bank-routing.js";
import type { MemoryAudience } from "./types.js";

const main = "agent:bot:main";
const external = "agent:bot:discord:group:room";
const owner = { kind: "owner-private", agentId: "bot" } as const;
const conversation = (sessionKey: string): MemoryAudience => ({
  kind: "conversation",
  agentId: "bot",
  sessionId: "host-session",
  sessionKey,
});

it.each([
  [owner, "bot"],
  [conversation(main), "bot::conversation%3Aagent%3Abot%3Amain"],
  [conversation(external), "bot::discord%3Agroup%3Aroom"],
] as const)(
  "routes the prepared audience %j with an explicit sharing override",
  (memoryAudience, expected) => {
    const ctx = {
      agentId: "bot",
      sessionKey: "agent:bot:subagent:worker",
      memoryAudience,
      assertInvocationCurrent() {},
    };
    expect(resolveMemoryBank(ctx, {})).toMatchObject({
      bankId: expected,
    });
    expect(
      resolveMemoryBank(ctx, {
        bank: { agentMap: { bot: "shared" } },
      }),
    ).toMatchObject({ bankId: "shared" });
  },
);
it("uses a private audience even when the invoking session has an external channel", () => {
  expect(
    resolveMemoryBank(
      { agentId: "bot", sessionKey: external, memoryAudience: owner },
      {},
    ),
  ).toEqual({ bankId: "bot" });
});

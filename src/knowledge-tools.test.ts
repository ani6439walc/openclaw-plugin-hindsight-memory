import { expect, it } from "vitest";
import {
  deriveBankId,
  resolveBankIdForKnowledgeTools,
} from "./bank-routing.js";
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
    expect(resolveBankIdForKnowledgeTools(ctx, {})).toMatchObject({
      bankId: expected,
      identityError: undefined,
    });
    expect(
      resolveBankIdForKnowledgeTools(ctx, {
        bank: { agentMap: { bot: "shared" } },
      }),
    ).toMatchObject({ bankId: "shared", identityError: undefined });
  },
);
it("uses the same external bank as automatic recall and retain", () => {
  const ctx = {
    agentId: "bot",
    sessionKey: external,
    memoryAudience: conversation(external),
    assertInvocationCurrent() {},
  };
  expect(resolveBankIdForKnowledgeTools(ctx, {}).bankId).toBe(
    deriveBankId(ctx, {}),
  );
});
